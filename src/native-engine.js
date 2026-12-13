/**
 * Native Android AAudio C++ Bridge Engine
 * Drop-in replacement for Web Audio GuitarAmpEngine when running inside EVO AMP APK.
 * Routes all DSP, I/O, USB disconnect safety, custom WAV IRs, and YIN tuner directly
 * to Native C++17 AAudio (libevoamp.so) via window.NativeAmp.
 */

export function isNativeApkRuntime() {
  return Boolean(
    typeof window !== 'undefined' &&
    window.NativeAmp &&
    typeof window.NativeAmp.isNativeApk === 'function' &&
    window.NativeAmp.isNativeApk()
  );
}

const MODE_MAP = {
  live: 0,
  'di-blues': 1,
  'di-metal': 2,
};

const DIV_MAP = {
  '1/4': 0,
  '1/8': 1,
  'd1/8': 2,
};

export class NativeAmpBridgeEngine {
  constructor(callbacks = {}) {
    this.callbacks = callbacks;
    this.bridge = window.NativeAmp;
    this.isRunning = false;
    this.isInitialized = true;

    this.inputMode = 'live';
    this.selectedDeviceId = '';
    this.activeDeviceLabel = '';
    this.inputChannelIndex = 0;

    this.userMuted = false;
    this.tunerMuted = false;
    this.safetyMuted = false;
    this.wakeLockEnabled = true;
    this.ultraLowMode = false;
    this.targetBursts = 2;

    this.params = null;
    this._pendingStartResolve = null;
    this._pendingStartReject = null;

    // Last polled native AAudio stats
    this.lastNativeStats = {
      sampleRate: 48000,
      framesPerBurst: 96,
      bufferSizeFrames: 192,
      xrunCount: 0,
      outputExclusive: false,
      inputExclusive: false,
      estRoundTripMs: null,
      lowLatency: true,
    };

    this._installGlobalHooks();
  }

  _installGlobalHooks() {
    window.__onNativeTelemetry = (arr) => {
      if (!Array.isArray(arr) || arr.length < 18) return;
      const [
        inputDb, outDbL, outDbR, gateOpen, gateEnabled, limiting,
        tunerFreq, tunerConf, tunerRmsDb,
        running, sampleRate, burst, bufFrames, xruns,
        outExcl, inExcl, estRtMs, lowLat,
      ] = arr;

      this.callbacks.onGateTelemetry?.({
        open: gateOpen >= 0.5,
        enabled: gateEnabled >= 0.5,
        inputDb,
        grDb: 0,
      });

      this.callbacks.onOutputTelemetry?.({
        dbL: outDbL,
        dbR: outDbR,
        grDb: limiting >= 0.5 ? -3.0 : 0.0,
        limiting: limiting >= 0.5,
      });

      if (tunerFreq > 0 || tunerRmsDb > -99) {
        this.callbacks.onTunerData?.({
          frequency: tunerFreq,
          confidence: tunerConf,
          rmsDb: tunerRmsDb,
        });
      }

      const prevSr = this.lastNativeStats.sampleRate;
      const prevRt = this.lastNativeStats.estRoundTripMs;
      const prevXruns = this.lastNativeStats.xrunCount;
      const prevExcl = this.lastNativeStats.outputExclusive;

      this.lastNativeStats = {
        sampleRate: Math.round(sampleRate) || 48000,
        framesPerBurst: Math.round(burst) || 96,
        bufferSizeFrames: Math.round(bufFrames) || 192,
        xrunCount: Math.round(xruns) || 0,
        outputExclusive: outExcl >= 0.5,
        inputExclusive: inExcl >= 0.5,
        estRoundTripMs: estRtMs > 0 ? Math.round(estRtMs * 10) / 10 : null,
        lowLatency: lowLat >= 0.5,
      };
      this.isRunning = running >= 0.5;

      if (
        prevSr !== this.lastNativeStats.sampleRate ||
        prevRt !== this.lastNativeStats.estRoundTripMs ||
        prevXruns !== this.lastNativeStats.xrunCount ||
        prevExcl !== this.lastNativeStats.outputExclusive
      ) {
        this._emitEngineStatus();
      }
    };

    window.__onNativeDevices = (jsonStr) => {
      try {
        const list = JSON.parse(jsonStr);
        const activeId = this.bridge.getActiveDeviceId?.() || '';
        this.callbacks.onDevicesChanged?.(list, activeId);
      } catch {}
    };

    window.__onNativeSafetyMute = (reason) => {
      this.safetyMuted = true;
      this.callbacks.onSafetyMute?.({ muted: true, reason });
      this._emitEngineStatus();
    };

    window.__onNativeStartResult = (ok, label, errMsg) => {
      this.isRunning = Boolean(ok);
      this.activeDeviceLabel = label || '';
      this._emitEngineStatus();
      if (this._pendingStartResolve) {
        const res = this._pendingStartResolve;
        const rej = this._pendingStartReject;
        this._pendingStartResolve = null;
        this._pendingStartReject = null;
        if (ok) res();
        else rej(new Error(errMsg || 'AAudio 엔진 시작 실패'));
      }
    };
  }

  async init(initialParams) {
    this.params = JSON.parse(JSON.stringify(initialParams));
    this.applyAllParams(this.params);
    if (this.params.cab?.irId) {
      await this.setCabinetIr(this.params.cab.irId);
    }
  }

  async start(mode = this.inputMode, deviceId = this.selectedDeviceId) {
    this.inputMode = mode;
    this.selectedDeviceId = deviceId || '';
    this.safetyMuted = false;
    this.bridge.clearSafetyMute();

    if (this.params) {
      this.applyAllParams(this.params);
    }

    const modeInt = MODE_MAP[mode] ?? 0;
    await new Promise((resolve, reject) => {
      this._pendingStartResolve = resolve;
      this._pendingStartReject = reject;
      this.bridge.startEngine(modeInt, this.selectedDeviceId, this.targetBursts);
    });

    await this.refreshAudioDevices();
    this._emitEngineStatus();
  }

  async stop() {
    this.bridge.stopEngine();
    this.isRunning = false;
    this._emitEngineStatus();
  }

  async setInputMode(mode, deviceId = this.selectedDeviceId) {
    this.inputMode = mode;
    if (deviceId !== undefined) this.selectedDeviceId = deviceId;
    await this.start(mode, this.selectedDeviceId);
  }

  setInputChannel(chIndex) {
    this.inputChannelIndex = chIndex === 1 ? 1 : 0;
    this.bridge.setInputChannel(this.inputChannelIndex);
    this._emitEngineStatus();
  }

  setUserMute(muted) {
    this.userMuted = Boolean(muted);
    this.bridge.setUserMute(this.userMuted);
    this._emitEngineStatus();
  }

  setTunerMute(muted) {
    this.tunerMuted = Boolean(muted);
    this.bridge.setTunerMute(this.tunerMuted);
  }

  setTunerActive(active) {
    this.bridge.setTunerActive(Boolean(active));
  }

  async setWakeLockEnabled(enabled) {
    this.wakeLockEnabled = Boolean(enabled);
    this.bridge.setWakeLock(this.wakeLockEnabled);
    this.callbacks.onWakeLockChange?.(this.wakeLockEnabled, true);
  }

  setUltraLowMode(enabled) {
    this.ultraLowMode = Boolean(enabled);
    this.bridge.setUltraLowMode(this.ultraLowMode);
    this._emitEngineStatus();
  }

  async clearSafetyMuteAndReconnect() {
    this.safetyMuted = false;
    this.bridge.clearSafetyMute();
    this.callbacks.onSafetyMute?.({ muted: false, reason: '' });
    await this.start(this.inputMode, this.selectedDeviceId);
  }

  async refreshAudioDevices() {
    try {
      const list = JSON.parse(this.bridge.getDevicesJson() || '[]');
      const activeId = this.bridge.getActiveDeviceId?.() || '';
      this.callbacks.onDevicesChanged?.(list, activeId);
      return list;
    } catch {
      return [];
    }
  }

  applyAllParams(params) {
    this.params = JSON.parse(JSON.stringify(params));
    this.setChannel(params.channel);
    this.setAmpParams(params.amp);
    this.setGateParams(params.gate);
    this.setTs808Params(params.ts808);
    this.setCabParams(params.cab);
    this.setReverbParams(params.reverb);
    this.setDelayParams(params.delay);
  }

  _pushAmp() {
    if (!this.params) return;
    const a = this.params.amp;
    this.bridge.setAmpParams(
      this.params.channel === 'metal' ? 1 : 0,
      a.gain, a.bass, a.mid, a.treble, a.presence, a.master
    );
  }

  setChannel(channel) {
    if (this.params) this.params.channel = channel;
    this._pushAmp();
    this._pushCab();
  }

  setAmpParams(amp) {
    if (this.params) this.params.amp = { ...this.params.amp, ...amp };
    this._pushAmp();
  }

  setGateParams(gate) {
    if (this.params) this.params.gate = { ...this.params.gate, ...gate };
    const g = this.params.gate;
    this.bridge.setGateParams(Boolean(g.enabled), g.threshold, g.release);
  }

  setTs808Params(ts) {
    if (this.params) this.params.ts808 = { ...this.params.ts808, ...ts };
    const p = this.params.ts808;
    this.bridge.setTs808Params(Boolean(p.enabled), p.drive, p.tone, p.level);
  }

  _pushCab() {
    if (!this.params) return;
    const c = this.params.cab;
    const fastVoicing = (c.irId === 'builtin:4x12-metal-v30' || this.params.channel === 'metal') ? 2 : 1;
    this.bridge.setCabParams(Boolean(c.enabled), c.loCut, c.hiCut, fastVoicing);
  }

  setCabParams(cab) {
    if (this.params) this.params.cab = { ...this.params.cab, ...cab };
    this._pushCab();
    if (cab.irId) {
      this.bridge.loadCabinetIr(cab.irId);
    }
  }

  async setCabinetIr(irId) {
    if (this.params) this.params.cab.irId = irId;
    this.bridge.loadCabinetIr(irId);
    this._pushCab();
  }

  evictIrCache() {}

  setReverbParams(rev) {
    if (this.params) this.params.reverb = { ...this.params.reverb, ...rev };
    const r = this.params.reverb;
    this.bridge.setReverbParams(Boolean(r.enabled), r.mix, r.decay, r.tone);
  }

  setDelayParams(del) {
    if (this.params) this.params.delay = { ...this.params.delay, ...del };
    const d = this.params.delay;
    this.bridge.setDelayParams(
      Boolean(d.enabled),
      d.timeMs,
      d.feedback,
      d.mix,
      DIV_MAP[d.division] ?? 0
    );
  }

  getEngineStats() {
    const s = this.lastNativeStats;
    const tag = s.outputExclusive ? 'AAudio EXCL' : 'AAudio LOW';
    return {
      running: this.isRunning,
      isNative: true,
      nativeTag: tag,
      sampleRate: s.sampleRate,
      baseLatencyMs: Math.round((s.framesPerBurst * 1000 / Math.max(1, s.sampleRate)) * 10) / 10,
      outputLatencyMs: Math.round((s.bufferSizeFrames * 1000 / Math.max(1, s.sampleRate)) * 10) / 10,
      latencyMs: s.estRoundTripMs,
      renderQuantumSize: s.framesPerBurst,
      bufferSizeFrames: s.bufferSizeFrames,
      xrunCount: s.xrunCount,
      outputExclusive: s.outputExclusive,
      inputExclusive: s.inputExclusive,
      ultraLowMode: this.ultraLowMode,
      inputMode: this.inputMode,
      deviceLabel: this.activeDeviceLabel,
      channelIndex: this.inputChannelIndex,
      safetyMuted: this.safetyMuted,
      userMuted: this.userMuted,
    };
  }

  _emitEngineStatus() {
    this.callbacks.onStatusChange?.(this.getEngineStats());
  }
}
