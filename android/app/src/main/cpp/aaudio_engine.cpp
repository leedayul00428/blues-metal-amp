#include "aaudio_engine.h"
#include "test_di_gen.h"

#include <android/log.h>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <thread>

#define LOG_TAG "EvoAmpAAudio"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

namespace evoamp {

namespace {

inline uint16_t readU16LE(const uint8_t* p) {
    return static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8);
}

inline uint32_t readU32LE(const uint8_t* p) {
    return static_cast<uint32_t>(p[0]) |
           (static_cast<uint32_t>(p[1]) << 8) |
           (static_cast<uint32_t>(p[2]) << 16) |
           (static_cast<uint32_t>(p[3]) << 24);
}

} // namespace

AAudioEngine::AAudioEngine() = default;

AAudioEngine::~AAudioEngine() {
    stop();
}

void AAudioEngine::setDisconnectCallback(DisconnectCallback cb) {
    std::lock_guard<std::mutex> lock(cbMutex_);
    disconnectCb_ = std::move(cb);
}

void AAudioEngine::updateMuteFlag() {
    const bool m = userMuted_.load(std::memory_order_relaxed) ||
                   tunerMuted_.load(std::memory_order_relaxed) ||
                   safetyMuted_.load(std::memory_order_relaxed);
    dsp_.muted.store(m, std::memory_order_relaxed);
}

void AAudioEngine::setInputChannel(int chIndex) {
    inputChannelIdx_.store(chIndex == 1 ? 1 : 0, std::memory_order_relaxed);
}

void AAudioEngine::setUserMute(bool m) {
    userMuted_.store(m, std::memory_order_relaxed);
    updateMuteFlag();
}

void AAudioEngine::setTunerMute(bool m) {
    tunerMuted_.store(m, std::memory_order_relaxed);
    updateMuteFlag();
}

void AAudioEngine::triggerSafetyMute(const std::string& reason) {
    const bool already = safetyMuted_.exchange(true, std::memory_order_acq_rel);
    updateMuteFlag();
    if (!already) {
        LOGW("SAFETY MUTE triggered: %s", reason.c_str());
        // Stop input stream safely off-callback so OS cannot route built-in tablet mic
        std::thread([this, reason]() {
            {
                std::lock_guard<std::mutex> lock(lifecycleMutex_);
                if (inputStream_) {
                    AAudioStream_requestStop(inputStream_);
                    AAudioStream_close(inputStream_);
                    inputStream_ = nullptr;
                }
            }
            DisconnectCallback cb;
            {
                std::lock_guard<std::mutex> lk(cbMutex_);
                cb = disconnectCb_;
            }
            if (cb) cb(reason);
        }).detach();
    }
}

void AAudioEngine::clearSafetyMute() {
    safetyMuted_.store(false, std::memory_order_release);
    updateMuteFlag();
}

AAudioStream* AAudioEngine::openOutputStream(int deviceId) {
    const aaudio_sharing_mode_t modes[2] = {
        AAUDIO_SHARING_MODE_EXCLUSIVE,
        AAUDIO_SHARING_MODE_SHARED,
    };

    for (aaudio_sharing_mode_t mode : modes) {
        AAudioStreamBuilder* builder = nullptr;
        if (AAudio_createStreamBuilder(&builder) != AAUDIO_OK || !builder) continue;

        AAudioStreamBuilder_setDirection(builder, AAUDIO_DIRECTION_OUTPUT);
        AAudioStreamBuilder_setPerformanceMode(builder, AAUDIO_PERFORMANCE_MODE_LOW_LATENCY);
        AAudioStreamBuilder_setSharingMode(builder, mode);
        AAudioStreamBuilder_setFormat(builder, AAUDIO_FORMAT_PCM_FLOAT);
        AAudioStreamBuilder_setChannelCount(builder, 2);
        AAudioStreamBuilder_setUsage(builder, AAUDIO_USAGE_MEDIA);
        AAudioStreamBuilder_setContentType(builder, AAUDIO_CONTENT_TYPE_MUSIC);
        if (deviceId != AAUDIO_UNSPECIFIED && deviceId > 0) {
            AAudioStreamBuilder_setDeviceId(builder, deviceId);
        }
        AAudioStreamBuilder_setDataCallback(builder, &AAudioEngine::onAudioReady, this);
        AAudioStreamBuilder_setErrorCallback(builder, &AAudioEngine::onErrorAfterClose, this);

        AAudioStream* stream = nullptr;
        aaudio_result_t res = AAudioStreamBuilder_openStream(builder, &stream);
        AAudioStreamBuilder_delete(builder);

        if (res == AAUDIO_OK && stream) {
            outputExclusive_ = (AAudioStream_getSharingMode(stream) == AAUDIO_SHARING_MODE_EXCLUSIVE);
            lowLatency_ = (AAudioStream_getPerformanceMode(stream) == AAUDIO_PERFORMANCE_MODE_LOW_LATENCY);
            LOGI("Output stream opened: sr=%d burst=%d cap=%d exclusive=%d lowLat=%d dev=%d",
                 AAudioStream_getSampleRate(stream),
                 AAudioStream_getFramesPerBurst(stream),
                 AAudioStream_getBufferCapacityInFrames(stream),
                 outputExclusive_, lowLatency_, AAudioStream_getDeviceId(stream));
            return stream;
        }
        LOGW("Output open failed (mode=%d, dev=%d): %s", mode, deviceId, AAudio_convertResultToText(res));
    }
    return nullptr;
}

AAudioStream* AAudioEngine::openInputStream(
    int deviceId, int sampleRate, int& outChannels, bool& outExclusive
) {
    // Try Exclusive + Unprocessed + Stereo first (ideal for Audient EVO 4 Ch 1 JFET!)
    struct Attempt {
        aaudio_sharing_mode_t sharing;
        aaudio_input_preset_t preset;
        int channels;
    };
    const Attempt attempts[] = {
        {AAUDIO_SHARING_MODE_EXCLUSIVE, AAUDIO_INPUT_PRESET_UNPROCESSED, 2},
        {AAUDIO_SHARING_MODE_EXCLUSIVE, AAUDIO_INPUT_PRESET_VOICE_PERFORMANCE, 2},
        {AAUDIO_SHARING_MODE_SHARED,    AAUDIO_INPUT_PRESET_UNPROCESSED, 2},
        {AAUDIO_SHARING_MODE_SHARED,    AAUDIO_INPUT_PRESET_GENERIC, 2},
        {AAUDIO_SHARING_MODE_EXCLUSIVE, AAUDIO_INPUT_PRESET_UNPROCESSED, 1},
        {AAUDIO_SHARING_MODE_SHARED,    AAUDIO_INPUT_PRESET_GENERIC, 1},
    };

    for (const auto& a : attempts) {
        AAudioStreamBuilder* builder = nullptr;
        if (AAudio_createStreamBuilder(&builder) != AAUDIO_OK || !builder) continue;

        AAudioStreamBuilder_setDirection(builder, AAUDIO_DIRECTION_INPUT);
        AAudioStreamBuilder_setPerformanceMode(builder, AAUDIO_PERFORMANCE_MODE_LOW_LATENCY);
        AAudioStreamBuilder_setSharingMode(builder, a.sharing);
        AAudioStreamBuilder_setInputPreset(builder, a.preset);
        AAudioStreamBuilder_setFormat(builder, AAUDIO_FORMAT_PCM_FLOAT);
        AAudioStreamBuilder_setSampleRate(builder, sampleRate);
        AAudioStreamBuilder_setChannelCount(builder, a.channels);
        if (deviceId != AAUDIO_UNSPECIFIED && deviceId > 0) {
            AAudioStreamBuilder_setDeviceId(builder, deviceId);
        }

        AAudioStream* stream = nullptr;
        aaudio_result_t res = AAudioStreamBuilder_openStream(builder, &stream);
        AAudioStreamBuilder_delete(builder);

        if (res == AAUDIO_OK && stream) {
            outChannels = AAudioStream_getChannelCount(stream);
            outExclusive = (AAudioStream_getSharingMode(stream) == AAUDIO_SHARING_MODE_EXCLUSIVE);
            LOGI("Input stream opened: sr=%d ch=%d burst=%d exclusive=%d preset=%d dev=%d",
                 AAudioStream_getSampleRate(stream), outChannels,
                 AAudioStream_getFramesPerBurst(stream), outExclusive,
                 a.preset, AAudioStream_getDeviceId(stream));
            return stream;
        }
    }
    LOGE("All AAudio input stream attempts failed for dev=%d", deviceId);
    return nullptr;
}

void AAudioEngine::ensureDiBuffers(float sr) {
    if (diBlues_.empty() || std::fabs(sr - static_cast<float>(sampleRate_)) > 1.0f) {
        diBlues_ = generateBluesDi(sr);
        diMetal_ = generateMetalDi(sr);
        diReadPos_ = 0;
    }
}

bool AAudioEngine::start(InputMode mode, int inputDeviceId, int outputDeviceId, int targetBursts) {
    std::lock_guard<std::mutex> lock(lifecycleMutex_);
    stopLocked();

    lastInputDevId_ = inputDeviceId;
    lastOutputDevId_ = outputDeviceId;
    targetBursts_ = std::max(1, std::min(6, targetBursts));
    inputMode_.store(static_cast<int>(mode), std::memory_order_release);
    safetyMuted_.store(false, std::memory_order_release);
    updateMuteFlag();

    // 1. Open Output Stream first to lock hardware native sample rate & burst size
    outputStream_ = openOutputStream(outputDeviceId);
    if (!outputStream_ && outputDeviceId != AAUDIO_UNSPECIFIED) {
        LOGW("Retrying output stream with default device");
        outputStream_ = openOutputStream(AAUDIO_UNSPECIFIED);
    }
    if (!outputStream_) {
        LOGE("Failed to open AAudio output stream");
        return false;
    }

    const int actualSr = AAudioStream_getSampleRate(outputStream_);
    const int burst = std::max(16, AAudioStream_getFramesPerBurst(outputStream_));
    const int cap = AAudioStream_getBufferCapacityInFrames(outputStream_);
    const int desiredBuf = std::min(cap, burst * targetBursts_);
    AAudioStream_setBufferSizeInFrames(outputStream_, desiredBuf);

    sampleRate_ = actualSr;
    framesPerBurst_ = burst;

    // Initialize DSP & TEST DI buffers at exact hardware native sample rate
    dsp_.init(static_cast<float>(actualSr));
    ensureDiBuffers(static_cast<float>(actualSr));
    diReadPos_ = 0;

    // Re-decode cached IR WAV if already loaded
    if (!lastIrWavBytes_.empty()) {
        std::vector<float> irSamples;
        if (decodeWavToSamples(lastIrWavBytes_.data(), lastIrWavBytes_.size(),
                               static_cast<float>(actualSr), irSamples)) {
            dsp_.loadCabinetIr(irSamples.data(), static_cast<int>(irSamples.size()));
        }
    }

    // 2. Open & Start Input Stream BEFORE Output Stream when in LIVE mode
    if (mode == InputMode::Live) {
        int inCh = 2;
        bool inExcl = false;
        inputStream_ = openInputStream(inputDeviceId, actualSr, inCh, inExcl);
        if (!inputStream_ && inputDeviceId != AAUDIO_UNSPECIFIED) {
            LOGW("Retrying input stream with default device");
            inputStream_ = openInputStream(AAUDIO_UNSPECIFIED, actualSr, inCh, inExcl);
        }
        if (!inputStream_) {
            stopLocked();
            return false;
        }
        actualInputChannels_.store(inCh, std::memory_order_release);
        inputExclusive_ = inExcl;

        aaudio_result_t inRes = AAudioStream_requestStart(inputStream_);
        if (inRes != AAUDIO_OK) {
            LOGE("Failed to start input stream: %s", AAudio_convertResultToText(inRes));
            stopLocked();
            return false;
        }
    } else {
        inputExclusive_ = false;
    }

    warmupCallbacks_ = 0;
    running_.store(true, std::memory_order_release);

    // 3. Start Output Stream (drives full-duplex real-time audio callback!)
    aaudio_result_t outRes = AAudioStream_requestStart(outputStream_);
    if (outRes != AAUDIO_OK) {
        LOGE("Failed to start output stream: %s", AAudio_convertResultToText(outRes));
        stopLocked();
        return false;
    }

    return true;
}

void AAudioEngine::stop() {
    std::lock_guard<std::mutex> lock(lifecycleMutex_);
    stopLocked();
}

void AAudioEngine::stopLocked() {
    running_.store(false, std::memory_order_release);

    if (outputStream_) {
        AAudioStream_requestStop(outputStream_);
        AAudioStream_close(outputStream_);
        outputStream_ = nullptr;
    }
    if (inputStream_) {
        AAudioStream_requestStop(inputStream_);
        AAudioStream_close(inputStream_);
        inputStream_ = nullptr;
    }
}

aaudio_data_callback_result_t AAudioEngine::onAudioReady(
    AAudioStream* /*stream*/, void* userData, void* audioData, int32_t numFrames
) {
    auto* self = static_cast<AAudioEngine*>(userData);
    auto* outStereo = static_cast<float*>(audioData);

    if (!self || !self->running_.load(std::memory_order_acquire) || numFrames <= 0) {
        std::memset(outStereo, 0, static_cast<size_t>(std::max(0, numFrames)) * 2 * sizeof(float));
        return AAUDIO_CALLBACK_RESULT_CONTINUE;
    }

    const int frames = std::min(numFrames, kMaxCallbackFrames);
    const auto mode = static_cast<InputMode>(self->inputMode_.load(std::memory_order_relaxed));

    if (mode == InputMode::Live) {
        AAudioStream* inStr = self->inputStream_;
        if (!inStr || self->safetyMuted_.load(std::memory_order_relaxed)) {
            std::memset(outStereo, 0, static_cast<size_t>(numFrames) * 2 * sizeof(float));
            return AAUDIO_CALLBACK_RESULT_CONTINUE;
        }

        const int inCh = std::max(1, std::min(2, self->actualInputChannels_.load(std::memory_order_relaxed)));

        // Canonical Google Oboe FullDuplexStream startup phase alignment:
        // Drain excess startup input backlog during first 3 callbacks (~6 ms) so
        // input FIFO sits strictly at minimum latency instead of queuing +20..40 ms!
        if (self->warmupCallbacks_ < 3) {
            self->warmupCallbacks_++;
            int guard = 0;
            while (guard++ < 16) {
                aaudio_result_t drained = AAudioStream_read(inStr, self->inScratch_, frames, 0);
                if (drained < frames) break;
            }
            std::memset(outStereo, 0, static_cast<size_t>(numFrames) * 2 * sizeof(float));
            return AAUDIO_CALLBACK_RESULT_CONTINUE;
        }

        aaudio_result_t readFrames = AAudioStream_read(inStr, self->inScratch_, frames, 0);
        if (readFrames < 0) {
            // Input disconnected or fatal error -> immediate safety mute!
            std::memset(outStereo, 0, static_cast<size_t>(numFrames) * 2 * sizeof(float));
            self->triggerSafetyMute("USB 오디오 입력 스트림 연결이 끊어져 자동 음소거되었습니다.");
            return AAUDIO_CALLBACK_RESULT_CONTINUE;
        }

        const int valid = std::min(static_cast<int>(readFrames), frames);
        const int selCh = std::min(self->inputChannelIdx_.load(std::memory_order_relaxed), inCh - 1);

        // Extract exact Front JFET Ch 1 (Left) or Ch 2 mono cleanly
        if (inCh == 2) {
            for (int i = 0; i < valid; ++i) {
                self->monoScratch_[i] = self->inScratch_[i * 2 + selCh];
            }
        } else {
            std::memcpy(self->monoScratch_, self->inScratch_, static_cast<size_t>(valid) * sizeof(float));
        }
        if (valid < frames) {
            std::memset(self->monoScratch_ + valid, 0, static_cast<size_t>(frames - valid) * sizeof(float));
        }
    } else {
        // Native C++ Karplus-Strong TEST DI Riff playback
        const auto& buf = (mode == InputMode::DiBlues) ? self->diBlues_ : self->diMetal_;
        if (buf.empty()) {
            std::memset(self->monoScratch_, 0, static_cast<size_t>(frames) * sizeof(float));
        } else {
            const size_t len = buf.size();
            size_t pos = self->diReadPos_ % len;
            for (int i = 0; i < frames; ++i) {
                self->monoScratch_[i] = buf[pos];
                if (++pos >= len) pos = 0;
            }
            self->diReadPos_ = pos;
        }
    }

    // Run full 100% native C++ DSP chain (0ms NEON FIR Cab + 4x Amp + FX + Brickwall Limiter)
    self->dsp_.processStereoBlock(self->monoScratch_, outStereo, frames);

    if (numFrames > frames) {
        std::memset(outStereo + frames * 2, 0, static_cast<size_t>(numFrames - frames) * 2 * sizeof(float));
    }

    return AAUDIO_CALLBACK_RESULT_CONTINUE;
}

void AAudioEngine::onErrorAfterClose(
    AAudioStream* /*stream*/, void* userData, aaudio_result_t error
) {
    auto* self = static_cast<AAudioEngine*>(userData);
    if (!self) return;
    LOGW("AAudio errorCallback: %s", AAudio_convertResultToText(error));
    if (error == AAUDIO_ERROR_DISCONNECTED) {
        self->triggerSafetyMute("EVO 4 USB 오디오 장치 연결이 해제되어 하울링 방지를 위해 자동 음소거되었습니다.");
    }
}

bool AAudioEngine::decodeWavToSamples(
    const uint8_t* data, size_t len, float targetSr, std::vector<float>& outMono
) {
    if (!data || len < 44) return false;
    if (std::memcmp(data, "RIFF", 4) != 0 || std::memcmp(data + 8, "WAVE", 4) != 0) return false;

    uint16_t audioFormat = 0;
    uint16_t numChannels = 0;
    uint32_t wavSr = 48000;
    uint16_t bitsPerSample = 0;
    const uint8_t* pcmPtr = nullptr;
    uint32_t pcmBytes = 0;

    size_t pos = 12;
    while (pos + 8 <= len) {
        const uint8_t* chunkId = data + pos;
        const uint32_t chunkSize = readU32LE(data + pos + 4);
        pos += 8;
        if (pos + chunkSize > len) break;

        if (std::memcmp(chunkId, "fmt ", 4) == 0 && chunkSize >= 16) {
            audioFormat = readU16LE(data + pos);
            numChannels = readU16LE(data + pos + 2);
            wavSr = readU32LE(data + pos + 4);
            bitsPerSample = readU16LE(data + pos + 14);
        } else if (std::memcmp(chunkId, "data", 4) == 0) {
            pcmPtr = data + pos;
            pcmBytes = chunkSize;
            break;
        }
        pos += chunkSize + (chunkSize & 1u);
    }

    if (!pcmPtr || numChannels == 0 || (audioFormat != 1 && audioFormat != 3)) return false;

    const int bytesPerSample = bitsPerSample / 8;
    if (bytesPerSample <= 0) return false;
    const int frameSize = bytesPerSample * numChannels;
    const int totalFrames = static_cast<int>(pcmBytes / static_cast<uint32_t>(frameSize));
    if (totalFrames < 8) return false;

    const int maxDecodeFrames = std::min(totalFrames, static_cast<int>(wavSr * 0.5f));
    std::vector<float> raw(maxDecodeFrames, 0.0f);

    for (int f = 0; f < maxDecodeFrames; ++f) {
        float sum = 0.0f;
        for (int c = 0; c < numChannels; ++c) {
            const uint8_t* p = pcmPtr + f * frameSize + c * bytesPerSample;
            float s = 0.0f;
            if (audioFormat == 3 && bitsPerSample == 32) {
                std::memcpy(&s, p, 4);
            } else if (audioFormat == 1 && bitsPerSample == 16) {
                int16_t v = static_cast<int16_t>(readU16LE(p));
                s = static_cast<float>(v) / 32768.0f;
            } else if (audioFormat == 1 && bitsPerSample == 24) {
                int32_t v = (static_cast<int32_t>(p[0])) |
                            (static_cast<int32_t>(p[1]) << 8) |
                            (static_cast<int32_t>(static_cast<int8_t>(p[2])) << 16);
                s = static_cast<float>(v) / 8388608.0f;
            } else if (audioFormat == 1 && bitsPerSample == 32) {
                int32_t v = static_cast<int32_t>(readU32LE(p));
                s = static_cast<float>(v) / 2147483648.0f;
            }
            sum += s;
        }
        raw[f] = sum / static_cast<float>(numChannels);
    }

    // Linear resample if WAV rate differs from hardware AAudio sample rate
    if (std::fabs(static_cast<float>(wavSr) - targetSr) < 1.0f) {
        outMono = std::move(raw);
    } else {
        const double ratio = static_cast<double>(wavSr) / static_cast<double>(targetSr);
        const int outLen = std::min(kMaxIrTaps, static_cast<int>(raw.size() / ratio));
        outMono.resize(outLen);
        for (int i = 0; i < outLen; ++i) {
            const double srcPos = i * ratio;
            const int i0 = static_cast<int>(srcPos);
            const int i1 = std::min(static_cast<int>(raw.size()) - 1, i0 + 1);
            const float frac = static_cast<float>(srcPos - i0);
            outMono[i] = raw[i0] * (1.0f - frac) + raw[i1] * frac;
        }
    }
    return !outMono.empty();
}

bool AAudioEngine::loadWavIrFromBytes(const uint8_t* data, size_t len) {
    if (!data || len < 44) return false;
    lastIrWavBytes_.assign(data, data + len);
    std::vector<float> samples;
    if (!decodeWavToSamples(data, len, static_cast<float>(sampleRate_), samples)) {
        return false;
    }
    dsp_.loadCabinetIr(samples.data(), static_cast<int>(samples.size()));
    return true;
}

EngineStats AAudioEngine::getStats() {
    std::lock_guard<std::mutex> lock(lifecycleMutex_);
    EngineStats st;
    st.running = running_.load(std::memory_order_relaxed);
    st.sampleRate = sampleRate_;
    st.framesPerBurst = framesPerBurst_;
    st.inputMode = inputMode_.load(std::memory_order_relaxed);
    st.safetyMuted = safetyMuted_.load(std::memory_order_relaxed);
    st.userMuted = userMuted_.load(std::memory_order_relaxed);
    st.ultraLowMode = dsp_.ultraLowMode.load(std::memory_order_relaxed);
    st.outputExclusive = outputExclusive_;
    st.inputExclusive = inputExclusive_;
    st.lowLatency = lowLatency_;
    st.inputChannels = actualInputChannels_.load(std::memory_order_relaxed);

    if (outputStream_) {
        st.bufferSizeFrames = AAudioStream_getBufferSizeInFrames(outputStream_);
        st.xrunCount = AAudioStream_getXRunCount(outputStream_);
        // Estimated full-duplex round-trip: output buffer + ~1 input burst + ~2ms USB hardware ADC/DAC
        const float outMs = (static_cast<float>(st.bufferSizeFrames) * 1000.0f) / std::max(1, sampleRate_);
        const float inMs = (st.inputMode == 0)
            ? (static_cast<float>(framesPerBurst_) * 1000.0f) / std::max(1, sampleRate_)
            : 0.0f;
        st.estRoundTripMs = std::round((outMs + inMs) * 10.0f) / 10.0f;
    } else {
        st.bufferSizeFrames = framesPerBurst_ * targetBursts_;
        st.estRoundTripMs = 0.0f;
    }
    return st;
}

TelemetrySnapshot AAudioEngine::consumeTelemetry() {
    return dsp_.consumeTelemetry();
}

TunerResult AAudioEngine::computeTunerPitch() {
    return dsp_.computeYinPitch();
}

} // namespace evoamp
