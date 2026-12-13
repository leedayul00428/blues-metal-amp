package com.evoamp.bluesmetal

import android.Manifest
import android.annotation.SuppressLint
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var engine: NativeAudioEngine
    private val uiHandler = Handler(Looper.getMainLooper())

    private var pendingStartMode: Int? = null
    private var pendingStartDeviceId: String = ""

    private val requestMicPerm = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val mode = pendingStartMode
        val devId = pendingStartDeviceId
        pendingStartMode = null
        if (granted && mode != null) {
            val ok = engine.start(mode, devId)
            notifyEngineStarted(ok, if (ok) "" else "AAudio 스트림 시작에 실패했습니다.")
        } else {
            notifyEngineStarted(false, "마이크/USB 오디오 권한이 허용되지 않았습니다.")
        }
    }

    private val openWavPicker = registerForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri: Uri? ->
        if (uri == null) return@registerForActivityResult
        try {
            val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() }
            if (bytes == null || bytes.size < 44) {
                evalJs("window.__onNativeToast && window.__onNativeToast('올바른 WAV 파일이 아닙니다.');")
                return@registerForActivityResult
            }
            val name = queryDisplayName(uri) ?: "Custom IR.wav"
            val meta = engine.importCustomIrWav(name, bytes)
            if (meta != null) {
                val safeJson = JSONObject.quote(meta.toString())
                evalJs("window.__onNativeCustomIrAdded && window.__onNativeCustomIrAdded($safeJson);")
            } else {
                evalJs("window.__onNativeToast && window.__onNativeToast('WAV IR 디코딩 실패 (PCM/Float .wav 지원)');")
            }
        } catch (e: Exception) {
            val msg = JSONObject.quote("WAV IR 불러오기 오류: ${e.message}")
            evalJs("window.__onNativeToast && window.__onNativeToast($msg);")
        }
    }

    private val telemetryRunnable = object : Runnable {
        override fun run() {
            if (engine.isRunning) {
                val t = engine.pollTelemetry()
                if (t.size >= 18) {
                    val js = buildString(220) {
                        append("window.__onNativeTelemetry && window.__onNativeTelemetry([")
                        for (i in 0 until 18) {
                            if (i > 0) append(',')
                            val v = t[i]
                            append(if (v.isFinite()) v else 0f)
                        }
                        append("]);")
                    }
                    evalJs(js)
                }
            }
            uiHandler.postDelayed(this, 40L) // 25 Hz smooth metering & off-thread YIN tuner
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Fullscreen edge-to-edge landscape + Wake Lock on by default
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        enableImmersiveFullscreen()

        engine = NativeAudioEngine(
            context = this,
            onDevicesChanged = { json ->
                val quoted = JSONObject.quote(json)
                evalJs("window.__onNativeDevices && window.__onNativeDevices($quoted);")
            },
            onSafetyDisconnect = { reason ->
                val quoted = JSONObject.quote(reason)
                evalJs("window.__onNativeSafetyMute && window.__onNativeSafetyMute($quoted);")
            }
        )

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            setBackgroundColor(0xFF0E1013.toInt())
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.mediaPlaybackRequiresUserGesture = false
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            settings.setSupportZoom(false)

            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest
                ): WebResourceResponse? {
                    return assetLoader.shouldInterceptRequest(request.url)
                }
            }

            addJavascriptInterface(NativeJsBridge(), "NativeAmp")
        }

        setContentView(webView)
        webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
        uiHandler.post(telemetryRunnable)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) enableImmersiveFullscreen()
    }

    override fun onDestroy() {
        uiHandler.removeCallbacks(telemetryRunnable)
        engine.release()
        super.onDestroy()
    }

    private fun enableImmersiveFullscreen() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.hide(WindowInsetsCompat.Type.systemBars())
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    }

    private fun evalJs(script: String) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            webView.evaluateJavascript(script, null)
        } else {
            uiHandler.post { webView.evaluateJavascript(script, null) }
        }
    }

    private fun notifyEngineStarted(ok: Boolean, errorMsg: String) {
        val label = JSONObject.quote(engine.activeDeviceLabel)
        val err = JSONObject.quote(errorMsg)
        evalJs("window.__onNativeStartResult && window.__onNativeStartResult($ok, $label, $err);")
    }

    private fun queryDisplayName(uri: Uri): String? {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) return c.getString(0)
        }
        return uri.lastPathSegment
    }

    inner class NativeJsBridge {
        @JavascriptInterface
        fun isNativeApk(): Boolean = true

        @JavascriptInterface
        fun getDevicesJson(): String = engine.getInputDevicesJson()

        @JavascriptInterface
        fun getActiveDeviceLabel(): String = engine.activeDeviceLabel

        @JavascriptInterface
        fun getActiveDeviceId(): String =
            if (engine.activeInputDeviceId > 0) engine.activeInputDeviceId.toString() else ""

        @JavascriptInterface
        fun startEngine(mode: Int, deviceId: String, bursts: Int) {
            uiHandler.post {
                if (mode == 0 && ContextCompat.checkSelfPermission(
                        this@MainActivity, Manifest.permission.RECORD_AUDIO
                    ) != PackageManager.PERMISSION_GRANTED
                ) {
                    pendingStartMode = mode
                    pendingStartDeviceId = deviceId
                    requestMicPerm.launch(Manifest.permission.RECORD_AUDIO)
                    return@post
                }
                val ok = engine.start(mode, deviceId, bursts)
                notifyEngineStarted(ok, if (ok) "" else "AAudio 오디오 장치를 열 수 없습니다.")
            }
        }

        @JavascriptInterface
        fun stopEngine() {
            uiHandler.post { engine.stop() }
        }

        @JavascriptInterface
        fun setInputChannel(ch: Int) {
            engine.setInputChannel(ch)
        }

        @JavascriptInterface
        fun setUserMute(muted: Boolean) {
            engine.setUserMute(muted)
        }

        @JavascriptInterface
        fun setTunerMute(muted: Boolean) {
            engine.setTunerMute(muted)
        }

        @JavascriptInterface
        fun setTunerActive(active: Boolean) {
            engine.setTunerActive(active)
        }

        @JavascriptInterface
        fun clearSafetyMute() {
            engine.clearSafetyMute()
        }

        @JavascriptInterface
        fun setUltraLowMode(enabled: Boolean) {
            engine.setUltraLowMode(enabled)
        }

        @JavascriptInterface
        fun setWakeLock(enabled: Boolean) {
            uiHandler.post {
                if (enabled) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }

        @JavascriptInterface
        fun setAmpParams(
            channel: Int, gain: Float, bass: Float, mid: Float,
            treble: Float, presence: Float, master: Float
        ) {
            engine.setAmpParams(channel, gain, bass, mid, treble, presence, master)
        }

        @JavascriptInterface
        fun setGateParams(enabled: Boolean, thresholdDb: Float, releaseMs: Float) {
            engine.setGateParams(enabled, thresholdDb, releaseMs)
        }

        @JavascriptInterface
        fun setTs808Params(enabled: Boolean, drive: Float, tone: Float, level: Float) {
            engine.setTs808Params(enabled, drive, tone, level)
        }

        @JavascriptInterface
        fun setCabParams(enabled: Boolean, loCutHz: Float, hiCutHz: Float, fastVoicing: Int) {
            engine.setCabParams(enabled, loCutHz, hiCutHz, fastVoicing)
        }

        @JavascriptInterface
        fun loadCabinetIr(irId: String): Boolean {
            return engine.loadCabinetIrById(irId)
        }

        @JavascriptInterface
        fun listCustomIrsJson(): String = engine.listCustomIrsJson()

        @JavascriptInterface
        fun pickCustomIr() {
            uiHandler.post {
                openWavPicker.launch(arrayOf("audio/wav", "audio/x-wav", "audio/*"))
            }
        }

        @JavascriptInterface
        fun deleteCustomIr(irId: String): Boolean = engine.deleteCustomIr(irId)

        @JavascriptInterface
        fun setReverbParams(enabled: Boolean, mix: Float, decay: Float, tone: Float) {
            engine.setReverbParams(enabled, mix, decay, tone)
        }

        @JavascriptInterface
        fun setDelayParams(enabled: Boolean, timeMs: Float, feedback: Float, mix: Float, division: Int) {
            engine.setDelayParams(enabled, timeMs, feedback, mix, division)
        }
    }
}
