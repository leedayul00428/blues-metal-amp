#pragma once

/**
 * EVO AMP Native C++17 Guitar DSP Engine
 *
 * 100% Real-Time Safe (zero heap allocs, zero locks inside processStereoBlock):
 *   1. Noise Gate (115 Hz sidechain HPF, 3.5 dB hysteresis, hold, smooth envelope)
 *   2. Fused TS-808 Overdrive/Booster (720 Hz HPF, diode clip + clean blend, 780 Hz mid hump)
 *   3. 2-Channel 2x/4x Oversampled Tube Amp (Verified -103.9 dB Gazsi half-band allpass IIR)
 *   4. 0ms-Latency ARM64 NEON Direct FIR Cabinet IR Convolver (up to 2048 taps) + Lo/Hi-Cut
 *      + Optional 0ms Analog IIR Fast Cab mode
 *   5. Stereo Spring Reverb (Dispersive spring tank + pre-delay + tone + smooth decay)
 *   6. Stereo Ping-Pong Solo Delay (Tap tempo + 1/4, 1/8, .1/8 subdivisions + analog feedback LPF)
 *   7. Stereo Brickwall Safety Limiter (-0.3 dBFS hard ceiling) + Safety Mute
 *   8. Lock-free Pre-FX Tuner Ring Tap + Off-Thread YIN Pitch Detector
 */

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>

#if defined(__aarch64__) || defined(__ARM_NEON)
#include <arm_neon.h>
#define EVO_USE_NEON 1
#else
#define EVO_USE_NEON 0
#endif

namespace evoamp {

constexpr float kPi = 3.14159265358979323846f;
constexpr float kTwoPi = 6.28318530717958647692f;
constexpr int kMaxIrTaps = 2048;       // 42.67 ms @ 48 kHz (full cabinet IR)
constexpr int kTunerBufSize = 2048;
constexpr int kMaxDelaySamples = 96000; // 2.0 s @ 48 kHz

// Verified Gazsi elliptic 3-section polyphase half-band allpass coefficients (-103.9 dB stopband)
constexpr float kHbA[3] = {0.0391515977f, 0.3026468483f, 0.6746159185f};
constexpr float kHbB[3] = {0.1473771136f, 0.4824685428f, 0.8830050258f};

struct AllpassChain3 {
    float x0 = 0, y0 = 0, x1 = 0, y1 = 0, x2 = 0, y2 = 0;
    float c0, c1, c2;

    explicit AllpassChain3(const float c[3]) : c0(c[0]), c1(c[1]), c2(c[2]) {}

    void reset() { x0 = y0 = x1 = y1 = x2 = y2 = 0.0f; }

    inline float process(float x) {
        const float o0 = c0 * (x - y0) + x0;
        x0 = x; y0 = o0;
        const float o1 = c1 * (o0 - y1) + x1;
        x1 = o0; y1 = o1;
        const float o2 = c2 * (o1 - y2) + x2;
        x2 = o1; y2 = o2;
        return o2;
    }
};

struct HalfBand2x {
    AllpassChain3 upA{kHbA}, upB{kHbB};
    AllpassChain3 dnA{kHbA}, dnB{kHbB};
    float dnDelay = 0.0f;

    void reset() {
        upA.reset(); upB.reset(); dnA.reset(); dnB.reset();
        dnDelay = 0.0f;
    }

    inline void upsample(float x, float& s0, float& s1) {
        s0 = upA.process(x);
        s1 = upB.process(x);
    }

    inline float downsample(float s0, float s1) {
        const float aOut = dnA.process(s0);
        const float bOut = dnB.process(dnDelay);
        dnDelay = s1;
        return 0.5f * (aOut + bOut);
    }
};

struct OnePoleHPF {
    float alpha = 0.99f;
    float px = 0.0f, py = 0.0f;

    void setFreq(float fc, float sr) {
        alpha = 1.0f / (1.0f + (kTwoPi * fc) / sr);
    }
    void reset() { px = py = 0.0f; }
    inline float process(float x) {
        const float y = alpha * (py + x - px);
        px = x;
        py = (std::fabs(y) < 1e-20f) ? 0.0f : y;
        return py;
    }
};

struct OnePoleLPF {
    float alpha = 0.5f;
    float y = 0.0f;

    void setFreq(float fc, float sr) {
        const float w = (kTwoPi * fc) / sr;
        alpha = w / (1.0f + w);
    }
    void reset() { y = 0.0f; }
    inline float process(float x) {
        y += alpha * (x - y);
        if (std::fabs(y) < 1e-20f) y = 0.0f;
        return y;
    }
};

struct Biquad {
    float b0 = 1.0f, b1 = 0.0f, b2 = 0.0f;
    float a1 = 0.0f, a2 = 0.0f;
    float z1 = 0.0f, z2 = 0.0f;

    void reset() { z1 = z2 = 0.0f; }

    void setPeaking(float freq, float sr, float q, float gainDb) {
        const float f = std::min(freq, sr * 0.45f);
        const float A = std::pow(10.0f, gainDb / 40.0f);
        const float w0 = (kTwoPi * f) / sr;
        const float cosW = std::cos(w0);
        const float alpha = std::sin(w0) / (2.0f * q);
        const float a0 = 1.0f + alpha / A;
        b0 = (1.0f + alpha * A) / a0;
        b1 = (-2.0f * cosW) / a0;
        b2 = (1.0f - alpha * A) / a0;
        a1 = (-2.0f * cosW) / a0;
        a2 = (1.0f - alpha / A) / a0;
    }

    void setLowShelf(float freq, float sr, float slope, float gainDb) {
        const float f = std::min(freq, sr * 0.45f);
        const float A = std::pow(10.0f, gainDb / 40.0f);
        const float w0 = (kTwoPi * f) / sr;
        const float cosW = std::cos(w0);
        const float alpha = (std::sin(w0) * 0.5f) *
                            std::sqrt((A + 1.0f / A) * (1.0f / slope - 1.0f) + 2.0f);
        const float sq = 2.0f * std::sqrt(A) * alpha;
        const float a0 = (A + 1.0f) + (A - 1.0f) * cosW + sq;
        b0 = (A * ((A + 1.0f) - (A - 1.0f) * cosW + sq)) / a0;
        b1 = (2.0f * A * ((A - 1.0f) - (A + 1.0f) * cosW)) / a0;
        b2 = (A * ((A + 1.0f) - (A - 1.0f) * cosW - sq)) / a0;
        a1 = (-2.0f * ((A - 1.0f) + (A + 1.0f) * cosW)) / a0;
        a2 = ((A + 1.0f) + (A - 1.0f) * cosW - sq) / a0;
    }

    void setHighShelf(float freq, float sr, float slope, float gainDb) {
        const float f = std::min(freq, sr * 0.45f);
        const float A = std::pow(10.0f, gainDb / 40.0f);
        const float w0 = (kTwoPi * f) / sr;
        const float cosW = std::cos(w0);
        const float alpha = (std::sin(w0) * 0.5f) *
                            std::sqrt((A + 1.0f / A) * (1.0f / slope - 1.0f) + 2.0f);
        const float sq = 2.0f * std::sqrt(A) * alpha;
        const float a0 = (A + 1.0f) - (A - 1.0f) * cosW + sq;
        b0 = (A * ((A + 1.0f) + (A - 1.0f) * cosW + sq)) / a0;
        b1 = (-2.0f * A * ((A - 1.0f) + (A + 1.0f) * cosW)) / a0;
        b2 = (A * ((A + 1.0f) + (A - 1.0f) * cosW - sq)) / a0;
        a1 = (2.0f * ((A - 1.0f) - (A + 1.0f) * cosW)) / a0;
        a2 = ((A + 1.0f) - (A - 1.0f) * cosW - sq) / a0;
    }

    void setLowpass(float freq, float sr, float q = 0.7071f) {
        const float f = std::min(freq, sr * 0.45f);
        const float w0 = (kTwoPi * f) / sr;
        const float cosW = std::cos(w0);
        const float alpha = std::sin(w0) / (2.0f * q);
        const float a0 = 1.0f + alpha;
        b0 = ((1.0f - cosW) * 0.5f) / a0;
        b1 = (1.0f - cosW) / a0;
        b2 = ((1.0f - cosW) * 0.5f) / a0;
        a1 = (-2.0f * cosW) / a0;
        a2 = (1.0f - alpha) / a0;
    }

    void setHighpass(float freq, float sr, float q = 0.7071f) {
        const float f = std::min(freq, sr * 0.45f);
        const float w0 = (kTwoPi * f) / sr;
        const float cosW = std::cos(w0);
        const float alpha = std::sin(w0) / (2.0f * q);
        const float a0 = 1.0f + alpha;
        b0 = ((1.0f + cosW) * 0.5f) / a0;
        b1 = -(1.0f + cosW) / a0;
        b2 = ((1.0f + cosW) * 0.5f) / a0;
        a1 = (-2.0f * cosW) / a0;
        a2 = (1.0f - alpha) / a0;
    }

    inline float process(float x) {
        const float y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        if (std::fabs(z1) < 1e-20f) z1 = 0.0f;
        if (std::fabs(z2) < 1e-20f) z2 = 0.0f;
        return y;
    }
};

/**
 * 0.0 ms Latency Direct FIR Cabinet IR Convolver
 * Uses doubled circular history buffer for contiguous NEON dot product.
 */
struct ZeroLatencyFirCab {
    alignas(16) float irBuf[2][kMaxIrTaps]{};
    int irLen[2]{64, 64};
    std::atomic<int> activeSlot{0};

    alignas(16) float hist[kMaxIrTaps * 2]{};
    int writePos = 0;

    ZeroLatencyFirCab() {
        irBuf[0][0] = 1.0f;
        irBuf[1][0] = 1.0f;
    }

    void reset() {
        std::memset(hist, 0, sizeof(hist));
        writePos = 0;
    }

    // Called from non-RT thread: writes to inactive slot and atomically flips.
    void loadIr(const float* samples, int count) {
        const int nextSlot = 1 - activeSlot.load(std::memory_order_acquire);
        const int n = std::min(std::max(count, 1), kMaxIrTaps);
        // Pad length to multiple of 16 for clean NEON vectorization
        const int padded = std::min(kMaxIrTaps, ((n + 15) / 16) * 16);
        std::memset(irBuf[nextSlot], 0, sizeof(irBuf[nextSlot]));

        // Compute L2 energy for unified cabinet loudness (~0 dB passband, healthy headroom)
        double sumSq = 0.0;
        for (int i = 0; i < n; ++i) {
            sumSq += static_cast<double>(samples[i]) * static_cast<double>(samples[i]);
        }
        const float energy = static_cast<float>(std::sqrt(sumSq));
        float scale = energy > 1e-6f ? (0.36f / energy) : 1.0f;
        float peak = 0.0f;
        for (int i = 0; i < n; ++i) {
            peak = std::max(peak, std::fabs(samples[i] * scale));
        }
        if (peak > 0.92f) scale *= (0.92f / peak);

        // Store IR in forward time order; history stores newest-first via backward write
        for (int i = 0; i < n; ++i) {
            irBuf[nextSlot][i] = samples[i] * scale;
        }
        // Smooth fade-out on last 32 samples if truncated
        const int fade = std::min(32, n);
        for (int i = 0; i < fade; ++i) {
            const float w = 0.5f * (1.0f + std::cos(kPi * (i + 1) / static_cast<float>(fade)));
            irBuf[nextSlot][n - fade + i] *= w;
        }
        irLen[nextSlot] = padded;
        activeSlot.store(nextSlot, std::memory_order_release);
    }

    inline float process(float x) {
        // Write backwards so hist[writePos .. writePos + len - 1] is x[n], x[n-1], ..., x[n-len+1]
        writePos--;
        if (writePos < 0) writePos = kMaxIrTaps - 1;
        hist[writePos] = x;
        hist[writePos + kMaxIrTaps] = x;

        const int slot = activeSlot.load(std::memory_order_acquire);
        const float* h = irBuf[slot];
        const float* s = &hist[writePos];
        const int len = irLen[slot];

#if EVO_USE_NEON
        float32x4_t acc0 = vdupq_n_f32(0.0f);
        float32x4_t acc1 = vdupq_n_f32(0.0f);
        float32x4_t acc2 = vdupq_n_f32(0.0f);
        float32x4_t acc3 = vdupq_n_f32(0.0f);
        for (int i = 0; i < len; i += 16) {
            acc0 = vfmaq_f32(acc0, vld1q_f32(h + i),      vld1q_f32(s + i));
            acc1 = vfmaq_f32(acc1, vld1q_f32(h + i + 4),  vld1q_f32(s + i + 4));
            acc2 = vfmaq_f32(acc2, vld1q_f32(h + i + 8),  vld1q_f32(s + i + 8));
            acc3 = vfmaq_f32(acc3, vld1q_f32(h + i + 12), vld1q_f32(s + i + 12));
        }
        float32x4_t sum = vaddq_f32(vaddq_f32(acc0, acc1), vaddq_f32(acc2, acc3));
        return vaddvq_f32(sum);
#else
        float sum0 = 0.0f, sum1 = 0.0f, sum2 = 0.0f, sum3 = 0.0f;
        for (int i = 0; i < len; i += 4) {
            sum0 += h[i] * s[i];
            sum1 += h[i + 1] * s[i + 1];
            sum2 += h[i + 2] * s[i + 2];
            sum3 += h[i + 3] * s[i + 3];
        }
        return (sum0 + sum1) + (sum2 + sum3);
#endif
    }
};

/**
 * Real-Time Stereo Spring Reverb (Dispersive Allpass Cascade + Stereo Tank)
 * Zero buffer rebuild glitches when adjusting Decay smoothly!
 */
struct StereoSpringReverb {
    static constexpr int kMaxComb = 4096;
    static constexpr int kMaxAp = 1024;
    static constexpr int kMaxPre = 2048;

    float preBuf[kMaxPre]{};
    int prePos = 0, preDelay = 864;

    // 4 parallel damped combs per channel (tuned prime lengths for lush spring bloom)
    float combBuf[2][4][kMaxComb]{};
    int combLen[2][4]{};
    int combPos[2][4]{};
    float combLp[2][4]{};

    // 3 dispersive allpasses per channel (gives metallic guitar spring "drip"!)
    float apBuf[2][3][kMaxAp]{};
    int apLen[2][3]{};
    int apPos[2][3]{};

    OnePoleHPF inHpf;
    OnePoleLPF toneL, toneR;

    void init(float sr) {
        const float scale = sr / 48000.0f;
        preDelay = std::min(kMaxPre - 1, std::max(1, static_cast<int>(0.018f * sr)));

        const int baseCombs[4] = {1559, 1747, 1987, 2221};
        const int baseAps[3] = {191, 317, 509};

        for (int c = 0; c < 4; ++c) {
            combLen[0][c] = std::min(kMaxComb - 1, static_cast<int>(baseCombs[c] * scale));
            combLen[1][c] = std::min(kMaxComb - 1, static_cast<int>((baseCombs[c] + 37) * scale));
        }
        for (int a = 0; a < 3; ++a) {
            apLen[0][a] = std::min(kMaxAp - 1, static_cast<int>(baseAps[a] * scale));
            apLen[1][a] = std::min(kMaxAp - 1, static_cast<int>((baseAps[a] + 19) * scale));
        }

        inHpf.setFreq(240.0f, sr);
        toneL.setFreq(3800.0f, sr);
        toneR.setFreq(3800.0f, sr);
        reset();
    }

    void reset() {
        std::memset(preBuf, 0, sizeof(preBuf));
        std::memset(combBuf, 0, sizeof(combBuf));
        std::memset(combLp, 0, sizeof(combLp));
        std::memset(apBuf, 0, sizeof(apBuf));
        std::memset(combPos, 0, sizeof(combPos));
        std::memset(apPos, 0, sizeof(apPos));
        prePos = 0;
        inHpf.reset();
        toneL.reset();
        toneR.reset();
    }

    void setTone(float tonePct, float sr) {
        const float fc = 1400.0f + (tonePct / 100.0f) * 5200.0f;
        toneL.setFreq(fc, sr);
        toneR.setFreq(fc, sr);
    }

    inline void process(float monoIn, float decayPct, float& wetL, float& wetR) {
        const float pre = preBuf[prePos];
        preBuf[prePos] = inHpf.process(monoIn);
        if (++prePos >= preDelay) prePos = 0;

        const float fb = 0.62f + (decayPct / 100.0f) * 0.27f; // 0.62 .. 0.89
        const float damp = 0.34f;

        float out[2] = {0.0f, 0.0f};
        for (int ch = 0; ch < 2; ++ch) {
            float acc = 0.0f;
            for (int c = 0; c < 4; ++c) {
                int p = combPos[ch][c];
                const float delayed = combBuf[ch][c][p];
                combLp[ch][c] = delayed * (1.0f - damp) + combLp[ch][c] * damp;
                combBuf[ch][c][p] = pre + combLp[ch][c] * fb;
                if (++p >= combLen[ch][c]) p = 0;
                combPos[ch][c] = p;
                acc += delayed;
            }
            float s = acc * 0.28f;
            // Series dispersive allpass spring coil stages
            for (int a = 0; a < 3; ++a) {
                int p = apPos[ch][a];
                const float d = apBuf[ch][a][p];
                const float g = 0.62f;
                const float y = -s * g + d;
                apBuf[ch][a][p] = s + d * g;
                if (++p >= apLen[ch][a]) p = 0;
                apPos[ch][a] = p;
                s = y;
            }
            out[ch] = s;
        }
        wetL = toneL.process(out[0]);
        wetR = toneR.process(out[1]);
    }
};

/**
 * Stereo Ping-Pong Solo Delay with Analog Feedback Filtering
 */
struct StereoPingPongDelay {
    float bufL[kMaxDelaySamples]{};
    float bufR[kMaxDelaySamples]{};
    int writePos = 0;
    float smDelaySamples = 18240.0f;
    OnePoleLPF lpfL, lpfR;
    OnePoleHPF hpfL;

    void init(float sr) {
        lpfL.setFreq(3200.0f, sr);
        lpfR.setFreq(3000.0f, sr);
        hpfL.setFreq(170.0f, sr);
        reset();
    }

    void reset() {
        std::memset(bufL, 0, sizeof(bufL));
        std::memset(bufR, 0, sizeof(bufR));
        writePos = 0;
        lpfL.reset();
        lpfR.reset();
        hpfL.reset();
    }

    inline void process(float monoIn, float targetDelaySamples, float feedback, float& wetL, float& wetR) {
        smDelaySamples += (targetDelaySamples - smDelaySamples) * 0.002f;
        const float d = std::max(64.0f, std::min(static_cast<float>(kMaxDelaySamples - 4), smDelaySamples));
        const int dInt = static_cast<int>(d);
        const float frac = d - static_cast<float>(dInt);

        int r0 = writePos - dInt;
        if (r0 < 0) r0 += kMaxDelaySamples;
        int r1 = r0 - 1;
        if (r1 < 0) r1 += kMaxDelaySamples;

        const float tapL = bufL[r0] * (1.0f - frac) + bufL[r1] * frac;
        const float tapR = bufR[r0] * (1.0f - frac) + bufR[r1] * frac;

        const float filtL = hpfL.process(lpfL.process(tapL));
        const float filtR = lpfR.process(tapR);

        // Ping-pong L -> R -> L
        bufL[writePos] = monoIn + filtR * feedback;
        bufR[writePos] = filtL;

        if (++writePos >= kMaxDelaySamples) writePos = 0;

        // Wide stereo with 22% crossfeed for natural headphone image
        wetL = filtL + filtR * 0.22f;
        wetR = filtR + filtL * 0.22f;
    }
};

struct TelemetrySnapshot {
    float inputDb = -100.0f;
    float outDbL = -100.0f;
    float outDbR = -100.0f;
    bool gateOpen = true;
    bool gateEnabled = false;
    bool limiting = false;
};

struct TunerResult {
    float frequency = 0.0f;
    float confidence = 0.0f;
    float rmsDb = -100.0f;
};

class DspEngine {
public:
    // Lock-free atomic parameters (written from UI/JNI thread, read on AAudio RT thread)
    std::atomic<int> channel{0};         // 0 = BLUES, 1 = METAL
    std::atomic<float> ampGain{2.8f};
    std::atomic<float> ampBass{5.8f};
    std::atomic<float> ampMid{5.6f};
    std::atomic<float> ampTreble{6.2f};
    std::atomic<float> ampPresence{5.4f};
    std::atomic<float> ampMaster{6.8f};

    std::atomic<bool> gateEnabled{false};
    std::atomic<float> gateThresholdDb{-52.0f};
    std::atomic<float> gateReleaseMs{70.0f};

    std::atomic<bool> tsEnabled{false};
    std::atomic<float> tsDrive{2.5f};
    std::atomic<float> tsTone{5.4f};
    std::atomic<float> tsLevel{6.0f};

    std::atomic<bool> cabEnabled{true};
    std::atomic<float> cabLoCutHz{75.0f};
    std::atomic<float> cabHiCutHz{8800.0f};
    std::atomic<int> cabFastVoicing{1};  // 1 = 1x12 Blues, 2 = 4x12 Metal V30

    std::atomic<bool> reverbEnabled{true};
    std::atomic<float> reverbMix{34.0f};
    std::atomic<float> reverbDecay{56.0f};
    std::atomic<float> reverbTone{58.0f};

    std::atomic<bool> delayEnabled{false};
    std::atomic<float> delayTimeMs{380.0f};
    std::atomic<float> delayFeedback{26.0f};
    std::atomic<float> delayMix{18.0f};
    std::atomic<int> delayDivision{0};   // 0 = 1/4, 1 = 1/8, 2 = d1/8

    std::atomic<bool> ultraLowMode{false}; // true: 2x OS + 0ms Analog Fast Cab
    std::atomic<bool> muted{false};        // User mute OR tuner mute OR safety mute
    std::atomic<bool> tunerActive{false};

    // Telemetry (atomics updated per block, read by UI timer)
    std::atomic<float> peakIn{0.0f};
    std::atomic<float> peakOutL{0.0f};
    std::atomic<float> peakOutR{0.0f};
    std::atomic<bool> lastGateOpen{true};
    std::atomic<bool> lastLimiting{false};

    ZeroLatencyFirCab firCab;

    DspEngine() {
        init(48000.0f);
    }

    void init(float sampleRate) {
        sr = sampleRate > 8000.0f ? sampleRate : 48000.0f;
        curOsFactor = 4;
        osRate = sr * 4.0f;

        gateHpf.setFreq(115.0f, sr);
        gateHpf.reset();
        gateEnv = 0.0f;
        gateGain = 1.0f;
        gateIsOpen = true;
        gateHoldCount = 0;

        hb1.reset();
        hb2.reset();

        tsMidHump.setPeaking(780.0f, sr, 1.1f, 4.6f);
        tsToneLpf.setFreq(2800.0f, sr);
        lastTsTone = -1.0f;

        configureOsFilters(osRate);

        postDcBlock.setFreq(28.0f, sr);
        postDcBlock.reset();

        cabLoCut.setHighpass(85.0f, sr, 0.7071f);
        cabHiCut.setLowpass(7400.0f, sr, 0.7071f);
        lastLoCut = -1.0f;
        lastHiCut = -1.0f;

        lastEqCh = -1;
        lastFastCabCode = -1;
        updateToneStack(0, 5.0f, 5.0f, 5.0f, 5.0f);

        firCab.reset();
        reverb.init(sr);
        lastRevTone = -1.0f;
        delay.init(sr);

        limGain = 1.0f;
        smMuteGain = 1.0f;
        smChannel = 0.0f;
        smGain = 5.0f;
        smMaster = 6.5f;
        smTsMix = 0.0f;

        std::memset(tunerRing, 0, sizeof(tunerRing));
        tunerWritePos.store(0, std::memory_order_relaxed);
    }

    void loadCabinetIr(const float* samples, int count) {
        firCab.loadIr(samples, count);
    }

    /**
     * Core real-time DSP block processor.
     * Takes mono dry guitar input, outputs balanced stereo L+R (interleaved).
     */
    void processStereoBlock(const float* monoIn, float* stereoInterleavedOut, int numFrames) {
        const int targetCh = channel.load(std::memory_order_relaxed);
        const float targetGain = ampGain.load(std::memory_order_relaxed);
        const float bass = ampBass.load(std::memory_order_relaxed);
        const float mid = ampMid.load(std::memory_order_relaxed);
        const float treble = ampTreble.load(std::memory_order_relaxed);
        const float presence = ampPresence.load(std::memory_order_relaxed);
        const float targetMaster = ampMaster.load(std::memory_order_relaxed);

        const bool gEn = gateEnabled.load(std::memory_order_relaxed);
        const float gThreshDb = gateThresholdDb.load(std::memory_order_relaxed);
        const float gRelMs = gateReleaseMs.load(std::memory_order_relaxed);

        const float targetTs = tsEnabled.load(std::memory_order_relaxed) ? 1.0f : 0.0f;
        const float tDrive = tsDrive.load(std::memory_order_relaxed);
        const float tTone = tsTone.load(std::memory_order_relaxed);
        const float tLevel = tsLevel.load(std::memory_order_relaxed);

        const bool cEn = cabEnabled.load(std::memory_order_relaxed);
        const float loCut = cabLoCutHz.load(std::memory_order_relaxed);
        const float hiCut = cabHiCutHz.load(std::memory_order_relaxed);
        const bool uLow = ultraLowMode.load(std::memory_order_relaxed);
        const int osFactor = uLow ? 2 : 4;
        const int fastCabCode = (cEn && uLow) ? cabFastVoicing.load(std::memory_order_relaxed) : 0;

        const bool rEn = reverbEnabled.load(std::memory_order_relaxed);
        const float rMix = reverbMix.load(std::memory_order_relaxed);
        const float rDecay = reverbDecay.load(std::memory_order_relaxed);
        const float rTone = reverbTone.load(std::memory_order_relaxed);

        const bool dEn = delayEnabled.load(std::memory_order_relaxed);
        const float dTimeMs = delayTimeMs.load(std::memory_order_relaxed);
        const float dFdbkPct = delayFeedback.load(std::memory_order_relaxed);
        const float dMixPct = delayMix.load(std::memory_order_relaxed);
        const int dDiv = delayDivision.load(std::memory_order_relaxed);

        const float targetMute = muted.load(std::memory_order_relaxed) ? 0.0f : 1.0f;
        const bool tActive = tunerActive.load(std::memory_order_relaxed);

        // Update block-rate coefficients ONLY when changed
        if (osFactor != curOsFactor) {
            curOsFactor = osFactor;
            osRate = sr * static_cast<float>(osFactor);
            configureOsFilters(osRate);
        }
        updateToneStack(targetCh, bass, mid, treble, presence);
        if (fastCabCode > 0) updateFastCab(fastCabCode);

        if (std::fabs(tTone - lastTsTone) > 0.01f) {
            lastTsTone = tTone;
            tsToneLpf.setFreq(900.0f * std::pow(6.0f, tTone * 0.1f), sr);
        }
        if (std::fabs(loCut - lastLoCut) > 0.5f) {
            lastLoCut = loCut;
            cabLoCut.setHighpass(loCut, sr, 0.7071f);
        }
        if (std::fabs(hiCut - lastHiCut) > 5.0f) {
            lastHiCut = hiCut;
            cabHiCut.setLowpass(hiCut, sr, 0.7071f);
        }
        if (rEn && std::fabs(rTone - lastRevTone) > 0.5f) {
            lastRevTone = rTone;
            reverb.setTone(rTone, sr);
        }

        // Gate constants
        const float openThresh = std::pow(10.0f, gThreshDb / 20.0f);
        const float closeThresh = std::pow(10.0f, (gThreshDb - 3.5f) / 20.0f);
        const int holdSamples = static_cast<int>(0.022f * sr);
        const float detAtk = std::exp(-1.0f / std::max(1.0f, 0.0008f * sr));
        const float detRel = std::exp(-1.0f / std::max(1.0f, 0.018f * sr));
        const float gAtk = std::exp(-1.0f / std::max(1.0f, 0.0015f * sr));
        const float gRel = std::exp(-1.0f / std::max(1.0f, (gRelMs * 0.001f) * sr));
        constexpr float kGateFloor = 0.00003f;

        // TS-808 constants
        const float tsPreGain = 1.15f + std::pow(tDrive * 0.1f, 1.5f) * 23.0f;
        const float tsOutLevel = 0.28f + std::pow(tLevel * 0.1f, 1.35f) * 3.1f;

        // Reverb / Delay constants
        const float revWetGain = rEn ? (rMix / 100.0f) * 0.85f : 0.0f;
        const float revDryGain = rEn ? std::max(0.75f, 1.0f - (rMix / 100.0f) * 0.25f) : 1.0f;

        const float divMult = (dDiv == 1) ? 0.5f : (dDiv == 2 ? 0.75f : 1.0f);
        const float targetDelaySamples = std::max(0.035f, std::min(1.4f, (dTimeMs * divMult) * 0.001f)) * sr;
        const float dFeedback = std::max(0.0f, std::min(0.82f, (dFdbkPct / 100.0f) * 0.88f));
        const float dWetGain = dEn ? (dMixPct / 100.0f) * 0.88f : 0.0f;

        // Limiter constants (-0.3 dBFS brickwall ceiling)
        constexpr float kCeiling = 0.966f;
        constexpr float kKneeStart = kCeiling * 0.88f;
        const float limRel = std::exp(-1.0f / std::max(1.0f, 0.055f * sr));

        float blkPeakIn = 0.0f;
        float blkPeakL = 0.0f;
        float blkPeakR = 0.0f;
        float minLimGain = 1.0f;

        int tPos = tunerWritePos.load(std::memory_order_relaxed);

        for (int i = 0; i < numFrames; ++i) {
            const float dryIn = monoIn[i];
            const float absIn = std::fabs(dryIn);
            if (absIn > blkPeakIn) blkPeakIn = absIn;

            // Lock-free Pre-FX tuner tap ONLY when Tuner modal is open
            if (tActive) {
                tunerRing[tPos] = dryIn;
                if (++tPos >= kTunerBufSize) tPos = 0;
            }

            // 1. Noise Gate
            const float sc = gateHpf.process(dryIn);
            const float absSc = std::fabs(sc);
            gateEnv = (absSc > gateEnv)
                ? (detAtk * gateEnv + (1.0f - detAtk) * absSc)
                : (detRel * gateEnv + (1.0f - detRel) * absSc);

            float x;
            if (!gEn) {
                gateIsOpen = true;
                gateGain = gAtk * gateGain + (1.0f - gAtk) * 1.0f;
                x = dryIn * gateGain;
            } else {
                if (gateIsOpen) {
                    if (gateEnv < closeThresh) {
                        if (gateHoldCount > 0) gateHoldCount--;
                        else gateIsOpen = false;
                    } else {
                        gateHoldCount = holdSamples;
                    }
                } else if (gateEnv >= openThresh) {
                    gateIsOpen = true;
                    gateHoldCount = holdSamples;
                }
                const float gTarget = gateIsOpen ? 1.0f : kGateFloor;
                gateGain = (gTarget > gateGain)
                    ? (gAtk * gateGain + (1.0f - gAtk) * gTarget)
                    : (gRel * gateGain + (1.0f - gRel) * gTarget);
                x = dryIn * gateGain;
            }

            // Smooth amp & stomp parameters
            smChannel += (static_cast<float>(targetCh) - smChannel) * 0.015f;
            smGain += (targetGain - smGain) * 0.008f;
            smMaster += (targetMaster - smMaster) * 0.008f;
            smTsMix += (targetTs - smTsMix) * 0.02f;

            const float xForTs = (smTsMix > 0.001f) ? tsToneLpf.process(tsMidHump.process(x)) : x;

            // 2 & 3. Fused TS-808 + 2x/4x Oversampled Tube Amp
            float y;
            if (osFactor == 2) {
                float u0, u1;
                hb1.upsample(smTsMix > 0.001f ? xForTs : x, u0, u1);
                u0 = processOversampledSample(u0, smTsMix, tsPreGain, tsOutLevel, smChannel, smGain);
                u1 = processOversampledSample(u1, smTsMix, tsPreGain, tsOutLevel, smChannel, smGain);
                y = hb1.downsample(u0, u1);
            } else {
                float u0, u1, q0, q1, q2, q3;
                hb1.upsample(smTsMix > 0.001f ? xForTs : x, u0, u1);
                hb2.upsample(u0, q0, q1);
                hb2.upsample(u1, q2, q3);
                q0 = processOversampledSample(q0, smTsMix, tsPreGain, tsOutLevel, smChannel, smGain);
                q1 = processOversampledSample(q1, smTsMix, tsPreGain, tsOutLevel, smChannel, smGain);
                q2 = processOversampledSample(q2, smTsMix, tsPreGain, tsOutLevel, smChannel, smGain);
                q3 = processOversampledSample(q3, smTsMix, tsPreGain, tsOutLevel, smChannel, smGain);
                const float d0 = hb2.downsample(q0, q1);
                const float d1 = hb2.downsample(q2, q3);
                y = hb1.downsample(d0, d1);
            }

            // Tone Stack + Power Amp EQ
            y = eqBass.process(y);
            y = eqMid.process(y);
            y = eqTreble.process(y);
            y = eqPresence.process(y);
            y = eqResonance.process(y);
            y = postDcBlock.process(y);

            const float mNorm = smMaster * 0.1f;
            const float mGain = (mNorm <= 0.001f) ? 0.0f : std::pow(mNorm, 1.55f) * 0.95f;
            y *= mGain;
            y = std::max(-2.5f, std::min(2.5f, y));

            // 4. Cabinet Lo/Hi-Cut + 0ms NEON FIR IR Convolver OR 0ms Analog Fast Cab
            y = cabHiCut.process(cabLoCut.process(y));
            if (cEn) {
                if (fastCabCode > 0) {
                    y = fcLpf2.process(fcLpf1.process(fcBite.process(fcMidDip.process(fcRes.process(fcHpf.process(y)))))) * 0.36f;
                } else {
                    y = firCab.process(y);
                }
            } else {
                y *= 0.42f;
            }

            // 5. Stereo Spring Reverb (0 CPU when bypassed!)
            float outL = y;
            float outR = y;
            if (rEn) {
                float rvL = 0.0f, rvR = 0.0f;
                reverb.process(y, rDecay, rvL, rvR);
                outL = y * revDryGain + rvL * revWetGain;
                outR = y * revDryGain + rvR * revWetGain;
            }

            // 6. Stereo Ping-Pong Solo Delay (0 CPU when bypassed!)
            if (dEn) {
                float dlL = 0.0f, dlR = 0.0f;
                delay.process(y, targetDelaySamples, dFeedback, dlL, dlR);
                outL += dlL * dWetGain;
                outR += dlR * dWetGain;
            }

            // 7. Smooth Mute + Zero-Latency Stereo Brickwall Limiter (-0.3 dBFS)
            smMuteGain += (targetMute - smMuteGain) * 0.008f;
            outL *= smMuteGain;
            outR *= smMuteGain;

            const float absMax = std::max(std::fabs(outL), std::fabs(outR));
            const float tLim = (absMax > kCeiling) ? (kCeiling / absMax) : 1.0f;
            limGain = (tLim < limGain) ? tLim : (limRel * limGain + (1.0f - limRel) * tLim);
            if (limGain < minLimGain) minLimGain = limGain;

            outL *= limGain;
            outR *= limGain;

            if (std::fabs(outL) > kKneeStart) {
                const float sign = outL >= 0.0f ? 1.0f : -1.0f;
                const float over = (std::fabs(outL) - kKneeStart) / (kCeiling - kKneeStart);
                outL = sign * (kKneeStart + (kCeiling - kKneeStart) * std::tanh(over));
            }
            if (std::fabs(outR) > kKneeStart) {
                const float sign = outR >= 0.0f ? 1.0f : -1.0f;
                const float over = (std::fabs(outR) - kKneeStart) / (kCeiling - kKneeStart);
                outR = sign * (kKneeStart + (kCeiling - kKneeStart) * std::tanh(over));
            }

            outL = std::max(-kCeiling, std::min(kCeiling, outL));
            outR = std::max(-kCeiling, std::min(kCeiling, outR));

            stereoInterleavedOut[i * 2] = outL;
            stereoInterleavedOut[i * 2 + 1] = outR;

            const float aL = std::fabs(outL);
            const float aR = std::fabs(outR);
            if (aL > blkPeakL) blkPeakL = aL;
            if (aR > blkPeakR) blkPeakR = aR;
        }

        if (tActive) {
            tunerWritePos.store(tPos, std::memory_order_release);
        }

        // Publish telemetry atomics (max-hold until UI polls & resets)
        updateAtomicMax(peakIn, blkPeakIn);
        updateAtomicMax(peakOutL, blkPeakL);
        updateAtomicMax(peakOutR, blkPeakR);
        lastGateOpen.store(gateIsOpen || !gEn, std::memory_order_relaxed);
        lastLimiting.store(minLimGain < 0.955f, std::memory_order_relaxed);
    }

    TelemetrySnapshot consumeTelemetry() {
        TelemetrySnapshot snap;
        const float pIn = peakIn.exchange(0.0f, std::memory_order_relaxed);
        const float pL = peakOutL.exchange(0.0f, std::memory_order_relaxed);
        const float pR = peakOutR.exchange(0.0f, std::memory_order_relaxed);
        snap.inputDb = 20.0f * std::log10(std::max(pIn, 1e-5f));
        snap.outDbL = 20.0f * std::log10(std::max(pL, 1e-5f));
        snap.outDbR = 20.0f * std::log10(std::max(pR, 1e-5f));
        snap.gateOpen = lastGateOpen.load(std::memory_order_relaxed);
        snap.gateEnabled = gateEnabled.load(std::memory_order_relaxed);
        snap.limiting = lastLimiting.load(std::memory_order_relaxed);
        return snap;
    }

    /**
     * Off-thread 2x-decimated YIN pitch detection (called from UI/background thread).
     * Zero impact on AAudio real-time thread!
     */
    TunerResult computeYinPitch() const {
        TunerResult res;
        if (!tunerActive.load(std::memory_order_relaxed)) return res;

        float linear[kTunerBufSize];
        const int w = tunerWritePos.load(std::memory_order_acquire);
        for (int i = 0; i < kTunerBufSize; ++i) {
            linear[i] = tunerRing[(w + i) % kTunerBufSize];
        }

        float mean = 0.0f;
        for (int i = 0; i < kTunerBufSize; ++i) mean += linear[i];
        mean /= static_cast<float>(kTunerBufSize);

        constexpr int N = kTunerBufSize / 2; // 1024 @ sr/2
        constexpr int half = N / 2;          // 512
        const float effSr = sr * 0.5f;
        float buf[N];
        float rmsSq = 0.0f;
        for (int i = 0; i < N; ++i) {
            const float v = 0.5f * ((linear[i * 2] - mean) + (linear[i * 2 + 1] - mean));
            buf[i] = v;
            rmsSq += v * v;
        }

        const float rms = std::sqrt(rmsSq / static_cast<float>(N));
        res.rmsDb = 20.0f * std::log10(std::max(rms, 1e-6f));
        if (res.rmsDb < -56.0f) return res;

        const int minTau = std::max(8, static_cast<int>(std::floor(effSr / 1350.0f)));
        const int maxTau = std::min(half - 2, static_cast<int>(std::ceil(effSr / 50.0f)));
        float cmndf[half]{};
        cmndf[0] = 1.0f;

        float runningSum = 0.0f;
        for (int tau = 1; tau <= maxTau; ++tau) {
            float sum = 0.0f;
            for (int i = 0; i < half; ++i) {
                const float d = buf[i] - buf[i + tau];
                sum += d * d;
            }
            runningSum += sum;
            cmndf[tau] = (runningSum > 1e-12f) ? (sum * static_cast<float>(tau)) / runningSum : 1.0f;
        }

        int tauEst = -1;
        for (int tau = minTau; tau < maxTau; ++tau) {
            if (cmndf[tau] < 0.14f) {
                while (tau + 1 < maxTau && cmndf[tau + 1] < cmndf[tau]) tau++;
                tauEst = tau;
                break;
            }
        }
        if (tauEst < 0) {
            float best = 1.0f;
            for (int tau = minTau; tau < maxTau; ++tau) {
                if (cmndf[tau] < best) {
                    best = cmndf[tau];
                    tauEst = tau;
                }
            }
            if (best > 0.34f) return res;
        }

        float betterTau = static_cast<float>(tauEst);
        if (tauEst > 1 && tauEst < maxTau) {
            const float s0 = cmndf[tauEst - 1];
            const float s1 = cmndf[tauEst];
            const float s2 = cmndf[tauEst + 1];
            const float denom = 2.0f * (2.0f * s1 - s2 - s0);
            if (std::fabs(denom) > 1e-12f) {
                const float shift = (s2 - s0) / denom;
                if (std::fabs(shift) < 1.0f) betterTau += shift;
            }
        }

        const float freq = effSr / betterTau;
        if (std::isfinite(freq) && freq >= 48.0f && freq <= 1400.0f) {
            res.frequency = freq;
            res.confidence = std::max(0.0f, std::min(1.0f, 1.0f - cmndf[tauEst]));
        }
        return res;
    }

private:
    float sr = 48000.0f;
    float osRate = 192000.0f;
    int curOsFactor = 4;

    // Gate
    OnePoleHPF gateHpf;
    float gateEnv = 0.0f;
    float gateGain = 1.0f;
    bool gateIsOpen = true;
    int gateHoldCount = 0;

    // Oversampler
    HalfBand2x hb1, hb2;

    // TS-808
    OnePoleHPF tsInHpf;
    Biquad tsMidHump;
    OnePoleLPF tsToneLpf;
    float lastTsTone = -1.0f;

    // Blues Preamp
    OnePoleHPF bInHpf, bInterHpf1, bInterHpf2, bDcBlock;
    OnePoleLPF bInterLpf1;
    float bSagEnv = 0.0f;

    // Metal Preamp
    OnePoleHPF mInHpf, mInterHpf1, mInterHpf2, mInterHpf3, mDcBlock;
    OnePoleLPF mInterLpf1, mInterLpf2, mInterLpf3;

    // Tone Stack
    Biquad eqBass, eqMid, eqTreble, eqPresence, eqResonance;
    OnePoleHPF postDcBlock;
    int lastEqCh = -1;
    float lastBass = -1, lastMid = -1, lastTreble = -1, lastPresence = -1;

    // Cab Filters & 0ms Fast Cab
    Biquad cabLoCut, cabHiCut;
    float lastLoCut = -1.0f, lastHiCut = -1.0f;
    Biquad fcHpf, fcRes, fcMidDip, fcBite, fcLpf1, fcLpf2;
    int lastFastCabCode = -1;

    // Time FX
    StereoSpringReverb reverb;
    float lastRevTone = -1.0f;
    StereoPingPongDelay delay;

    // Output
    float limGain = 1.0f;
    float smMuteGain = 1.0f;
    float smChannel = 0.0f;
    float smGain = 5.0f;
    float smMaster = 6.5f;
    float smTsMix = 0.0f;

    // Lock-free tuner ring
    float tunerRing[kTunerBufSize]{};
    std::atomic<int> tunerWritePos{0};

    static inline void updateAtomicMax(std::atomic<float>& dst, float val) {
        float prev = dst.load(std::memory_order_relaxed);
        while (val > prev && !dst.compare_exchange_weak(prev, val, std::memory_order_relaxed)) {}
    }

    static inline float triodeClip(float x, float bias, float softness) {
        const float shifted = x + bias;
        const float y = shifted >= 0.0f
            ? std::tanh(shifted * softness)
            : std::tanh(shifted * (softness * 0.78f));
        const float dcRef = bias >= 0.0f
            ? std::tanh(bias * softness)
            : std::tanh(bias * softness * 0.78f);
        return y - dcRef;
    }

    static inline float coldClipper(float x) {
        const float s = x - 0.24f;
        const float y = s > 0.0f ? std::tanh(s * 1.45f) : (s / (1.0f + std::fabs(s) * 1.15f));
        return y + 0.21f;
    }

    void configureOsFilters(float rate) {
        tsInHpf.setFreq(720.0f, rate);
        bInHpf.setFreq(62.0f, rate);
        bInterHpf1.setFreq(85.0f, rate);
        bInterLpf1.setFreq(6800.0f, rate);
        bInterHpf2.setFreq(55.0f, rate);
        bDcBlock.setFreq(22.0f, rate);

        mInHpf.setFreq(125.0f, rate);
        mInterHpf1.setFreq(185.0f, rate);
        mInterLpf1.setFreq(5600.0f, rate);
        mInterHpf2.setFreq(145.0f, rate);
        mInterLpf2.setFreq(5200.0f, rate);
        mInterHpf3.setFreq(110.0f, rate);
        mInterLpf3.setFreq(6000.0f, rate);
        mDcBlock.setFreq(25.0f, rate);
    }

    void updateToneStack(int ch, float bass, float mid, float treble, float presence) {
        if (ch == lastEqCh &&
            std::fabs(bass - lastBass) < 0.01f &&
            std::fabs(mid - lastMid) < 0.01f &&
            std::fabs(treble - lastTreble) < 0.01f &&
            std::fabs(presence - lastPresence) < 0.01f) {
            return;
        }
        lastEqCh = ch; lastBass = bass; lastMid = mid; lastTreble = treble; lastPresence = presence;

        const float bNorm = (bass - 5.0f) * 0.2f;
        const float mNorm = (mid - 5.0f) * 0.2f;
        const float tNorm = (treble - 5.0f) * 0.2f;
        const float pNorm = (presence - 5.0f) * 0.2f;

        if (ch == 0) {
            eqBass.setLowShelf(135.0f, sr, 0.85f, bNorm * 7.5f + 0.8f);
            eqMid.setPeaking(660.0f, sr, 0.95f, mNorm * 8.0f + 0.5f);
            eqTreble.setHighShelf(2350.0f, sr, 0.8f, tNorm * 7.5f);
            eqPresence.setPeaking(3700.0f, sr, 1.15f, pNorm * 5.5f);
            eqResonance.setPeaking(105.0f, sr, 1.4f, 1.2f);
        } else {
            eqBass.setLowShelf(112.0f, sr, 0.95f, bNorm * 7.5f + 1.0f);
            eqMid.setPeaking(760.0f, sr, 1.05f, mNorm * 10.5f - 1.5f);
            eqTreble.setHighShelf(2550.0f, sr, 0.85f, tNorm * 7.5f + 0.8f);
            eqPresence.setPeaking(4100.0f, sr, 1.25f, pNorm * 6.5f + 1.0f);
            eqResonance.setPeaking(96.0f, sr, 1.8f, 2.2f);
        }
    }

    void updateFastCab(int code) {
        if (code == lastFastCabCode) return;
        lastFastCabCode = code;
        if (code == 1) {
            fcHpf.setHighpass(84.0f, sr, 0.78f);
            fcRes.setPeaking(118.0f, sr, 1.8f, 4.6f);
            fcMidDip.setPeaking(720.0f, sr, 1.5f, -2.8f);
            fcBite.setPeaking(2250.0f, sr, 1.8f, 3.8f);
            fcLpf1.setLowpass(5100.0f, sr, 0.82f);
            fcLpf2.setLowpass(5600.0f, sr, 0.7071f);
        } else {
            fcHpf.setHighpass(74.0f, sr, 0.85f);
            fcRes.setPeaking(98.0f, sr, 2.2f, 5.4f);
            fcMidDip.setPeaking(440.0f, sr, 1.5f, -4.4f);
            fcBite.setPeaking(3050.0f, sr, 2.1f, 5.4f);
            fcLpf1.setLowpass(4750.0f, sr, 0.90f);
            fcLpf2.setLowpass(5200.0f, sr, 0.7071f);
        }
    }

    inline float processOversampledSample(
        float sIn, float tsMix, float tsPreGain, float tsOutLevel, float chMix, float gainVal
    ) {
        if (tsMix > 0.001f) {
            const float hp = tsInHpf.process(sIn);
            const float tsOut = (std::tanh(hp * tsPreGain * 3.4f) * 0.85f + hp * 0.24f) * tsOutLevel;
            sIn = sIn * (1.0f - tsMix) + tsOut * tsMix;
        }
        if (chMix < 0.002f) {
            return processBluesOs(sIn, gainVal);
        }
        if (chMix > 0.998f) {
            return processMetalOs(sIn, gainVal);
        }
        return processBluesOs(sIn, gainVal) * (1.0f - chMix) + processMetalOs(sIn, gainVal) * chMix;
    }

    inline float processBluesOs(float x, float gainVal) {
        const float g = gainVal * 0.1f;
        const float preDrive = 1.6f + std::pow(g, 1.65f) * 16.5f;
        const float stage2Drive = 1.25f + std::pow(g, 1.35f) * 6.2f;

        float s = bInHpf.process(x);
        const float absS = std::fabs(s * preDrive);
        const float sagCoef = (absS > bSagEnv) ? 0.996f : 0.9997f;
        bSagEnv = sagCoef * bSagEnv + (1.0f - sagCoef) * std::min(absS, 4.0f);
        const float sagFactor = 1.0f / (1.0f + bSagEnv * 0.11f);

        s = triodeClip(s * preDrive * sagFactor, 0.17f, 1.05f);
        s = bInterLpf1.process(bInterHpf1.process(s));
        const float driven = triodeClip(s * stage2Drive, 0.12f, 1.15f);
        s = bInterHpf2.process(driven * 0.86f + s * 0.14f);
        s = bDcBlock.process(std::tanh(s * (1.25f + g * 0.55f)));
        return s * (0.72f / (1.0f + g * 0.35f));
    }

    inline float processMetalOs(float x, float gainVal) {
        const float g = gainVal * 0.1f;
        const float drive1 = 5.5f + std::pow(g, 1.45f) * 34.0f;
        const float drive2 = 2.6f + g * 5.8f;
        const float drive3 = 1.9f + g * 3.4f;

        float s = mInHpf.process(x);
        s = mInterLpf1.process(mInterHpf1.process(triodeClip(s * drive1, 0.14f, 1.25f)));
        s = mInterLpf2.process(mInterHpf2.process(triodeClip(s * drive2, 0.22f, 1.35f)));
        s = mInterLpf3.process(mInterHpf3.process(coldClipper(s * drive3)));
        s = mDcBlock.process(std::tanh(s * 1.65f));
        return s * 0.44f;
    }
};

} // namespace evoamp
