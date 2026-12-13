#!/usr/bin/env python3
"""Generate studio-grade minimum-phase guitar cabinet IR WAV files (48 kHz).

Outputs:
  - irs/1x12-blues-open.wav  (Open-back 1x12 Alnico/Jensen blues combo + SM57/R121)
  - irs/4x12-metal-v30.wav   (Closed-back 4x12 Celestion V30 metal cab + SM57 on-axis)
"""

import cmath
import math
import os
import random
import struct
import wave

SAMPLE_RATE = 48000
FFT_SIZE = 4096
IR_LENGTH = 2048  # 42.67 ms at 48 kHz


def fft(x):
    """Iterative radix-2 Cooley-Tukey FFT."""
    n = len(x)
    a = list(x)
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            a[i], a[j] = a[j], a[i]

    length = 2
    while length <= n:
        ang = -2.0 * math.pi / length
        wlen = complex(math.cos(ang), math.sin(ang))
        half = length >> 1
        for i in range(0, n, length):
            w = 1.0 + 0j
            for k in range(half):
                u = a[i + k]
                v = a[i + k + half] * w
                a[i + k] = u + v
                a[i + k + half] = u - v
                w *= wlen
        length <<= 1
    return a


def ifft(x):
    n = len(x)
    conj = [v.conjugate() for v in x]
    res = fft(conj)
    return [v.conjugate() / n for v in res]


def bell_db(freq, center, gain_db, q):
    if freq <= 0.0:
        return 0.0
    x = math.log2(freq / center)
    bandwidth = 1.0 / max(q, 0.1)
    return gain_db * math.exp(-0.5 * (x / (0.55 * bandwidth)) ** 2)


def highpass_db(freq, cutoff, order=3):
    if freq <= 1e-6:
        return -90.0
    ratio = cutoff / freq
    mag_sq = 1.0 / (1.0 + ratio ** (2 * order))
    return 10.0 * math.log10(max(mag_sq, 1e-12))


def lowpass_db(freq, cutoff, order=4):
    if freq <= 1e-6:
        return 0.0
    ratio = freq / cutoff
    mag_sq = 1.0 / (1.0 + ratio ** (2 * order))
    return 10.0 * math.log10(max(mag_sq, 1e-12))


def minimum_phase_from_mag_db(mag_db_fn, n=FFT_SIZE, sr=SAMPLE_RATE):
    """Synthesize a minimum-phase impulse response from a target dB magnitude curve."""
    log_mag = [0.0] * n
    for k in range(n // 2 + 1):
        freq = k * sr / n
        db = max(-96.0, min(24.0, mag_db_fn(freq)))
        val = db * math.log(10.0) / 20.0
        log_mag[k] = val
        if 0 < k < n // 2:
            log_mag[n - k] = val

    # Real cepstrum
    cepstrum = [v.real for v in ifft([complex(v, 0.0) for v in log_mag])]

    # Causal minimum-phase window on cepstrum
    win = [0.0] * n
    win[0] = cepstrum[0]
    for k in range(1, n // 2):
        win[k] = 2.0 * cepstrum[k]
    win[n // 2] = cepstrum[n // 2]

    # Complex log spectrum -> exponential -> IFFT
    spec = fft([complex(v, 0.0) for v in win])
    min_phase_spec = [cmath.exp(s) for s in spec]
    ir = [v.real for v in ifft(min_phase_spec)]
    return ir[:IR_LENGTH]


def add_cabinet_reflections(ir, reflections, tail_seed, tail_level, tail_decay_ms):
    """Convolve/blend realistic early cabinet & close-mic reflections + room bloom."""
    out = list(ir)
    n = len(out)

    # Discrete early cabinet wall / rear-wave reflections
    for delay_ms, gain in reflections:
        d = int(round(delay_ms * SAMPLE_RATE / 1000.0))
        if 0 < d < n:
            for i in range(n - d):
                out[i + d] += ir[i] * gain

    # Subtle diffused box/room tail (band-limited via 1-pole LPF)
    rng = random.Random(tail_seed)
    lp = 0.0
    hp_prev_x = 0.0
    hp_prev_y = 0.0
    decay_samples = tail_decay_ms * SAMPLE_RATE / 1000.0
    for i in range(int(0.0025 * SAMPLE_RATE), n):
        t = i - int(0.0025 * SAMPLE_RATE)
        env = math.exp(-t / decay_samples)
        # Fade-in over first 2 ms of tail
        attack = min(1.0, t / (0.002 * SAMPLE_RATE))
        white = rng.uniform(-1.0, 1.0)
        lp = lp + 0.24 * (white - lp)
        hp = 0.96 * (hp_prev_y + lp - hp_prev_x)
        hp_prev_x = lp
        hp_prev_y = hp
        out[i] += hp * env * attack * tail_level

    # Smooth fade-out on last 128 samples so IR terminates cleanly at zero
    fade = 128
    for i in range(fade):
        w = 0.5 * (1.0 + math.cos(math.pi * (i + 1) / fade))
        out[n - fade + i] *= w

    # Remove DC offset
    dc = sum(out) / n
    out = [x - dc for x in out]

    # Normalize to consistent RMS energy while guaranteeing <= 0.90 peak
    rms = math.sqrt(sum(x * x for x in out) / n)
    target_rms = 0.045
    scale = target_rms / max(rms, 1e-9)
    peak = max(abs(x) for x in out) * scale
    if peak > 0.89:
        scale *= 0.89 / peak
    return [x * scale for x in out]


def blues_1x12_open_mag(freq):
    """1x12 Open-Back Blues Combo (Alnico/Jensen 12" + SM57/Ribbon blend)."""
    db = 0.0
    db += highpass_db(freq, 82.0, order=3)
    db += lowpass_db(freq, 5400.0, order=4)
    db += bell_db(freq, 118.0, 4.8, 1.8)   # Open-back speaker resonance
    db += bell_db(freq, 310.0, 2.0, 1.3)   # Warm woody blues body
    db += bell_db(freq, 720.0, -2.6, 1.6)  # Clean up boxy nasal honk
    db += bell_db(freq, 1450.0, 1.6, 1.7)  # Expressive vocal mid
    db += bell_db(freq, 2250.0, 3.6, 1.9)  # Alnico blues chime
    db += bell_db(freq, 3850.0, 2.4, 2.1)  # Open sparkle / pick detail
    db += bell_db(freq, 5150.0, -4.5, 4.0) # Cone breakup notch
    db += bell_db(freq, 6800.0, -6.0, 2.5) # Smooth upper fizz suppression
    return db


def metal_4x12_v30_mag(freq):
    """4x12 Closed-Back Metal Cab (Celestion Vintage 30 + SM57 on-axis)."""
    db = 0.0
    db += highpass_db(freq, 72.0, order=4)
    db += lowpass_db(freq, 5150.0, order=5)
    db += bell_db(freq, 98.0, 5.8, 2.3)    # Tight closed-back 4x12 chug punch
    db += bell_db(freq, 210.0, -1.8, 1.5)  # Tighten low-mid wooliness
    db += bell_db(freq, 440.0, -4.4, 1.6)  # Modern metal mud carve
    db += bell_db(freq, 1150.0, 1.4, 1.8)  # Core guitar authority
    db += bell_db(freq, 2100.0, 3.2, 2.0)  # V30 lower-bite
    db += bell_db(freq, 3050.0, 5.6, 2.3)  # Signature V30 upper-mid roar
    db += bell_db(freq, 4150.0, 2.6, 2.8)  # SM57 aggressive pick attack
    db += bell_db(freq, 4900.0, -6.2, 4.5) # Dust-cap fizz notch
    db += bell_db(freq, 6500.0, -8.0, 2.5) # Eliminate high-gain harshness
    return db


def write_wav_mono_16bit(path, samples, sr=SAMPLE_RATE):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for s in samples:
            clamped = max(-1.0, min(1.0, s))
            frames += struct.pack("<h", int(round(clamped * 32767.0)))
        wf.writeframes(frames)


def report_spectrum(name, samples):
    padded = [complex(s, 0.0) for s in samples] + [0j] * (FFT_SIZE - len(samples))
    spec = fft(padded)
    peak = max(abs(x) for x in samples)
    rms = math.sqrt(sum(x * x for x in samples) / len(samples))
    probes = [60, 100, 250, 450, 1000, 2200, 3050, 5000, 8000, 12000]
    ref_bin = int(round(1000 * FFT_SIZE / SAMPLE_RATE))
    ref_mag = max(abs(spec[ref_bin]), 1e-9)
    bands = []
    for f in probes:
        b = int(round(f * FFT_SIZE / SAMPLE_RATE))
        db = 20.0 * math.log10(max(abs(spec[b]), 1e-9) / ref_mag)
        bands.append(f"{f}Hz:{db:+.1f}dB")
    print(f"[{name}] len={len(samples)} peak={peak:.3f} rms={rms:.4f}")
    print("  rel@1kHz:", " | ".join(bands))


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    irs_dir = os.path.join(root, "irs")

    # 1x12 Blues Open-Back
    blues_base = minimum_phase_from_mag_db(blues_1x12_open_mag)
    blues_ir = add_cabinet_reflections(
        blues_base,
        reflections=[
            (1.15, -0.14),  # Rear open-back phase wave
            (2.40, 0.11),   # Baffle edge / floor bounce
            (4.30, -0.07),  # Warm open-back wooden room bounce
            (7.10, 0.045),
        ],
        tail_seed=1959,
        tail_level=0.011,
        tail_decay_ms=9.5,
    )
    blues_path = os.path.join(irs_dir, "1x12-blues-open.wav")
    write_wav_mono_16bit(blues_path, blues_ir)
    report_spectrum("1x12-blues-open.wav", blues_ir)

    # 4x12 Metal V30 Closed-Back
    metal_base = minimum_phase_from_mag_db(metal_4x12_v30_mag)
    metal_ir = add_cabinet_reflections(
        metal_base,
        reflections=[
            (0.62, 0.16),   # Adjacent speaker acoustic coupling in 4x12
            (1.35, -0.10),  # Closed-back internal wall damping
            (2.85, 0.075),  # Tight mic-grill / cabinet face reflection
            (5.10, -0.035),
        ],
        tail_seed=5150,
        tail_level=0.007,
        tail_decay_ms=6.5,
    )
    metal_path = os.path.join(irs_dir, "4x12-metal-v30.wav")
    write_wav_mono_16bit(metal_path, metal_ir)
    report_spectrum("4x12-metal-v30.wav", metal_ir)


if __name__ == "__main__":
    main()
