#pragma once

/**
 * Native C++ Physical-Modeling Electric Guitar TEST DI Synthesizer
 * Generates looping dry electric guitar pickup DI buffers (Blues E & Metal Drop-D)
 * so users can audition the native C++ DSP engine even without EVO 4 plugged in.
 */

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <vector>

namespace evoamp {

inline float midiToFreq(int midi) {
    return 440.0f * std::pow(2.0f, static_cast<float>(midi - 69) / 12.0f);
}

struct Rng32 {
    uint32_t s;
    explicit Rng32(uint32_t seed) : s(seed ? seed : 1u) {}
    inline float nextFloat() {
        s ^= s << 13;
        s ^= s >> 17;
        s ^= s << 5;
        return static_cast<float>(s) / 4294967296.0f;
    }
};

struct PluckParams {
    float startSec = 0.0f;
    float durationSec = 0.5f;
    int midi = 40;
    float velocity = 0.7f;
    bool palmMute = false;
    float bendSemitones = 0.0f;
    float vibratoHz = 0.0f;
    float vibratoCents = 0.0f;
    float pickPosition = 0.17f;
    float brightness = 0.7f;
    uint32_t seed = 1;
};

inline void renderPluck(std::vector<float>& target, float sr, const PluckParams& p) {
    const int startIdx = static_cast<int>(p.startSec * sr);
    const int total = static_cast<int>(p.durationSec * sr);
    if (startIdx >= static_cast<int>(target.size()) || total <= 32) return;

    Rng32 rng(p.seed);
    const float baseFreq = midiToFreq(p.midi);
    const int maxPeriod = static_cast<int>(std::ceil(sr / std::max(40.0f, baseFreq * 0.85f))) + 8;
    std::vector<float> line(maxPeriod, 0.0f);

    const int initP = std::min(maxPeriod - 4, std::max(8, static_cast<int>(std::round(sr / baseFreq))));
    const int comb = std::max(2, static_cast<int>(std::round(initP * p.pickPosition)));

    std::vector<float> exc(initP, 0.0f);
    float lp = 0.0f;
    for (int i = 0; i < initP; ++i) {
        const float w = rng.nextFloat() * 2.0f - 1.0f;
        lp += (0.28f + p.brightness * 0.45f) * (w - lp);
        exc[i] = lp;
    }
    for (int i = 0; i < initP; ++i) {
        const float del = (i >= comb) ? exc[i - comb] : 0.0f;
        line[i] = (exc[i] - 0.82f * del) * p.velocity;
    }

    const float damp = p.palmMute ? 0.962f : (0.9965f - (1.0f - p.brightness) * 0.0025f);
    const float lpBlend = p.palmMute ? 0.64f : (0.18f + (1.0f - p.brightness) * 0.34f);

    int wPtr = 0;
    float prevOut = 0.0f;
    const int relSamples = std::min(total, static_cast<int>((p.palmMute ? 0.045f : 0.055f) * sr));
    const int relStart = total - relSamples;
    const int clickLen = static_cast<int>(0.003f * sr);

    for (int n = 0; n < total; ++n) {
        const int idx = startIdx + n;
        if (idx >= static_cast<int>(target.size())) break;

        float semi = 0.0f;
        const float frac = static_cast<float>(n) / static_cast<float>(total);
        if (p.bendSemitones != 0.0f && frac > 0.14f) {
            const float prog = std::min(1.0f, (frac - 0.14f) / 0.28f);
            semi += p.bendSemitones * (prog * prog * (3.0f - 2.0f * prog));
        }
        if (p.vibratoHz > 0.0f && frac > 0.32f) {
            const float vd = std::min(1.0f, (frac - 0.32f) / 0.25f);
            semi += (p.vibratoCents * 0.01f) * vd * std::sin(6.2831853f * p.vibratoHz * (static_cast<float>(n) / sr));
        }

        const float freq = baseFreq * std::pow(2.0f, semi / 12.0f);
        const float delayF = std::min(static_cast<float>(maxPeriod - 3), std::max(4.0f, sr / freq));
        const int dInt = static_cast<int>(delayF);
        const float dFrac = delayF - static_cast<float>(dInt);

        int r0 = wPtr - dInt;
        if (r0 < 0) r0 += maxPeriod;
        int r1 = r0 - 1;
        if (r1 < 0) r1 += maxPeriod;

        const float sample = line[r0] * (1.0f - dFrac) + line[r1] * dFrac;
        const float filt = sample * (1.0f - lpBlend) + prevOut * lpBlend;
        prevOut = sample;

        line[wPtr] = filt * damp;
        if (++wPtr >= maxPeriod) wPtr = 0;

        float env = 1.0f;
        if (n < 48) env = static_cast<float>(n) / 48.0f;
        else if (n > relStart) env = 1.0f - static_cast<float>(n - relStart) / std::max(1, relSamples);

        float click = 0.0f;
        if (n < clickLen) {
            click = (rng.nextFloat() * 2.0f - 1.0f) * p.velocity * (p.palmMute ? 0.16f : 0.09f) *
                    (1.0f - static_cast<float>(n) / static_cast<float>(clickLen));
        }
        target[idx] += (sample + click) * env;
    }
}

inline void applyPickupFilter(std::vector<float>& data, float sr, float resHz, float q, float level) {
    const float w0 = 6.2831853f * resHz / sr;
    const float cosW = std::cos(w0);
    const float alpha = std::sin(w0) / (2.0f * q);
    const float a0 = 1.0f + alpha;
    const float b0 = ((1.0f - cosW) * 0.5f) / a0;
    const float b1 = (1.0f - cosW) / a0;
    const float b2 = b0;
    const float a1 = (-2.0f * cosW) / a0;
    const float a2 = (1.0f - alpha) / a0;

    float z1 = 0.0f, z2 = 0.0f, hpX = 0.0f, hpY = 0.0f;
    const float hpAlpha = 1.0f / (1.0f + 6.2831853f * 65.0f / sr);
    float peak = 0.0f;

    for (float& s : data) {
        const float lp = b0 * s + z1;
        z1 = b1 * s - a1 * lp + z2;
        z2 = b2 * s - a2 * lp;
        const float y = hpAlpha * (hpY + lp - hpX);
        hpX = lp; hpY = y;
        s = y;
        peak = std::max(peak, std::fabs(y));
    }
    const float norm = (peak > 1e-6f) ? (level / peak) : 1.0f;
    for (float& s : data) s *= norm;
}

inline void addDiChord(
    std::vector<float>& out, float sr, float startSec, float durSec,
    std::initializer_list<int> midis, PluckParams base, float strumSec
) {
    int idx = 0;
    for (int m : midis) {
        PluckParams p = base;
        p.startSec = startSec + idx * strumSec;
        p.durationSec = std::max(0.08f, durSec - idx * strumSec);
        p.midi = m;
        p.seed = base.seed + static_cast<uint32_t>(idx * 31);
        renderPluck(out, sr, p);
        idx++;
    }
}

inline std::vector<float> generateBluesDi(float sr) {
    const float beat = 60.0f / 92.0f;
    std::vector<float> data(static_cast<size_t>(beat * 16.0f * sr), 0.0f);

    PluckParams base;
    base.brightness = 0.74f;
    base.pickPosition = 0.21f;

    base.velocity = 0.48f; base.seed = 101;
    addDiChord(data, sr, 0.0f * beat, 1.35f * beat, {40, 47, 50, 56}, base, 0.015f);

    renderPluck(data, sr, {1.5f * beat, 0.5f * beat, 52, 0.58f, false, 0, 0, 0, 0.2f, 0.74f, 102});
    renderPluck(data, sr, {2.0f * beat, 0.48f * beat, 55, 0.66f, false, 0, 0, 0, 0.2f, 0.76f, 103});
    renderPluck(data, sr, {2.5f * beat, 1.4f * beat, 57, 0.80f, false, 2.0f, 5.4f, 22.0f, 0.2f, 0.78f, 104});

    renderPluck(data, sr, {4.0f * beat, 0.65f * beat, 59, 0.72f, false, 0, 0, 0, 0.2f, 0.76f, 201});
    renderPluck(data, sr, {4.66f * beat, 0.55f * beat, 57, 0.68f, false, 0, 0, 0, 0.2f, 0.74f, 202});
    renderPluck(data, sr, {5.25f * beat, 0.7f * beat, 55, 0.74f, false, 0.45f, 0, 0, 0.2f, 0.76f, 203});
    base.velocity = 0.62f; base.seed = 204;
    addDiChord(data, sr, 6.0f * beat, 1.8f * beat, {40, 52, 55, 59}, base, 0.014f);

    base.velocity = 0.56f; base.seed = 301;
    addDiChord(data, sr, 8.0f * beat, 1.4f * beat, {45, 52, 55, 61}, base, 0.015f);
    renderPluck(data, sr, {9.5f * beat, 0.55f * beat, 62, 0.76f, false, 0, 0, 0, 0.19f, 0.80f, 302});
    renderPluck(data, sr, {10.0f * beat, 1.85f * beat, 64, 0.88f, false, 1.0f, 5.8f, 28.0f, 0.18f, 0.82f, 303});

    base.velocity = 0.64f; base.seed = 401;
    addDiChord(data, sr, 12.0f * beat, 0.9f * beat, {47, 51, 57, 59}, base, 0.013f);
    base.velocity = 0.58f; base.seed = 402;
    addDiChord(data, sr, 13.0f * beat, 0.9f * beat, {45, 52, 55, 57}, base, 0.013f);
    renderPluck(data, sr, {14.0f * beat, 1.45f * beat, 40, 0.75f, false, 0, 0, 0, 0.2f, 0.72f, 403});
    renderPluck(data, sr, {14.02f * beat, 1.43f * beat, 52, 0.62f, false, 0, 0, 0, 0.2f, 0.74f, 404});

    applyPickupFilter(data, sr, 3150.0f, 2.3f, 0.34f);
    return data;
}

inline std::vector<float> generateMetalDi(float sr) {
    const float beat = 60.0f / 136.0f;
    const float s16 = beat * 0.25f;
    std::vector<float> data(static_cast<size_t>(beat * 16.0f * sr), 0.0f);

    // Subtle humbucker idle floor so Noise Gate clamping is clearly audible on rests
    Rng32 rng(666);
    for (size_t i = 0; i < data.size(); ++i) {
        data[i] = std::sin(6.2831853f * 60.0f * static_cast<float>(i) / sr) * 0.0008f +
                  (rng.nextFloat() * 2.0f - 1.0f) * 0.0005f;
    }

    auto chug = [&](float step, float vel, uint32_t seed) {
        renderPluck(data, sr, {step * s16, 1.05f * s16, 38, vel, true, 0, 0, 0, 0.13f, 0.78f, seed});
    };
    auto pChord = [&](float step, float dur, int root, float vel, uint32_t seed) {
        PluckParams p;
        p.velocity = vel; p.brightness = 0.84f; p.pickPosition = 0.14f; p.seed = seed;
        addDiChord(data, sr, step * s16, dur * s16, {root, root + 7, root + 12}, p, 0.005f);
    };

    chug(0, 0.88f, 1); chug(1, 0.76f, 2); chug(2, 0.86f, 3);
    pChord(4, 2.2f, 38, 0.94f, 10);
    chug(7, 0.82f, 4); chug(8, 0.88f, 5); chug(9, 0.78f, 6);
    pChord(10, 2.5f, 41, 0.95f, 20);

    chug(16, 0.90f, 7); chug(17, 0.78f, 8); chug(18, 0.88f, 9);
    pChord(20, 2.0f, 43, 0.95f, 30);
    chug(23, 0.84f, 10); chug(24, 0.88f, 11);
    pChord(26, 1.8f, 41, 0.92f, 40);
    pChord(28, 2.4f, 38, 0.96f, 50);

    chug(32, 0.90f, 21); chug(33, 0.78f, 22); chug(34, 0.88f, 23); chug(35, 0.80f, 24);
    pChord(36, 2.2f, 43, 0.95f, 70);
    chug(39, 0.84f, 25); chug(40, 0.90f, 26); chug(41, 0.78f, 27);
    pChord(42, 2.5f, 45, 0.96f, 80);

    chug(48, 0.92f, 28); chug(49, 0.82f, 29); chug(50, 0.90f, 30);
    pChord(52, 2.2f, 41, 0.94f, 90);
    renderPluck(data, sr, {55.0f * s16, 5.5f * s16, 62, 0.94f, false, 0, 6.4f, 35.0f, 0.11f, 0.92f, 95});

    applyPickupFilter(data, sr, 2450.0f, 2.6f, 0.42f);
    return data;
}

} // namespace evoamp
