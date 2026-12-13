package com.evoamp.bluesmetal

import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

class NativeAudioEngine(
    private val context: Context,
    private val onDevicesChanged: (String) -> Unit,
    private val onSafetyDisconnect: (String) -> Unit,
) {
    companion object {
        init {
            System.loadLibrary("evoamp")
        }

        private const val AAUDIO_UNSPECIFIED = 0
    }

    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile var isRunning = false
        private set
    @Volatile var currentMode = 0 // 0=Live, 1=DI Blues, 2=DI Metal
        private set
    @Volatile var activeInputDeviceId = AAUDIO_UNSPECIFIED
        private set
    @Volatile var activeOutputDeviceId = AAUDIO_UNSPECIFIED
        private set
    @Volatile var activeDeviceLabel = ""
        private set
    @Volatile var inputChannelIndex = 0
        private set
    @Volatile var targetBursts = 2
        private set

    private val customIrDir: File = File(context.filesDir, "custom_irs").apply { mkdirs() }
    private val customIrIndexFile: File = File(customIrDir, "index.json")

    private val deviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
            mainHandler.post { onDevicesChanged(getInputDevicesJson()) }
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
            val removedUsbOrActive = removedDevices.any { dev ->
                dev.isSource && (
                    (activeInputDeviceId > 0 && dev.id == activeInputDeviceId) ||
                    isUsbAudio(dev)
                )
            }
            if (isRunning && currentMode == 0 && removedUsbOrActive) {
                nativeTriggerSafetyMute(
                    "EVO 4 USB 오디오 인터페이스 연결 해제 감지 — 하울링 방지를 위해 자동 음소거되었습니다."
                )
            }
            mainHandler.post { onDevicesChanged(getInputDevicesJson()) }
        }
    }

    init {
        nativeRegisterCallback()
        audioManager.registerAudioDeviceCallback(deviceCallback, mainHandler)
        // Preload default built-in 1x12 Blues Open IR into C++ NEON FIR engine
        loadCabinetIrById("builtin:1x12-blues-open")
    }

    fun release() {
        audioManager.unregisterAudioDeviceCallback(deviceCallback)
        stop()
    }

    // Called from C++ JNI thread when AAudio errorCallback receives AAUDIO_ERROR_DISCONNECTED
    @Suppress("unused")
    fun onNativeSafetyDisconnect(reason: String) {
        mainHandler.post {
            onSafetyDisconnect(reason)
            onDevicesChanged(getInputDevicesJson())
        }
    }

    private fun isUsbAudio(dev: AudioDeviceInfo): Boolean {
        return dev.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
            dev.type == AudioDeviceInfo.TYPE_USB_HEADSET
    }

    private fun deviceLabel(dev: AudioDeviceInfo): String {
        val prod = dev.productName?.toString()?.trim().orEmpty()
        val tag = when (dev.type) {
            AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET -> "USB"
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "유선"
            AudioDeviceInfo.TYPE_BUILTIN_MIC -> "내장 마이크"
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> "블루투스"
            else -> "오디오"
        }
        return if (prod.isNotEmpty()) "$prod ($tag)" else "$tag 입력 #${dev.id}"
    }

    fun getInputDevicesJson(): String {
        val inputs = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)
        // Sort EVO 4 / USB audio interfaces to the very top!
        val sorted = inputs.sortedWith(
            compareByDescending<AudioDeviceInfo> {
                val name = it.productName?.toString().orEmpty()
                name.contains("evo", ignoreCase = true) || name.contains("audient", ignoreCase = true)
            }.thenByDescending { isUsbAudio(it) }
                .thenBy { it.id }
        )

        val arr = JSONArray()
        for (dev in sorted) {
            val obj = JSONObject()
            obj.put("deviceId", dev.id.toString())
            obj.put("label", deviceLabel(dev))
            obj.put("isUsb", isUsbAudio(dev))
            arr.put(obj)
        }
        return arr.toString()
    }

    private fun findBestOutputDevice(preferredInputId: Int): AudioDeviceInfo? {
        val outputs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        // 1. Prefer EVO 4 / Audient USB output first
        outputs.firstOrNull { dev ->
            isUsbAudio(dev) && (
                dev.productName?.toString().orEmpty().contains("evo", ignoreCase = true) ||
                dev.productName?.toString().orEmpty().contains("audient", ignoreCase = true)
            )
        }?.let { return it }

        // 2. Any connected USB audio output (clock-locked to USB interface!)
        outputs.firstOrNull { isUsbAudio(it) }?.let { return it }

        // 3. Wired headphones (zero Bluetooth lag)
        outputs.firstOrNull {
            it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET
        }?.let { return it }

        // 4. Built-in speaker fallback (avoid Bluetooth for live guitar if possible)
        outputs.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }?.let { return it }

        return if (preferredInputId > 0) null else outputs.firstOrNull()
    }

    private fun findBestInputDevice(requestedId: Int): AudioDeviceInfo? {
        val inputs = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)
        if (requestedId > 0) {
            inputs.firstOrNull { it.id == requestedId }?.let { return it }
        }
        // Auto-pick EVO 4 / USB interface
        inputs.firstOrNull { dev ->
            isUsbAudio(dev) && (
                dev.productName?.toString().orEmpty().contains("evo", ignoreCase = true) ||
                dev.productName?.toString().orEmpty().contains("audient", ignoreCase = true)
            )
        }?.let { return it }
        inputs.firstOrNull { isUsbAudio(it) }?.let { return it }
        return inputs.firstOrNull()
    }

    fun start(mode: Int, requestedInputIdStr: String, bursts: Int = targetBursts): Boolean {
        currentMode = mode
        targetBursts = bursts.coerceIn(1, 6)

        val reqId = requestedInputIdStr.toIntOrNull() ?: AAUDIO_UNSPECIFIED
        val inDev = if (mode == 0) findBestInputDevice(reqId) else null
        val outDev = findBestOutputDevice(inDev?.id ?: AAUDIO_UNSPECIFIED)

        activeInputDeviceId = inDev?.id ?: AAUDIO_UNSPECIFIED
        activeOutputDeviceId = outDev?.id ?: AAUDIO_UNSPECIFIED
        activeDeviceLabel = when {
            mode == 0 && inDev != null -> deviceLabel(inDev)
            mode == 1 -> "TEST DI BLUES"
            mode == 2 -> "TEST DI METAL D"
            else -> "AAudio"
        }

        val ok = nativeStart(mode, activeInputDeviceId, activeOutputDeviceId, targetBursts)
        isRunning = ok
        return ok
    }

    fun stop() {
        isRunning = false
        nativeStop()
    }

    fun setInputChannel(ch: Int) {
        inputChannelIndex = if (ch == 1) 1 else 0
        nativeSetInputChannel(inputChannelIndex)
    }

    fun setUserMute(muted: Boolean) = nativeSetUserMute(muted)
    fun setTunerMute(muted: Boolean) = nativeSetTunerMute(muted)
    fun setTunerActive(active: Boolean) = nativeSetTunerActive(active)
    fun clearSafetyMute() = nativeClearSafetyMute()
    fun setUltraLowMode(enabled: Boolean) = nativeSetUltraLowMode(enabled)

    fun setAmpParams(
        channel: Int, gain: Float, bass: Float, mid: Float,
        treble: Float, presence: Float, master: Float
    ) = nativeSetAmpParams(channel, gain, bass, mid, treble, presence, master)

    fun setGateParams(enabled: Boolean, thresholdDb: Float, releaseMs: Float) =
        nativeSetGateParams(enabled, thresholdDb, releaseMs)

    fun setTs808Params(enabled: Boolean, drive: Float, tone: Float, level: Float) =
        nativeSetTs808Params(enabled, drive, tone, level)

    fun setCabParams(enabled: Boolean, loCutHz: Float, hiCutHz: Float, fastVoicing: Int) =
        nativeSetCabParams(enabled, loCutHz, hiCutHz, fastVoicing)

    fun setReverbParams(enabled: Boolean, mix: Float, decay: Float, tone: Float) =
        nativeSetReverbParams(enabled, mix, decay, tone)

    fun setDelayParams(enabled: Boolean, timeMs: Float, feedback: Float, mix: Float, division: Int) =
        nativeSetDelayParams(enabled, timeMs, feedback, mix, division)

    fun pollTelemetry(): FloatArray = nativePollTelemetry()

    // --- Built-in & Custom WAV Cabinet IR Storage ---
    fun loadCabinetIrById(irId: String): Boolean {
        val bytes: ByteArray? = when (irId) {
            "builtin:1x12-blues-open" -> readAssetBytes("www/irs/1x12-blues-open.wav")
            "builtin:4x12-metal-v30" -> readAssetBytes("www/irs/4x12-metal-v30.wav")
            else -> {
                val safeName = irId.removePrefix("custom:")
                val f = File(customIrDir, "$safeName.wav")
                if (f.exists()) f.readBytes() else readAssetBytes("www/irs/1x12-blues-open.wav")
            }
        }
        return if (bytes != null) nativeLoadWavIr(bytes) else false
    }

    private fun readAssetBytes(path: String): ByteArray? {
        return try {
            context.assets.open(path).use { it.readBytes() }
        } catch (_: Exception) {
            null
        }
    }

    fun listCustomIrsJson(): String {
        return try {
            if (customIrIndexFile.exists()) customIrIndexFile.readText() else "[]"
        } catch (_: Exception) {
            "[]"
        }
    }

    fun importCustomIrWav(displayName: String, wavBytes: ByteArray): JSONObject? {
        if (!nativeLoadWavIr(wavBytes)) return null

        val key = "${System.currentTimeMillis()}"
        val id = "custom:$key"
        val cleanName = displayName.replace(Regex("\\.wav$", RegexOption.IGNORE_CASE), "").take(36)
            .ifBlank { "Custom IR" }

        File(customIrDir, "$key.wav").writeBytes(wavBytes)

        val arr = try {
            if (customIrIndexFile.exists()) JSONArray(customIrIndexFile.readText()) else JSONArray()
        } catch (_: Exception) {
            JSONArray()
        }

        // Rough ms duration estimate from byte size (exact sample rate decoded in C++)
        val estMs = ((wavBytes.size.coerceAtLeast(44) - 44) / 96).coerceIn(1, 500)
        val meta = JSONObject().apply {
            put("id", id)
            put("name", cleanName)
            put("builtin", false)
            put("addedAt", System.currentTimeMillis())
            put("durationMs", estMs)
            put("sampleRate", 48000)
        }
        arr.put(meta)
        customIrIndexFile.writeText(arr.toString())
        return meta
    }

    fun deleteCustomIr(irId: String): Boolean {
        val safeName = irId.removePrefix("custom:")
        val f = File(customIrDir, "$safeName.wav")
        if (f.exists()) f.delete()

        val arr = try {
            if (customIrIndexFile.exists()) JSONArray(customIrIndexFile.readText()) else JSONArray()
        } catch (_: Exception) {
            JSONArray()
        }
        val next = JSONArray()
        for (i in 0 until arr.length()) {
            val row = arr.optJSONObject(i) ?: continue
            if (row.optString("id") != irId) next.put(row)
        }
        customIrIndexFile.writeText(next.toString())
        return true
    }

    // --- Native JNI Declarations ---
    private external fun nativeRegisterCallback()
    private external fun nativeStart(mode: Int, inDevId: Int, outDevId: Int, targetBursts: Int): Boolean
    private external fun nativeStop()
    private external fun nativeSetInputChannel(ch: Int)
    private external fun nativeSetUserMute(muted: Boolean)
    private external fun nativeSetTunerMute(muted: Boolean)
    private external fun nativeSetTunerActive(active: Boolean)
    private external fun nativeTriggerSafetyMute(reason: String)
    private external fun nativeClearSafetyMute()
    private external fun nativeSetUltraLowMode(enabled: Boolean)
    private external fun nativeSetAmpParams(
        channel: Int, gain: Float, bass: Float, mid: Float,
        treble: Float, presence: Float, master: Float
    )
    private external fun nativeSetGateParams(enabled: Boolean, thresholdDb: Float, releaseMs: Float)
    private external fun nativeSetTs808Params(enabled: Boolean, drive: Float, tone: Float, level: Float)
    private external fun nativeSetCabParams(enabled: Boolean, loCutHz: Float, hiCutHz: Float, fastVoicing: Int)
    private external fun nativeLoadWavIr(wavBytes: ByteArray): Boolean
    private external fun nativeSetReverbParams(enabled: Boolean, mix: Float, decay: Float, tone: Float)
    private external fun nativeSetDelayParams(
        enabled: Boolean, timeMs: Float, feedback: Float, mix: Float, division: Int
    )
    private external fun nativePollTelemetry(): FloatArray
}
