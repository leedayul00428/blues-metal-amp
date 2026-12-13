#include <jni.h>
#include <memory>
#include <string>

#include "aaudio_engine.h"

namespace {
std::unique_ptr<evoamp::AAudioEngine> gEngine;
JavaVM* gVm = nullptr;
jobject gCallbackObj = nullptr;
jmethodID gOnDisconnectMethod = nullptr;

evoamp::AAudioEngine& engine() {
    if (!gEngine) {
        gEngine = std::make_unique<evoamp::AAudioEngine>();
        gEngine->setDisconnectCallback([](const std::string& reason) {
            if (!gVm || !gCallbackObj || !gOnDisconnectMethod) return;
            JNIEnv* env = nullptr;
            bool attached = false;
            if (gVm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) != JNI_OK) {
                if (gVm->AttachCurrentThread(&env, nullptr) == JNI_OK) {
                    attached = true;
                }
            }
            if (env) {
                jstring jReason = env->NewStringUTF(reason.c_str());
                env->CallVoidMethod(gCallbackObj, gOnDisconnectMethod, jReason);
                env->DeleteLocalRef(jReason);
                if (env->ExceptionCheck()) env->ExceptionClear();
            }
            if (attached) gVm->DetachCurrentThread();
        });
    }
    return *gEngine;
}
} // namespace

extern "C" {

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
    gVm = vm;
    return JNI_VERSION_1_6;
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeRegisterCallback(JNIEnv* env, jobject thiz) {
    if (gCallbackObj) {
        env->DeleteGlobalRef(gCallbackObj);
        gCallbackObj = nullptr;
    }
    gCallbackObj = env->NewGlobalRef(thiz);
    jclass cls = env->GetObjectClass(thiz);
    gOnDisconnectMethod = env->GetMethodID(cls, "onNativeSafetyDisconnect", "(Ljava/lang/String;)V");
    engine();
}

JNIEXPORT jboolean JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeStart(
    JNIEnv*, jobject, jint mode, jint inDevId, jint outDevId, jint targetBursts
) {
    return engine().start(
        static_cast<evoamp::InputMode>(mode), inDevId, outDevId, targetBursts
    ) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeStop(JNIEnv*, jobject) {
    engine().stop();
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeSetInputChannel(JNIEnv*, jobject, jint ch) {
    engine().setInputChannel(ch);
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeSetUserMute(JNIEnv*, jobject, jboolean muted) {
    engine().setUserMute(muted == JNI_TRUE);
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeSetTunerMute(JNIEnv*, jobject, jboolean muted) {
    engine().setTunerMute(muted == JNI_TRUE);
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeSetTunerActive(JNIEnv*, jobject, jboolean active) {
    engine().dsp().tunerActive.store(active == JNI_TRUE, std::memory_order_relaxed);
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeTriggerSafetyMute(
    JNIEnv* env, jobject, jstring jReason
) {
    const char* cStr = env->GetStringUTFChars(jReason, nullptr);
    std::string reason = cStr ? cStr : "USB disconnected";
    if (cStr) env->ReleaseStringUTFChars(jReason, cStr);
    engine().triggerSafetyMute(reason);
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeClearSafetyMute(JNIEnv*, jobject) {
    engine().clearSafetyMute();
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeSetUltraLowMode(JNIEnv*, jobject, jboolean enabled) {
    engine().dsp().ultraLowMode.store(enabled == JNI_TRUE, std::memory_order_relaxed);
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeSetAmpParams(
    JNIEnv*, jobject, jint channel, jfloat gain, jfloat bass, jfloat mid,
    jfloat treble, jfloat presence, jfloat master
) {
    auto& d = engine().dsp();
    d.channel.store(channel == 1 ? 1 : 0, std::memory_order_relaxed);
    d.ampGain.store(gain, std::memory_order_relaxed);
    d.ampBass.store(bass, std::memory_order_relaxed);
    d.ampMid.store(mid, std::memory_order_relaxed);
    d.ampTreble.store(treble, std::memory_order_relaxed);
    d.ampPresence.store(presence, std::memory_order_relaxed);
    d.ampMaster.store(master, std::memory_order_relaxed);
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeSetGateParams(
    JNIEnv*, jobject, jboolean enabled, jfloat thresholdDb, jfloat releaseMs
) {
    auto& d = engine().dsp();
    d.gateEnabled.store(enabled == JNI_TRUE, std::memory_order_relaxed);
    d.gateThresholdDb.store(thresholdDb, std::memory_order_relaxed);
    d.gateReleaseMs.store(releaseMs, std::memory_order_relaxed);
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeSetTs808Params(
    JNIEnv*, jobject, jboolean enabled, jfloat drive, jfloat tone, jfloat level
) {
    auto& d = engine().dsp();
    d.tsEnabled.store(enabled == JNI_TRUE, std::memory_order_relaxed);
    d.tsDrive.store(drive, std::memory_order_relaxed);
    d.tsTone.store(tone, std::memory_order_relaxed);
    d.tsLevel.store(level, std::memory_order_relaxed);
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeSetCabParams(
    JNIEnv*, jobject, jboolean enabled, jfloat loCutHz, jfloat hiCutHz, jint fastVoicing
) {
    auto& d = engine().dsp();
    d.cabEnabled.store(enabled == JNI_TRUE, std::memory_order_relaxed);
    d.cabLoCutHz.store(loCutHz, std::memory_order_relaxed);
    d.cabHiCutHz.store(hiCutHz, std::memory_order_relaxed);
    d.cabFastVoicing.store(fastVoicing == 2 ? 2 : 1, std::memory_order_relaxed);
}

JNIEXPORT jboolean JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeLoadWavIr(
    JNIEnv* env, jobject, jbyteArray wavBytes
) {
    if (!wavBytes) return JNI_FALSE;
    const jsize len = env->GetArrayLength(wavBytes);
    jbyte* ptr = env->GetByteArrayElements(wavBytes, nullptr);
    bool ok = false;
    if (ptr && len > 44) {
        ok = engine().loadWavIrFromBytes(reinterpret_cast<const uint8_t*>(ptr), static_cast<size_t>(len));
    }
    if (ptr) env->ReleaseByteArrayElements(wavBytes, ptr, JNI_ABORT);
    return ok ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeSetReverbParams(
    JNIEnv*, jobject, jboolean enabled, jfloat mix, jfloat decay, jfloat tone
) {
    auto& d = engine().dsp();
    d.reverbEnabled.store(enabled == JNI_TRUE, std::memory_order_relaxed);
    d.reverbMix.store(mix, std::memory_order_relaxed);
    d.reverbDecay.store(decay, std::memory_order_relaxed);
    d.reverbTone.store(tone, std::memory_order_relaxed);
}

JNIEXPORT void JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativeSetDelayParams(
    JNIEnv*, jobject, jboolean enabled, jfloat timeMs, jfloat feedback, jfloat mix, jint division
) {
    auto& d = engine().dsp();
    d.delayEnabled.store(enabled == JNI_TRUE, std::memory_order_relaxed);
    d.delayTimeMs.store(timeMs, std::memory_order_relaxed);
    d.delayFeedback.store(feedback, std::memory_order_relaxed);
    d.delayMix.store(mix, std::memory_order_relaxed);
    d.delayDivision.store(division, std::memory_order_relaxed);
}

JNIEXPORT jfloatArray JNICALL
Java_com_evoamp_bluesmetal_NativeAudioEngine_nativePollTelemetry(JNIEnv* env, jobject) {
    const auto t = engine().consumeTelemetry();
    const auto st = engine().getStats();
    const auto tun = engine().computeTunerPitch();

    // Compact float array avoids JNI JSON string allocation overhead at 25 Hz
    jfloat vals[18] = {
        t.inputDb,
        t.outDbL,
        t.outDbR,
        t.gateOpen ? 1.0f : 0.0f,
        t.gateEnabled ? 1.0f : 0.0f,
        t.limiting ? 1.0f : 0.0f,
        tun.frequency,
        tun.confidence,
        tun.rmsDb,
        st.running ? 1.0f : 0.0f,
        static_cast<float>(st.sampleRate),
        static_cast<float>(st.framesPerBurst),
        static_cast<float>(st.bufferSizeFrames),
        static_cast<float>(st.xrunCount),
        st.outputExclusive ? 1.0f : 0.0f,
        st.inputExclusive ? 1.0f : 0.0f,
        st.estRoundTripMs,
        st.lowLatency ? 1.0f : 0.0f,
    };

    jfloatArray out = env->NewFloatArray(18);
    env->SetFloatArrayRegion(out, 0, 18, vals);
    return out;
}

} // extern "C"
