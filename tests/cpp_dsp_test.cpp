#include <cassert>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <fstream>
#include <vector>

#include "../android/app/src/main/cpp/dsp_engine.h"
#include "../android/app/src/main/cpp/test_di_gen.h"

using namespace evoamp;

static std::vector<float> loadWav16(const char* path) {
    std::ifstream f(path, std::ios::binary);
    assert(f.good());
    std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(f)), {});
    assert(bytes.size() > 44);
    size_t pos = 12;
    const uint8_t* pcm = nullptr;
    uint32_t pcmLen = 0;
    while (pos + 8 <= bytes.size()) {
        uint32_t sz = bytes[pos + 4] | (bytes[pos + 5] << 8) | (bytes[pos + 6] << 16) | (bytes[pos + 7] << 24);
        if (bytes[pos] == 'd' && bytes[pos + 1] == 'a' && bytes[pos + 2] == 't' && bytes[pos + 3] == 'a') {
            pcm = bytes.data() + pos + 8;
            pcmLen = sz;
            break;
        }
        pos += 8 + sz + (sz & 1);
    }
    assert(pcm && pcmLen > 100);
    int n = static_cast<int>(pcmLen / 2);
    std::vector<float> out(n);
    for (int i = 0; i < n; ++i) {
        int16_t v = static_cast<int16_t>(pcm[i * 2] | (pcm[i * 2 + 1] << 8));
        out[i] = static_cast<float>(v) / 32768.0f;
    }
    return out;
}

int main() {
    DspEngine dsp;
    dsp.init(48000.0f);

    // 1. Load real 48kHz Metal V30 IR WAV into 0ms Direct FIR Convolver
    auto v30 = loadWav16("irs/4x12-metal-v30.wav");
    assert(v30.size() == 2048);
    dsp.loadCabinetIr(v30.data(), static_cast<int>(v30.size()));

    // 2. Test full Metal Rhythm + TS-808 + Gate + V30 IR + Spring Reverb + Stereo Delay + Limiter
    dsp.channel = 1;
    dsp.ampGain = 7.8f;
    dsp.ampBass = 5.8f;
    dsp.ampMid = 4.2f;
    dsp.ampTreble = 6.8f;
    dsp.ampPresence = 6.6f;
    dsp.ampMaster = 6.8f;
    dsp.gateEnabled = true;
    dsp.gateThresholdDb = -46.0f;
    dsp.gateReleaseMs = 45.0f;
    dsp.tsEnabled = true;
    dsp.tsDrive = 1.2f;
    dsp.tsTone = 6.4f;
    dsp.tsLevel = 8.0f;
    dsp.cabEnabled = true;
    dsp.reverbEnabled = true;
    dsp.reverbMix = 22.0f;
    dsp.delayEnabled = true;
    dsp.delayTimeMs = 380.0f;
    dsp.delayMix = 25.0f;

    auto metalDi = generateMetalDi(48000.0f);
    assert(metalDi.size() > 200000);

    // Process 1 full second (48,000 samples in 96-frame AAudio bursts!) and benchmark speed
    constexpr int kBurst = 96;
    float outStereo[kBurst * 2];
    float maxAbs = 0.0f;
    double sumSqL = 0.0, sumSqR = 0.0, diffSq = 0.0;

    auto t0 = std::chrono::steady_clock::now();
    const int blocks = 48000 / kBurst;
    for (int b = 0; b < blocks; ++b) {
        dsp.processStereoBlock(metalDi.data() + b * kBurst, outStereo, kBurst);
        for (int i = 0; i < kBurst; ++i) {
            float l = outStereo[i * 2];
            float r = outStereo[i * 2 + 1];
            assert(std::isfinite(l) && std::isfinite(r));
            maxAbs = std::max(maxAbs, std::max(std::fabs(l), std::fabs(r)));
            sumSqL += l * l;
            sumSqR += r * r;
            diffSq += (l - r) * (l - r);
        }
    }
    auto t1 = std::chrono::steady_clock::now();
    double elapsedMs = std::chrono::duration<double, std::milli>(t1 - t0).count();

    float rmsL = static_cast<float>(std::sqrt(sumSqL / 48000.0));
    float rmsR = static_cast<float>(std::sqrt(sumSqR / 48000.0));
    float stereoDiff = static_cast<float>(std::sqrt(diffSq / 48000.0));

    assert(maxAbs <= 0.9661f); // Brickwall ceiling guaranteed!
    assert(rmsL > 0.05f && rmsR > 0.05f);
    assert(stereoDiff > 0.005f); // Genuine L/R stereo reverb & ping-pong delay!
    std::printf("[1] Full Metal 4x + 2048-tap FIR IR + Rev + Delay (1.0s @ 48kHz / 96f bursts): "
                "RMS=%.3f/%.3f peak=%.4f stereo=%.4f cpu=%.2fms (%.1f%% of 1 core)\n",
                rmsL, rmsR, maxAbs, stereoDiff, elapsedMs, elapsedMs / 10.0);

    // 3. Test Brickwall Limiter against extreme +20 dB burst
    float hot[kBurst];
    for (int i = 0; i < kBurst; ++i) hot[i] = 10.0f * std::sin(kTwoPi * 440.0f * i / 48000.0f);
    float hotPeak = 0.0f;
    for (int b = 0; b < 10; ++b) {
        dsp.processStereoBlock(hot, outStereo, kBurst);
        for (int i = 0; i < kBurst * 2; ++i) hotPeak = std::max(hotPeak, std::fabs(outStereo[i]));
    }
    assert(hotPeak <= 0.9661f);
    std::printf("[2] Brickwall Limiter (+20 dB surge): peak=%.4f <= 0.9660 OK\n", hotPeak);

    // 4. Test C++ Off-Thread YIN Chromatic Tuner across Drop C .. High E
    dsp.tunerActive = true;
    struct NoteCase { const char* name; float hz; };
    NoteCase cases[] = {
        {"C2 (Drop C)", 65.4064f},
        {"D2 (Drop D)", 73.4162f},
        {"Eb2 (Eb Std)", 77.7817f},
        {"E2 (Standard)", 82.4069f},
        {"A2 (Standard)", 110.0f},
        {"E4 (High E)", 329.6276f},
    };
    for (const auto& tc : cases) {
        for (int b = 0; b < 32; ++b) {
            float sig[kBurst];
            for (int i = 0; i < kBurst; ++i) {
                float t = static_cast<float>(b * kBurst + i) / 48000.0f;
                sig[i] = 0.35f * std::sin(kTwoPi * tc.hz * t) +
                         0.18f * std::sin(kTwoPi * tc.hz * 2.0f * t);
            }
            dsp.processStereoBlock(sig, outStereo, kBurst);
        }
        auto res = dsp.computeYinPitch();
        float centsErr = 1200.0f * std::log2(res.frequency / tc.hz);
        assert(res.frequency > 0.0f && std::fabs(centsErr) < 1.5f);
        std::printf("[3] C++ YIN %-14s -> %.2f Hz (err=%+.2f cents, conf=%.2f) OK\n",
                    tc.name, res.frequency, centsErr, res.confidence);
    }

    // 5. Test Blues DI generation + ULTRA LOW 0ms Analog Fast Cab mode
    auto bluesDi = generateBluesDi(48000.0f);
    dsp.channel = 0;
    dsp.ultraLowMode = true;
    dsp.cabFastVoicing = 1;
    dsp.ampGain = 3.5f;
    dsp.reverbEnabled = false;
    dsp.delayEnabled = false;
    float bPeak = 0.0f;
    for (int b = 0; b < 100; ++b) {
        dsp.processStereoBlock(bluesDi.data() + b * kBurst, outStereo, kBurst);
        for (int i = 0; i < kBurst * 2; ++i) {
            assert(std::isfinite(outStereo[i]));
            bPeak = std::max(bPeak, std::fabs(outStereo[i]));
        }
    }
    assert(bPeak > 0.05f && bPeak <= 0.9661f);
    std::printf("[4] Blues 2x ULTRA LOW + 0ms Analog Fast Cab: peak=%.4f OK\n", bPeak);

    std::printf("\nALL NATIVE C++17 DSP ENGINE TESTS PASSED!\n");
    return 0;
}
