/**
 * EVO Blues & Metal Amp — Web Audio DSP Engine & EVO 4 Hardware I/O Manager
 *
 * Signal Chain (48 kHz, latencyHint: 'interactive'):
 *   [EVO 4 Front JFET Ch1 Mono / Test DI]
 *      ├──► AudioWorklet YIN Chromatic Tuner (Pre-FX dry DI)
 *      ▼
 *   [1. AudioWorklet Noise Gate]
 *      ▼
 *   [2. TS-808 Overdrive / Booster (4x WaveShaper + Mid Hump + Clean Blend)]
 *      ▼
 *   [3. AudioWorklet 2-Channel 4x Oversampling Amp Head (BLUES / METAL)]
 *      ▼
 *   [4. Cabinet IR Convolver + Lo-Cut HPF + Hi-Cut LPF]
 *      ▼
 *   [5. Spring Reverb (Stereo Tank IR + Tone + Decay)]
 *      ▼
 *   [6. Stereo Ping-Pong Solo Delay (Tap Tempo + Subdivisions)]
 *      ▼
 *   [7. Safety Mute + AudioWorklet Stereo Brickwall Limiter (-0.3 dBFS)]
 *      ▼
 *   [Stereo L+R Output (ctx.destination)]
 */

import { loadIrAudioBuffer } from './ir-store.js';
import { createBluesDiBuffer, createMetalDiBuffer } from './test-di-synth.js';

const DIODE_CURVE_SIZE = 4096;

function createTs808ClipCurve() {
  const curve = new Float32Array(DIODE_CURVE_SIZE);
  for (let i = 0; i < DIODE_CURVE_SIZE; i++) {
    const x = (i * 2) / (DIODE_CURVE_SIZE - 1) - 1;
    // Symmetrical silicon diode soft clipping (1N914 / 1N4148 style)
    const driven = x * 3.4;
    curve[i] = Math.tanh(driven) * 0.85;
  }
  return curve;
}

/**
 * Procedurally synthesize an authentic stereo guitar spring-reverb tank IR
 * (dispersive chirped early reflections + warm band-limited metallic flutter tail).
 */
function buildSpringReverbIR(ctx, decayPercent) {
  const sr = ctx.sampleRate;
  const decayNorm = Math.max(0.05, Math.min(1.0, decayPercent / 100));
  const durationSec = 0.65 + decayNorm * 2.15; // 0.65 s .. 2.8 s
  const length = Math.floor(sr * durationSec);
  const buffer = ctx.createBuffer(2, length, sr);

  // Deterministic PRNG for zero flicker across rebuilds
  let seed = 19630428;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 4294967296) * 2 - 1;
  };

  for (let ch = 0; ch < 2; ch++) {
    const out = buffer.getChannelData(ch);

    // Classic dispersive spring-tank chirped echoes ("drip" character)
    const springTaps = ch === 0
      ? [0.011, 0.023, 0.037, 0.052, 0.071, 0.094, 0.121]
      : [0.013, 0.027, 0.041, 0.058, 0.077, 0.102, 0.129];

    for (let tIdx = 0; tIdx < springTaps.length; tIdx++) {
      const start = Math.floor(springTaps[tIdx] * sr);
      const amp = 0.42 * Math.pow(0.76, tIdx);
      const chirpLen = Math.floor(0.008 * sr);
      for (let k = 0; k < chirpLen && start + k < length; k++) {
        const u = k / chirpLen;
        // Downward dispersive chirp typical of helical steel reverb springs
        const freq = 2600 - u * 1650;
        const win = Math.sin(Math.PI * u);
        out[start + k] += Math.sin(2 * Math.PI * freq * (k / sr)) * win * amp;
      }
    }

    // Diffused metallic spring tail with gentle flutter modulation
    const tau = (0.18 + decayNorm * 0.62) * sr;
    let lp = 0;
    let hpX = 0;
    let hpY = 0;
    const lpAlpha = 0.22; // ~3.8 kHz natural spring bandwidth
    const hpAlpha = 0.965; // ~260 Hz spring low cut
    const flutterFreq = ch === 0 ? 4.3 : 4.7;

    for (let i = Math.floor(0.008 * sr); i < length; i++) {
      const env = Math.exp(-i / tau);
      const flutter = 1.0 + 0.14 * Math.sin((2 * Math.PI * flutterFreq * i) / sr);
      const w = rand();
      lp += lpAlpha * (w - lp);
      const hp = hpAlpha * (hpY + lp - hpX);
      hpX = lp;
      hpY = hp;
      out[i] += hp * env * flutter * 0.32;
    }

    // Smooth tail fade-out
    const fade = Math.min(512, length);
    for (let i = 0; i < fade; i++) {
      out[length - fade + i] *= 1 - i / fade;
    }

    // Normalize channel RMS
    let sumSq = 0;
    for (let i = 0; i < length; i++) sumSq += out[i] * out[i];
    const rms = Math.sqrt(sumSq / length);
    const scale = rms > 1e-6 ? 0.042 / rms : 1.0;
    for (let i = 0; i < length; i++) {
      out[i] = Math.max(-0.9, Math.min(0.9, out[i] * scale));
    }
  }

  return buffer;
}

export class GuitarAmpEngine {
  constructor(callbacks = {}) {
    this.callbacks = callbacks;
    this.ctx = null;
    this.isRunning = false;
    this.isInitialized = false;

    // Input state
    this.inputMode = 'live'; // 'live' | 'di-blues' | 'di-metal'
    this.selectedDeviceId = '';
    this.activeDeviceId = '';
    this.activeDeviceLabel = '';
    this.inputChannelIndex = 0; // 0 = EVO 4 Front JFET Left (Ch 1), 1 = Ch 2
    this.liveStream = null;
    this.liveSource = null;
    this.liveSplitter = null;

    // Test DI state
    this.diBuffers = { blues: null, metal: null };
    this.diSource = null;

    // Safety & mute state
    this.userMuted = false;
    this.tunerMuted = false;
    this.safetyMuted = false;
    this.safetyReason = '';

    // Wake lock
    this.wakeLockEnabled = true;
    this.wakeLockSentinel = null;

    // Cached IR state
    this.currentIrId = null;
    this.irBufferCache = new Map();
    this.reverbRebuildTimer = null;
    this.lastReverbDecay = null;

    // Last applied parameter snapshot
    this.params = null;

    // Bind global listeners
    this._onDeviceChange = this._handleDeviceChange.bind(this);
    this._onVisibilityChange = this._handleVisibilityChange.bind(this);
  }

  async init(initialParams) {
    this.params = JSON.parse(JSON.stringify(initialParams));
    if (this.isInitialized && this.ctx) {
      if (this.ctx.state === 'suspended') {
        await this.ctx.resume();
      }
      return;
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    try {
      this.ctx = new AudioCtx({
        sampleRate: 48000,
        latencyHint: 'interactive',
      });
    } catch {
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });
    }

    // Load all 4 AudioWorklets using relative paths (GitHub Pages subpath safe!)
    await Promise.all([
      this.ctx.audioWorklet.addModule('./worklets/noise-gate-processor.js'),
      this.ctx.audioWorklet.addModule('./worklets/amp-processor.js'),
      this.ctx.audioWorklet.addModule('./worklets/yin-tuner-processor.js'),
      this.ctx.audioWorklet.addModule('./worklets/limiter-processor.js'),
    ]);

    this._buildGraph();
    this.isInitialized = true;

    // Apply initial parameters & load initial cabinet IR
    this.applyAllParams(this.params);
    await this.setCabinetIr(this.params.cab.irId);

    // Register USB disconnect & visibility listeners
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', this._onDeviceChange);
    }
    document.addEventListener('visibilitychange', this._onVisibilityChange);
  }

  _buildGraph() {
    const ctx = this.ctx;

    // --- Input Mono Bus ---
    this.inputBus = ctx.createGain();
    this.inputBus.gain.value = 1.0;

    // --- Chromatic YIN Tuner (Pre-FX dry tap) ---
    this.tunerNode = new AudioWorkletNode(ctx, 'yin-tuner-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    this.tunerNode.port.onmessage = (e) => {
      this.callbacks.onTunerData?.(e.data);
    };
    this.inputBus.connect(this.tunerNode);

    // --- 1. AudioWorklet Noise Gate ---
    this.gateNode = new AudioWorkletNode(ctx, 'noise-gate-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    this.gateNode.port.onmessage = (e) => {
      this.callbacks.onGateTelemetry?.(e.data);
    };
    this.inputBus.connect(this.gateNode);

    // --- 2. TS-808 Overdrive / Booster ---
    this.tsBypassGain = ctx.createGain();
    this.tsWetGain = ctx.createGain();
    this.tsOutSum = ctx.createGain();

    this.tsInHpf = ctx.createBiquadFilter();
    this.tsInHpf.type = 'highpass';
    this.tsInHpf.frequency.value = 720;
    this.tsInHpf.Q.value = 0.707;

    this.tsPreGain = ctx.createGain();
    this.tsClipper = ctx.createWaveShaper();
    this.tsClipper.curve = createTs808ClipCurve();
    this.tsClipper.oversample = '4x';

    // Authentic TS-808 clean-blend in non-inverting op-amp loop
    this.tsCleanBlend = ctx.createGain();
    this.tsCleanBlend.gain.value = 0.24;

    this.tsMidHump = ctx.createBiquadFilter();
    this.tsMidHump.type = 'peaking';
    this.tsMidHump.frequency.value = 780;
    this.tsMidHump.Q.value = 1.1;
    this.tsMidHump.gain.value = 4.6;

    this.tsToneLpf = ctx.createBiquadFilter();
    this.tsToneLpf.type = 'lowpass';
    this.tsToneLpf.frequency.value = 2800;
    this.tsToneLpf.Q.value = 0.7;

    this.tsLevelGain = ctx.createGain();

    // Bypass path
    this.gateNode.connect(this.tsBypassGain);
    this.tsBypassGain.connect(this.tsOutSum);

    // Wet TS-808 path
    this.gateNode.connect(this.tsInHpf);
    this.tsInHpf.connect(this.tsPreGain);
    this.tsPreGain.connect(this.tsClipper);
    this.tsClipper.connect(this.tsMidHump);
    this.tsInHpf.connect(this.tsCleanBlend);
    this.tsCleanBlend.connect(this.tsMidHump);
    this.tsMidHump.connect(this.tsToneLpf);
    this.tsToneLpf.connect(this.tsLevelGain);
    this.tsLevelGain.connect(this.tsWetGain);
    this.tsWetGain.connect(this.tsOutSum);

    // --- 3. AudioWorklet 2-Channel 4x Oversampling Amp Head ---
    this.ampNode = new AudioWorkletNode(ctx, 'amp-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    this.tsOutSum.connect(this.ampNode);

    // --- 4. Cabinet IR Convolver + Lo/Hi-Cut ---
    this.cabLoCut = ctx.createBiquadFilter();
    this.cabLoCut.type = 'highpass';
    this.cabLoCut.frequency.value = 85;
    this.cabLoCut.Q.value = 0.707;

    this.cabHiCut = ctx.createBiquadFilter();
    this.cabHiCut.type = 'lowpass';
    this.cabHiCut.frequency.value = 7400;
    this.cabHiCut.Q.value = 0.707;

    this.cabConvolver = ctx.createConvolver();
    this.cabConvolver.normalize = false; // We RMS-normalize IRs explicitly for consistent loudness

    this.cabWetGain = ctx.createGain();
    this.cabBypassGain = ctx.createGain();
    this.cabOutSum = ctx.createGain();

    this.ampNode.connect(this.cabLoCut);
    this.cabLoCut.connect(this.cabHiCut);

    // Wet cab path
    this.cabHiCut.connect(this.cabConvolver);
    this.cabConvolver.connect(this.cabWetGain);
    this.cabWetGain.connect(this.cabOutSum);

    // Cab bypass path (attenuated slightly so bypassing IR doesn't blast volume)
    this.cabHiCut.connect(this.cabBypassGain);
    this.cabBypassGain.connect(this.cabOutSum);

    // --- 5. Stereo Spring Reverb ---
    // Expand mono post-cab into balanced dual-mono L+R dry bus
    this.postCabStereo = ctx.createChannelMerger(2);
    this.cabOutSum.connect(this.postCabStereo, 0, 0);
    this.cabOutSum.connect(this.postCabStereo, 0, 1);

    this.reverbPreDelay = ctx.createDelay(0.1);
    this.reverbPreDelay.delayTime.value = 0.018;

    this.reverbConvolver = ctx.createConvolver();
    this.reverbConvolver.normalize = false;
    this.reverbConvolver.buffer = buildSpringReverbIR(ctx, 50);
    this.lastReverbDecay = 50;

    this.reverbTone = ctx.createBiquadFilter();
    this.reverbTone.type = 'lowpass';
    this.reverbTone.frequency.value = 3800;

    this.reverbWetGain = ctx.createGain();
    this.reverbDryGain = ctx.createGain();
    this.reverbDryGain.gain.value = 1.0;

    this.postReverbSum = ctx.createGain();
    this.postReverbSum.channelCount = 2;
    this.postReverbSum.channelCountMode = 'explicit';

    // Dry stereo path
    this.postCabStereo.connect(this.reverbDryGain);
    this.reverbDryGain.connect(this.postReverbSum);

    // Wet spring tank path
    this.cabOutSum.connect(this.reverbPreDelay);
    this.reverbPreDelay.connect(this.reverbConvolver);
    this.reverbConvolver.connect(this.reverbTone);
    this.reverbTone.connect(this.reverbWetGain);
    this.reverbWetGain.connect(this.postReverbSum);

    // --- 6. Stereo Ping-Pong Solo Delay ---
    this.delayDryGain = ctx.createGain();
    this.delayDryGain.gain.value = 1.0;
    this.delayWetGain = ctx.createGain();
    this.delaySendGain = ctx.createGain();

    // Mono send extracted cleanly for true ping-pong bounce L -> R -> L
    this.delayL = ctx.createDelay(2.0);
    this.delayR = ctx.createDelay(2.0);

    this.delayFbLpfL = ctx.createBiquadFilter();
    this.delayFbLpfL.type = 'lowpass';
    this.delayFbLpfL.frequency.value = 3200;

    this.delayFbHpfL = ctx.createBiquadFilter();
    this.delayFbHpfL.type = 'highpass';
    this.delayFbHpfL.frequency.value = 170;

    this.delayFbLpfR = ctx.createBiquadFilter();
    this.delayFbLpfR.type = 'lowpass';
    this.delayFbLpfR.frequency.value = 3000;

    this.delayFbGain = ctx.createGain();
    this.delayFbGain.gain.value = 0.3;

    this.delayPanMerger = ctx.createChannelMerger(2);
    this.delayCrossLtoR = ctx.createGain();
    this.delayCrossLtoR.gain.value = 0.22; // Slight natural width blend
    this.delayCrossRtoL = ctx.createGain();
    this.delayCrossRtoL.gain.value = 0.22;

    this.postDelaySum = ctx.createGain();
    this.postDelaySum.channelCount = 2;
    this.postDelaySum.channelCountMode = 'explicit';

    // Dry path
    this.postReverbSum.connect(this.delayDryGain);
    this.delayDryGain.connect(this.postDelaySum);

    // Stereo ping-pong wet network
    this.cabOutSum.connect(this.delaySendGain);
    this.delaySendGain.connect(this.delayL);

    // L -> filter -> R -> filter -> feedback -> L
    this.delayL.connect(this.delayFbLpfL);
    this.delayFbLpfL.connect(this.delayFbHpfL);
    this.delayFbHpfL.connect(this.delayR);

    this.delayR.connect(this.delayFbLpfR);
    this.delayFbLpfR.connect(this.delayFbGain);
    this.delayFbGain.connect(this.delayL);

    // Merge L & R taps to stereo output
    this.delayFbHpfL.connect(this.delayPanMerger, 0, 0);
    this.delayFbHpfL.connect(this.delayCrossLtoR);
    this.delayCrossLtoR.connect(this.delayPanMerger, 0, 1);

    this.delayFbLpfR.connect(this.delayPanMerger, 0, 1);
    this.delayFbLpfR.connect(this.delayCrossRtoL);
    this.delayCrossRtoL.connect(this.delayPanMerger, 0, 0);

    this.delayPanMerger.connect(this.delayWetGain);
    this.delayWetGain.connect(this.postDelaySum);

    // --- 7. Master Output + Safety Mute + Brickwall Limiter ---
    this.masterOutputGain = ctx.createGain();
    this.masterOutputGain.gain.value = 1.0;

    this.limiterNode = new AudioWorkletNode(ctx, 'limiter-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
    });
    this.limiterNode.port.onmessage = (e) => {
      this.callbacks.onOutputTelemetry?.(e.data);
    };

    this.postDelaySum.connect(this.masterOutputGain);
    this.masterOutputGain.connect(this.limiterNode);
    this.limiterNode.connect(ctx.destination);
  }

  async start(mode = this.inputMode, deviceId = this.selectedDeviceId) {
    await this.init(this.params);
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    this.inputMode = mode;
    this.selectedDeviceId = deviceId || '';
    this.safetyMuted = false;
    this.safetyReason = '';
    this._updateOutputMuteGain();

    await this._connectActiveInput();
    this.isRunning = true;

    if (this.wakeLockEnabled) {
      await this._acquireWakeLock();
    }

    this._emitEngineStatus();
  }

  async stop() {
    this._disconnectLiveInput();
    this._stopDiSource();
    this.isRunning = false;
    if (this.ctx && this.ctx.state === 'running') {
      await this.ctx.suspend();
    }
    await this._releaseWakeLock();
    this._emitEngineStatus();
  }

  async setInputMode(mode, deviceId = this.selectedDeviceId) {
    this.inputMode = mode;
    if (deviceId !== undefined) {
      this.selectedDeviceId = deviceId;
    }
    if (!this.isRunning) {
      await this.start(mode, this.selectedDeviceId);
      return;
    }

    // Clear safety mute when deliberately switching source (e.g. to Test DI or reconnecting EVO 4)
    this.safetyMuted = false;
    this.safetyReason = '';
    this._updateOutputMuteGain();

    await this._connectActiveInput();
    this._emitEngineStatus();
  }

  setInputChannel(channelIndex) {
    this.inputChannelIndex = channelIndex === 1 ? 1 : 0;
    if (this.liveSplitter && this.inputBus) {
      try {
        this.liveSplitter.disconnect();
      } catch {
        // Ignore if not connected
      }
      this.liveSplitter.connect(this.inputBus, this.inputChannelIndex, 0);
    }
    this._emitEngineStatus();
  }

  async _connectActiveInput() {
    this._disconnectLiveInput();
    this._stopDiSource();

    if (this.inputMode === 'live') {
      await this._startLiveInput();
    } else if (this.inputMode === 'di-blues') {
      this._startDiPlayback('blues');
    } else if (this.inputMode === 'di-metal') {
      this._startDiPlayback('metal');
    }
  }

  async _startLiveInput() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('이 브라우저는 마이크/오디오 인터페이스 입력을 지원하지 않습니다.');
    }

    const audioConstraints = {
      channelCount: { ideal: 2 },
      sampleRate: { ideal: 48000 },
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      googEchoCancellation: false,
      googAutoGainControl: false,
      googNoiseSuppression: false,
      googHighpassFilter: false,
    };

    if (this.selectedDeviceId) {
      audioConstraints.deviceId = { exact: this.selectedDeviceId };
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
    } catch (err) {
      // If exact deviceId failed (e.g. replugged with new ID), retry with default device
      if (this.selectedDeviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
        delete audioConstraints.deviceId;
        this.selectedDeviceId = '';
        stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
      } else {
        throw err;
      }
    }

    this.liveStream = stream;
    const track = stream.getAudioTracks()[0];
    const settings = track.getSettings ? track.getSettings() : {};
    this.activeDeviceId = settings.deviceId || this.selectedDeviceId || '';
    this.activeDeviceLabel = track.label || 'Audio Input';

    // Listen for physical USB cable disconnect / track termination
    track.addEventListener('ended', () => {
      if (this.isRunning && this.inputMode === 'live') {
        this._triggerSafetyMute('오디오 입력 트랙이 종료되었습니다 (USB 연결 해제 감지).');
      }
    });

    track.addEventListener('mute', () => {
      if (this.isRunning && this.inputMode === 'live') {
        // Check shortly whether USB device vanished
        setTimeout(() => this._verifyLiveDevicePresent(), 220);
      }
    });

    this.liveSource = this.ctx.createMediaStreamSource(stream);
    // Extract Ch 1 (Left / index 0 = EVO 4 Front JFET Instrument Input) as true mono
    const numChannels = Math.max(2, this.liveSource.channelCount || 2);
    this.liveSplitter = this.ctx.createChannelSplitter(numChannels);
    this.liveSource.connect(this.liveSplitter);

    const safeChannel = Math.min(this.inputChannelIndex, numChannels - 1);
    this.liveSplitter.connect(this.inputBus, safeChannel, 0);

    // Refresh device list now that permission is granted so real labels (Audient EVO 4) appear
    await this.refreshAudioDevices();
  }

  _disconnectLiveInput() {
    if (this.liveSplitter) {
      try { this.liveSplitter.disconnect(); } catch {}
      this.liveSplitter = null;
    }
    if (this.liveSource) {
      try { this.liveSource.disconnect(); } catch {}
      this.liveSource = null;
    }
    if (this.liveStream) {
      for (const track of this.liveStream.getTracks()) {
        try { track.stop(); } catch {}
      }
      this.liveStream = null;
    }
    this.activeDeviceId = '';
    this.activeDeviceLabel = '';
  }

  _startDiPlayback(kind) {
    if (!this.diBuffers[kind]) {
      this.diBuffers[kind] = kind === 'blues'
        ? createBluesDiBuffer(this.ctx)
        : createMetalDiBuffer(this.ctx);
    }

    const src = this.ctx.createBufferSource();
    src.buffer = this.diBuffers[kind];
    src.loop = true;
    src.connect(this.inputBus);
    src.start(0);
    this.diSource = src;
  }

  _stopDiSource() {
    if (this.diSource) {
      try {
        this.diSource.stop();
        this.diSource.disconnect();
      } catch {}
      this.diSource = null;
    }
  }

  async refreshAudioDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return [];
    }
    const all = await navigator.mediaDevices.enumerateDevices();
    const inputs = all.filter((d) => d.kind === 'audioinput');
    this.callbacks.onDevicesChanged?.(inputs, this.activeDeviceId);
    return inputs;
  }

  async _handleDeviceChange() {
    const inputs = await this.refreshAudioDevices();
    if (!this.isRunning || this.inputMode !== 'live') return;

    await this._verifyLiveDevicePresent(inputs);
  }

  async _verifyLiveDevicePresent(cachedInputs = null) {
    if (!this.isRunning || this.inputMode !== 'live' || !this.liveStream) return;
    const inputs = cachedInputs || (await this.refreshAudioDevices());
    const track = this.liveStream.getAudioTracks()[0];

    const trackEnded = !track || track.readyState === 'ended';
    const deviceMissing = this.activeDeviceId
      ? !inputs.some((d) => d.deviceId === this.activeDeviceId)
      : false;

    if (trackEnded || deviceMissing) {
      const label = this.activeDeviceLabel || 'USB 오디오 인터페이스';
      this._triggerSafetyMute(`${label} 연결이 해제되어 하울링 방지를 위해 자동 음소거되었습니다.`);
    }
  }

  _triggerSafetyMute(reason) {
    if (this.safetyMuted) return;
    this.safetyMuted = true;
    this.safetyReason = reason;

    // Instant click-free ramp to zero before anything can feedback through tablet mic
    if (this.ctx && this.masterOutputGain) {
      const now = this.ctx.currentTime;
      this.masterOutputGain.gain.cancelScheduledValues(now);
      this.masterOutputGain.gain.setTargetAtTime(0.0, now, 0.004);
    }

    // Immediately drop live input stream so OS cannot auto-switch to built-in tablet mic
    this._disconnectLiveInput();

    this.callbacks.onSafetyMute?.({
      muted: true,
      reason,
    });
    this._emitEngineStatus();
  }

  async clearSafetyMuteAndReconnect() {
    this.safetyMuted = false;
    this.safetyReason = '';
    this._updateOutputMuteGain();
    this.callbacks.onSafetyMute?.({ muted: false, reason: '' });

    if (this.isRunning && this.inputMode === 'live') {
      await this._startLiveInput();
    }
    this._emitEngineStatus();
  }

  setUserMute(muted) {
    this.userMuted = Boolean(muted);
    this._updateOutputMuteGain();
    this._emitEngineStatus();
  }

  setTunerMute(muted) {
    this.tunerMuted = Boolean(muted);
    this._updateOutputMuteGain();
  }

  setTunerHighRate(highRate) {
    if (this.tunerNode) {
      this.tunerNode.port.postMessage({ highRate: Boolean(highRate) });
    }
  }

  _updateOutputMuteGain() {
    if (!this.ctx || !this.masterOutputGain) return;
    const shouldMute = this.userMuted || this.tunerMuted || this.safetyMuted;
    const now = this.ctx.currentTime;
    this.masterOutputGain.gain.cancelScheduledValues(now);
    this.masterOutputGain.gain.setTargetAtTime(shouldMute ? 0.0 : 1.0, now, 0.008);
  }

  // --- Screen Wake Lock ---
  async setWakeLockEnabled(enabled) {
    this.wakeLockEnabled = Boolean(enabled);
    if (this.wakeLockEnabled && this.isRunning) {
      await this._acquireWakeLock();
    } else {
      await this._releaseWakeLock();
    }
  }

  async _acquireWakeLock() {
    if (!('wakeLock' in navigator)) {
      this.callbacks.onWakeLockChange?.(false, false);
      return;
    }
    try {
      if (this.wakeLockSentinel) {
        this.callbacks.onWakeLockChange?.(true, true);
        return;
      }
      this.wakeLockSentinel = await navigator.wakeLock.request('screen');
      this.wakeLockSentinel.addEventListener('release', () => {
        this.wakeLockSentinel = null;
        this.callbacks.onWakeLockChange?.(false, true);
      });
      this.callbacks.onWakeLockChange?.(true, true);
    } catch {
      this.callbacks.onWakeLockChange?.(false, true);
    }
  }

  async _releaseWakeLock() {
    if (this.wakeLockSentinel) {
      try {
        await this.wakeLockSentinel.release();
      } catch {}
      this.wakeLockSentinel = null;
    }
    this.callbacks.onWakeLockChange?.(false, 'wakeLock' in navigator);
  }

  async _handleVisibilityChange() {
    if (document.visibilityState === 'visible' && this.isRunning && this.wakeLockEnabled) {
      await this._acquireWakeLock();
    }
  }

  // --- Parameter Setters (All click-free smoothed!) ---
  applyAllParams(params) {
    this.params = JSON.parse(JSON.stringify(params));
    if (!this.isInitialized) return;

    this.setChannel(params.channel);
    this.setAmpParams(params.amp);
    this.setGateParams(params.gate);
    this.setTs808Params(params.ts808);
    this.setCabParams(params.cab);
    this.setReverbParams(params.reverb);
    this.setDelayParams(params.delay);
  }

  setChannel(channel) {
    if (this.params) this.params.channel = channel;
    if (!this.ampNode) return;
    const val = channel === 'metal' ? 1 : 0;
    this.ampNode.parameters.get('channel').setValueAtTime(val, this.ctx.currentTime);
  }

  setAmpParams(amp) {
    if (this.params) this.params.amp = { ...this.params.amp, ...amp };
    if (!this.ampNode) return;
    const now = this.ctx.currentTime;
    for (const key of ['gain', 'bass', 'mid', 'treble', 'presence', 'master']) {
      if (amp[key] !== undefined) {
        this.ampNode.parameters.get(key).setValueAtTime(amp[key], now);
      }
    }
  }

  setGateParams(gate) {
    if (this.params) this.params.gate = { ...this.params.gate, ...gate };
    if (!this.gateNode) return;
    const now = this.ctx.currentTime;
    const g = this.params.gate;
    this.gateNode.parameters.get('enabled').setValueAtTime(g.enabled ? 1 : 0, now);
    this.gateNode.parameters.get('threshold').setValueAtTime(g.threshold, now);
    this.gateNode.parameters.get('release').setValueAtTime(g.release, now);
  }

  setTs808Params(ts) {
    if (this.params) this.params.ts808 = { ...this.params.ts808, ...ts };
    if (!this.tsPreGain) return;
    const now = this.ctx.currentTime;
    const p = this.params.ts808;

    // Bypass crossfade
    this.tsWetGain.gain.setTargetAtTime(p.enabled ? 1.0 : 0.0, now, 0.008);
    this.tsBypassGain.gain.setTargetAtTime(p.enabled ? 0.0 : 1.0, now, 0.008);

    // Drive (0..10) -> op-amp clip gain (1.1 .. 24.0)
    const dNorm = p.drive / 10;
    const preGain = 1.15 + Math.pow(dNorm, 1.5) * 23.0;
    this.tsPreGain.gain.setTargetAtTime(preGain, now, 0.01);

    // Tone (0..10) -> passive lowpass (900 Hz .. 5400 Hz)
    const tNorm = p.tone / 10;
    const toneFreq = 900 * Math.pow(6.0, tNorm);
    this.tsToneLpf.frequency.setTargetAtTime(toneFreq, now, 0.012);

    // Level (0..10) -> output boost (0.25 .. 3.4, ~+10.6 dB at max to slam metal amp)
    const lNorm = p.level / 10;
    const lvl = 0.28 + Math.pow(lNorm, 1.35) * 3.1;
    this.tsLevelGain.gain.setTargetAtTime(lvl, now, 0.01);
  }

  setCabParams(cab) {
    if (this.params) this.params.cab = { ...this.params.cab, ...cab };
    if (!this.cabLoCut) return;
    const now = this.ctx.currentTime;
    const c = this.params.cab;

    this.cabLoCut.frequency.setTargetAtTime(c.loCut, now, 0.012);
    this.cabHiCut.frequency.setTargetAtTime(c.hiCut, now, 0.012);
    this.cabWetGain.gain.setTargetAtTime(c.enabled ? 1.0 : 0.0, now, 0.01);
    this.cabBypassGain.gain.setTargetAtTime(c.enabled ? 0.0 : 0.42, now, 0.01);

    if (c.irId && c.irId !== this.currentIrId) {
      this.setCabinetIr(c.irId).catch(() => {});
    }
  }

  async setCabinetIr(irId, predecodedBuffer = null) {
    if (!this.ctx || !this.cabConvolver) return;
    this.currentIrId = irId;
    if (this.params) this.params.cab.irId = irId;

    let buf = predecodedBuffer || this.irBufferCache.get(irId);
    if (!buf) {
      buf = await loadIrAudioBuffer(irId, this.ctx);
      this.irBufferCache.set(irId, buf);
    } else if (predecodedBuffer) {
      this.irBufferCache.set(irId, predecodedBuffer);
    }

    // Brief micro-ramp prevents any click when swapping IRs live
    const now = this.ctx.currentTime;
    const isEnabled = this.params?.cab?.enabled ?? true;
    if (isEnabled) {
      this.cabWetGain.gain.setTargetAtTime(0.0, now, 0.004);
      setTimeout(() => {
        if (!this.cabConvolver || !this.ctx) return;
        this.cabConvolver.buffer = buf;
        this.cabWetGain.gain.setTargetAtTime(1.0, this.ctx.currentTime, 0.008);
      }, 16);
    } else {
      this.cabConvolver.buffer = buf;
    }
  }

  evictIrCache(irId) {
    this.irBufferCache.delete(irId);
  }

  setReverbParams(rev) {
    if (this.params) this.params.reverb = { ...this.params.reverb, ...rev };
    if (!this.reverbWetGain) return;
    const now = this.ctx.currentTime;
    const r = this.params.reverb;

    const mixNorm = r.enabled ? (r.mix / 100) * 0.85 : 0.0;
    const dryNorm = r.enabled ? Math.max(0.75, 1.0 - (r.mix / 100) * 0.25) : 1.0;
    this.reverbWetGain.gain.setTargetAtTime(mixNorm, now, 0.015);
    this.reverbDryGain.gain.setTargetAtTime(dryNorm, now, 0.015);

    const toneFreq = 1500 + (r.tone / 100) * 5200;
    this.reverbTone.frequency.setTargetAtTime(toneFreq, now, 0.015);

    // Debounce procedural spring-tank IR rebuild when dragging Decay knob
    if (this.lastReverbDecay === null || Math.abs(r.decay - this.lastReverbDecay) >= 3) {
      clearTimeout(this.reverbRebuildTimer);
      this.reverbRebuildTimer = setTimeout(() => {
        if (!this.ctx || !this.reverbConvolver) return;
        this.lastReverbDecay = this.params.reverb.decay;
        this.reverbConvolver.buffer = buildSpringReverbIR(this.ctx, this.lastReverbDecay);
      }, 90);
    }
  }

  setDelayParams(del) {
    if (this.params) this.params.delay = { ...this.params.delay, ...del };
    if (!this.delayL) return;
    const now = this.ctx.currentTime;
    const d = this.params.delay;

    const mult = d.division === '1/8' ? 0.5 : d.division === 'd1/8' ? 0.75 : 1.0;
    const delaySec = Math.max(0.035, Math.min(1.4, (d.timeMs * mult) / 1000));

    this.delayL.delayTime.setTargetAtTime(delaySec, now, 0.025);
    this.delayR.delayTime.setTargetAtTime(delaySec, now, 0.025);

    // Feedback capped safely at 0.82 to prevent runaway oscillation
    const fb = Math.max(0, Math.min(0.82, (d.feedback / 100) * 0.88));
    this.delayFbGain.gain.setTargetAtTime(d.enabled ? fb : 0.0, now, 0.015);

    const wet = d.enabled ? (d.mix / 100) * 0.88 : 0.0;
    this.delaySendGain.gain.setTargetAtTime(d.enabled ? 1.0 : 0.0, now, 0.012);
    this.delayWetGain.gain.setTargetAtTime(wet, now, 0.015);
  }

  getEngineStats() {
    if (!this.ctx) {
      return {
        running: false,
        sampleRate: 48000,
        latencyMs: null,
        inputMode: this.inputMode,
        deviceLabel: '',
        channelIndex: this.inputChannelIndex,
        safetyMuted: this.safetyMuted,
        userMuted: this.userMuted,
      };
    }
    const base = this.ctx.baseLatency || 0;
    const out = this.ctx.outputLatency || 0;
    const totalMs = (base + out) > 0 ? Math.round((base + out) * 1000 * 10) / 10 : null;
    return {
      running: this.isRunning,
      sampleRate: this.ctx.sampleRate,
      latencyMs: totalMs,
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
