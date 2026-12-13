#pragma once

#include <aaudio/AAudio.h>
#include <atomic>
#include <cstdint>
#include <functional>
#include <mutex>
#include <string>
#include <vector>

#include "dsp_engine.h"

namespace evoamp {

enum class InputMode : int {
    Live = 0,
    DiBlues = 1,
    DiMetal = 2,
};

struct EngineStats {
    bool running = false;
    int sampleRate = 48000;
    int framesPerBurst = 96;
    int bufferSizeFrames = 192;
    int xrunCount = 0;
    bool outputExclusive = false;
    bool inputExclusive = false;
    bool lowLatency = false;
    int inputChannels = 2;
    int inputMode = 0;
    bool safetyMuted = false;
    bool userMuted = false;
    bool ultraLowMode = false;
    float estRoundTripMs = 0.0f;
};

class AAudioEngine {
public:
    using DisconnectCallback = std::function<void(const std::string& reason)>;

    AAudioEngine();
    ~AAudioEngine();

    bool start(InputMode mode, int inputDeviceId, int outputDeviceId, int targetBursts = 2);
    void stop();

    void setInputChannel(int chIndex);
    void setUserMute(bool m);
    void setTunerMute(bool m);
    void triggerSafetyMute(const std::string& reason);
    void clearSafetyMute();

    bool loadWavIrFromBytes(const uint8_t* data, size_t len);
    void setDisconnectCallback(DisconnectCallback cb);

    DspEngine& dsp() { return dsp_; }
    EngineStats getStats();
    TelemetrySnapshot consumeTelemetry();
    TunerResult computeTunerPitch();

    // AAudio static callbacks
    static aaudio_data_callback_result_t onAudioReady(
        AAudioStream* stream, void* userData, void* audioData, int32_t numFrames
    );
    static void onErrorAfterClose(
        AAudioStream* stream, void* userData, aaudio_result_t error
    );

private:
    static constexpr int kMaxCallbackFrames = 4096;

    std::mutex lifecycleMutex_;
    DspEngine dsp_;

    AAudioStream* outputStream_ = nullptr;
    AAudioStream* inputStream_ = nullptr;

    std::atomic<bool> running_{false};
    std::atomic<int> inputMode_{0};
    std::atomic<int> inputChannelIdx_{0};
    std::atomic<int> actualInputChannels_{2};

    std::atomic<bool> userMuted_{false};
    std::atomic<bool> tunerMuted_{false};
    std::atomic<bool> safetyMuted_{false};

    int sampleRate_ = 48000;
    int framesPerBurst_ = 96;
    int targetBursts_ = 2;
    int lastInputDevId_ = AAUDIO_UNSPECIFIED;
    int lastOutputDevId_ = AAUDIO_UNSPECIFIED;
    bool outputExclusive_ = false;
    bool inputExclusive_ = false;
    bool lowLatency_ = false;

    // Preallocated RT callback scratch buffers (0 heap allocations in audio callback!)
    float inScratch_[kMaxCallbackFrames * 2]{};
    float monoScratch_[kMaxCallbackFrames]{};
    int warmupCallbacks_ = 0;

    // Native C++ TEST DI buffers
    std::vector<float> diBlues_;
    std::vector<float> diMetal_;
    size_t diReadPos_ = 0;

    // Last loaded raw WAV IR bytes (re-decoded if sample rate changes)
    std::vector<uint8_t> lastIrWavBytes_;

    DisconnectCallback disconnectCb_;
    std::mutex cbMutex_;

    void updateMuteFlag();
    void stopLocked();
    AAudioStream* openOutputStream(int deviceId);
    AAudioStream* openInputStream(int deviceId, int sampleRate, int& outChannels, bool& outExclusive);
    void ensureDiBuffers(float sr);
    bool decodeWavToSamples(const uint8_t* data, size_t len, float targetSr, std::vector<float>& outMono);
};

} // namespace evoamp
