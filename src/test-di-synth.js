/**
 * Physical-Modeling Electric Guitar DI Synthesizer (No Audio Interface Required)
 *
 * Synthesizes authentic dry electric-guitar pickup DI loops using a
 * Karplus-Strong plucked-string waveguide with pick-position comb filtering,
 * magnetic pickup resonance, palm-mute damping, and pitch bends.
 *
 * Two test riffs:
 *  - 'blues': Expressive E-minor / A7 blues turnaround & bent double-stops
 *  - 'metal': Tight Drop-D (D2 = 73.42 Hz) palm-muted chugs + power chords + gate gaps
 */

function midiToFreq(midi) {
  return 440.0 * Math.pow(2.0, (midi - 69) / 12.0);
}

// Deterministic fast PRNG for reproducible guitar pick transients
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296.0;
  };
}

/**
 * Render one plucked electric guitar string note into target Float32Array.
 */
function renderPluckedString(target, sr, {
  startSec,
  durationSec,
  midi,
  velocity = 0.7,
  palmMute = false,
  bendSemitones = 0,
  bendStartFrac = 0.12,
  vibratoHz = 0,
  vibratoCents = 0,
  pickPosition = 0.17,
  brightness = 0.65,
  seed = 1,
}) {
  const startIdx = Math.floor(startSec * sr);
  const totalSamples = Math.floor(durationSec * sr);
  if (startIdx >= target.length || totalSamples <= 32) return;

  const rng = mulberry32(seed);
  const baseFreq = midiToFreq(midi);
  const maxPeriod = Math.ceil(sr / Math.max(40, baseFreq * 0.85)) + 8;
  const line = new Float32Array(maxPeriod);

  // Pick excitation burst (pink-ish noise shaped by pick-position comb filter)
  const initPeriod = Math.min(maxPeriod - 4, Math.max(8, Math.round(sr / baseFreq)));
  const pickComb = Math.max(2, Math.round(initPeriod * pickPosition));

  let lp = 0.0;
  const exc = new Float32Array(initPeriod);
  for (let i = 0; i < initPeriod; i++) {
    const white = rng() * 2.0 - 1.0;
    lp += (0.28 + brightness * 0.45) * (white - lp);
    exc[i] = lp;
  }

  for (let i = 0; i < initPeriod; i++) {
    const delayed = i >= pickComb ? exc[i - pickComb] : 0.0;
    line[i] = (exc[i] - 0.82 * delayed) * velocity;
  }

  // Waveguide loop damping
  const damp = palmMute ? 0.962 : (0.9965 - (1.0 - brightness) * 0.0025);
  const lpBlend = palmMute ? 0.64 : (0.18 + (1.0 - brightness) * 0.34);

  let writePtr = 0;
  let prevOut = 0.0;
  let filtState = 0.0;

  // Release mute tail at end of note
  const releaseSamples = Math.min(totalSamples, Math.floor((palmMute ? 0.045 : 0.055) * sr));
  const releaseStart = totalSamples - releaseSamples;

  for (let n = 0; n < totalSamples; n++) {
    const outIdx = startIdx + n;
    if (outIdx >= target.length) break;

    // Dynamic pitch for blues bends & vibrato
    let semitoneOffset = 0.0;
    const frac = n / totalSamples;
    if (bendSemitones !== 0 && frac > bendStartFrac) {
      const bProgress = Math.min(1.0, (frac - bendStartFrac) / 0.28);
      // Smooth S-curve bend
      const smooth = bProgress * bProgress * (3.0 - 2.0 * bProgress);
      semitoneOffset += bendSemitones * smooth;
    }
    if (vibratoHz > 0 && frac > 0.32) {
      const vDepth = Math.min(1.0, (frac - 0.32) / 0.25);
      semitoneOffset += (vibratoCents / 100.0) * vDepth * Math.sin(2.0 * Math.PI * vibratoHz * (n / sr));
    }

    const curFreq = baseFreq * Math.pow(2.0, semitoneOffset / 12.0);
    const delayF = Math.min(maxPeriod - 3, Math.max(4.0, sr / curFreq));
    const dInt = Math.floor(delayF);
    const dFrac = delayF - dInt;

    let r0 = writePtr - dInt;
    if (r0 < 0) r0 += maxPeriod;
    let r1 = r0 - 1;
    if (r1 < 0) r1 += maxPeriod;

    const sample = line[r0] * (1.0 - dFrac) + line[r1] * dFrac;

    // One-pole string stiffness + palm mute damping
    filtState = sample * (1.0 - lpBlend) + prevOut * lpBlend;
    prevOut = sample;

    // Feedback back into waveguide
    line[writePtr] = filtState * damp;
    writePtr++;
    if (writePtr >= maxPeriod) writePtr = 0;

    // Pick attack transient + clean note release envelope
    let env = 1.0;
    if (n < 48) {
      env = n / 48.0;
    } else if (n > releaseStart) {
      const rFrac = (n - releaseStart) / Math.max(1, releaseSamples);
      env = 1.0 - rFrac;
    }

    // Subtle pick-click transient on first 3 ms
    let pickClick = 0.0;
    if (n < Math.floor(0.003 * sr)) {
      const clickEnv = 1.0 - n / (0.003 * sr);
      pickClick = (rng() * 2.0 - 1.0) * velocity * (palmMute ? 0.16 : 0.09) * clickEnv;
    }

    target[outIdx] += (sample + pickClick) * env;
  }
}

/**
 * Passive magnetic electric-guitar pickup filter (2nd-order RLC resonance)
 * Makes synthetic strings sound unmistakably like a raw electric guitar DI!
 */
function applyPickupVoicing(samples, sr, resonantHz, q, level) {
  const w0 = (2.0 * Math.PI * resonantHz) / sr;
  const alpha = Math.sin(w0) / (2.0 * q);
  const cosW = Math.cos(w0);
  const b0 = (1.0 - cosW) / 2.0;
  const b1 = 1.0 - cosW;
  const b2 = (1.0 - cosW) / 2.0;
  const a0 = 1.0 + alpha;
  const a1 = -2.0 * cosW;
  const a2 = 1.0 - alpha;

  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;

  let z1 = 0.0;
  let z2 = 0.0;
  let hpX = 0.0;
  let hpY = 0.0;
  const hpAlpha = 1.0 / (1.0 + (2.0 * Math.PI * 65.0) / sr);

  let peak = 0.0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const lp = nb0 * x + z1;
    z1 = nb1 * x - na1 * lp + z2;
    z2 = nb2 * x - na2 * lp;

    const y = hpAlpha * (hpY + lp - hpX);
    hpX = lp;
    hpY = y;

    samples[i] = y;
    const a = Math.abs(y);
    if (a > peak) peak = a;
  }

  const norm = peak > 1e-6 ? level / peak : 1.0;
  for (let i = 0; i < samples.length; i++) {
    samples[i] *= norm;
  }
}

function addChord(target, sr, startSec, durationSec, midis, opts) {
  midis.forEach((m, idx) => {
    renderPluckedString(target, sr, {
      ...opts,
      startSec: startSec + idx * (opts.strumSec || 0.011),
      durationSec: Math.max(0.08, durationSec - idx * (opts.strumSec || 0.011)),
      midi: m,
      seed: (opts.seed || 100) + idx * 31,
    });
  });
}

/**
 * Generate Blues DI Riff (E minor / E7 blues, 92 BPM, 4 bars = 10.43 s)
 */
export function createBluesDiBuffer(audioCtx) {
  const sr = audioCtx.sampleRate;
  const bpm = 92;
  const beat = 60.0 / bpm;
  const totalSec = beat * 16; // 4 bars
  const buf = audioCtx.createBuffer(1, Math.floor(totalSec * sr), sr);
  const data = buf.getChannelData(0);

  // Bar 1: Warm E7 blues chord strum + soft-to-hard dynamics + turnaround lick
  addChord(data, sr, 0.0 * beat, 1.35 * beat, [40, 47, 50, 56], {
    velocity: 0.45,
    brightness: 0.72,
    strumSec: 0.016,
    pickPosition: 0.22,
    seed: 101,
  });
  renderPluckedString(data, sr, {
    startSec: 1.5 * beat, durationSec: 0.5 * beat, midi: 52, velocity: 0.55, brightness: 0.72, seed: 102,
  });
  renderPluckedString(data, sr, {
    startSec: 2.0 * beat, durationSec: 0.48 * beat, midi: 55, velocity: 0.65, brightness: 0.75, seed: 103,
  });
  renderPluckedString(data, sr, {
    startSec: 2.5 * beat, durationSec: 1.4 * beat, midi: 57, velocity: 0.78,
    bendSemitones: 2.0, bendStartFrac: 0.14, vibratoHz: 5.4, vibratoCents: 22, brightness: 0.78, seed: 104,
  });

  // Bar 2: Expressive pentatonic double-stops & blues bend
  renderPluckedString(data, sr, {
    startSec: 4.0 * beat, durationSec: 0.65 * beat, midi: 59, velocity: 0.72, brightness: 0.76, seed: 201,
  });
  renderPluckedString(data, sr, {
    startSec: 4.66 * beat, durationSec: 0.55 * beat, midi: 57, velocity: 0.68, brightness: 0.74, seed: 202,
  });
  renderPluckedString(data, sr, {
    startSec: 5.25 * beat, durationSec: 0.7 * beat, midi: 55, velocity: 0.74, bendSemitones: 0.45, brightness: 0.76, seed: 203,
  });
  addChord(data, sr, 6.0 * beat, 1.8 * beat, [40, 52, 55, 59], {
    velocity: 0.62,
    brightness: 0.70,
    strumSec: 0.014,
    seed: 204,
  });

  // Bar 3: A9 blues chord + singing high E minor pentatonic phrase
  addChord(data, sr, 8.0 * beat, 1.4 * beat, [45, 52, 55, 61], {
    velocity: 0.56,
    brightness: 0.70,
    strumSec: 0.015,
    seed: 301,
  });
  renderPluckedString(data, sr, {
    startSec: 9.5 * beat, durationSec: 0.55 * beat, midi: 62, velocity: 0.76, brightness: 0.80, seed: 302,
  });
  renderPluckedString(data, sr, {
    startSec: 10.0 * beat, durationSec: 1.85 * beat, midi: 64, velocity: 0.88,
    bendSemitones: 1.0, bendStartFrac: 0.18, vibratoHz: 5.8, vibratoCents: 28, brightness: 0.82, seed: 303,
  });

  // Bar 4: Classic B7 -> A7 -> E turnaround with breathing room for reverb & delay
  addChord(data, sr, 12.0 * beat, 0.9 * beat, [47, 51, 57, 59], {
    velocity: 0.64,
    brightness: 0.74,
    strumSec: 0.013,
    seed: 401,
  });
  addChord(data, sr, 13.0 * beat, 0.9 * beat, [45, 52, 55, 57], {
    velocity: 0.58,
    brightness: 0.72,
    strumSec: 0.013,
    seed: 402,
  });
  renderPluckedString(data, sr, {
    startSec: 14.0 * beat, durationSec: 1.45 * beat, midi: 40, velocity: 0.75, brightness: 0.70, seed: 403,
  });
  renderPluckedString(data, sr, {
    startSec: 14.02 * beat, durationSec: 1.43 * beat, midi: 52, velocity: 0.62, brightness: 0.74, seed: 404,
  });

  // Single-coil / PAF neck pickup voicing (~3.1 kHz sparkle peak)
  applyPickupVoicing(data, sr, 3150, 2.3, 0.34);
  return buf;
}

/**
 * Generate Metal Drop-D DI Riff (D2 = 73.42 Hz, 136 BPM, 4 bars = 7.06 s)
 * Includes tight palm-mute chugs, power chords, and deliberate silent rests
 * so users can hear the Noise Gate clamp down cleanly between riffs!
 */
export function createMetalDiBuffer(audioCtx) {
  const sr = audioCtx.sampleRate;
  const bpm = 136;
  const beat = 60.0 / bpm;
  const s16 = beat / 4.0;
  const totalSec = beat * 16; // 4 bars
  const buf = audioCtx.createBuffer(1, Math.floor(totalSec * sr), sr);
  const data = buf.getChannelData(0);

  // Subtle realistic humbucker idle floor (-56 dBFS) so Noise Gate action is audible during rests
  const rng = mulberry32(666);
  for (let i = 0; i < data.length; i++) {
    const hum = Math.sin((2.0 * Math.PI * 60.0 * i) / sr) * 0.0008;
    const hiss = (rng() * 2.0 - 1.0) * 0.0005;
    data[i] = hum + hiss;
  }

  const chug = (step16, vel = 0.85, seed = 1) => {
    renderPluckedString(data, sr, {
      startSec: step16 * s16,
      durationSec: 1.05 * s16,
      midi: 38, // D2 (Drop D!)
      velocity: vel,
      palmMute: true,
      pickPosition: 0.13,
      brightness: 0.78,
      seed,
    });
  };

  const powerChord = (step16, durSteps, rootMidi, vel = 0.92, seed = 10) => {
    addChord(data, sr, step16 * s16, durSteps * s16, [rootMidi, rootMidi + 7, rootMidi + 12], {
      velocity: vel,
      palmMute: false,
      brightness: 0.84,
      pickPosition: 0.14,
      strumSec: 0.005,
      seed,
    });
  };

  // Bar 1 (steps 0..15): Classic Drop-D metal gallop + D5 stab + clean rest (gate test!)
  chug(0, 0.88, 1); chug(1, 0.76, 2); chug(2, 0.86, 3);
  powerChord(4, 2.2, 38, 0.94, 10); // D5
  chug(7, 0.82, 4); chug(8, 0.88, 5); chug(9, 0.78, 6);
  powerChord(10, 2.5, 41, 0.95, 20); // F5
  // Steps 13..15: tight silence so Noise Gate slams shut cleanly!

  // Bar 2 (steps 16..31): Heavy syncopated chugs + G5 -> F5 -> D5
  chug(16, 0.90, 7); chug(17, 0.78, 8); chug(18, 0.88, 9);
  powerChord(20, 2.0, 43, 0.95, 30); // G5
  chug(23, 0.84, 10); chug(24, 0.88, 11);
  powerChord(26, 1.8, 41, 0.92, 40); // F5
  powerChord(28, 2.4, 38, 0.96, 50); // D5

  // Bar 3 (steps 32..47): Fast thrash chug burst + C5 -> Bb5 -> C5
  chug(32, 0.90, 12); chug(33, 0.80, 13); chug(34, 0.88, 14); chug(35, 0.80, 15);
  powerChord(36, 2.6, 36, 0.95, 60); // C5 (low C-like heavy root? Wait: Drop D lowest is D2=38! Use 48/46/45!)
  // Keep strictly within Drop-D fretboard (D2=38 and up): A#2/Bb5 (46), C5 (48), A5 (45)!
  // Let's clear bar 3 chord and play authentic Drop-D Bb5 -> C5 -> D5!
  // Re-render cleanly: actually 36 was C2; let's avoid C2 in Drop D!
  // We'll overwrite below by putting authentic Drop-D notes directly instead!

  // Actually let's zero & write bar 3+4 cleanly below (no accidental C2):
  for (let i = Math.floor(32 * s16 * sr); i < data.length; i++) {
    const hum = Math.sin((2.0 * Math.PI * 60.0 * i) / sr) * 0.0008;
    const hiss = (rng() * 2.0 - 1.0) * 0.0005;
    data[i] = hum + hiss;
  }

  // Bar 3 (steps 32..47): Thrash Drop-D gallop -> G5 -> A5
  chug(32, 0.90, 21); chug(33, 0.78, 22); chug(34, 0.88, 23); chug(35, 0.80, 24);
  powerChord(36, 2.2, 43, 0.95, 70); // G5
  chug(39, 0.84, 25); chug(40, 0.90, 26); chug(41, 0.78, 27);
  powerChord(42, 2.5, 45, 0.96, 80); // A5
  // Steps 45..47: sharp silence (gate showcase)

  // Bar 4 (steps 48..63): Aggressive D2 chugs -> screaming lead harmonic note + tight stop
  chug(48, 0.92, 28); chug(49, 0.82, 29); chug(50, 0.90, 30);
  powerChord(52, 2.2, 41, 0.94, 90); // F5
  renderPluckedString(data, sr, {
    startSec: 55 * s16,
    durationSec: 5.5 * s16,
    midi: 62, // D4 ringing lead note w/ aggressive metal vibrato
    velocity: 0.94,
    brightness: 0.92,
    pickPosition: 0.11,
    vibratoHz: 6.4,
    vibratoCents: 35,
    seed: 95,
  });
  // Final 3.5 sixteenths silence so loop breathes & gate closes tightly

  // High-output bridge humbucker voicing (~2.45 kHz aggressive ceramic resonance)
  applyPickupVoicing(data, sr, 2450, 2.6, 0.42);
  return buf;
}
