/**
 * EVO AMP — UI Controller & App Entry Point
 */

import { GuitarAmpEngine } from './audio-engine.js';
import {
  BUILTIN_IRS,
  deleteCustomIr,
  listCustomIrs,
  saveCustomIrFile,
} from './ir-store.js';
import { TouchKnob } from './knob.js';
import { isNativeApkRuntime, NativeAmpBridgeEngine } from './native-engine.js';
import {
  cloneParams,
  loadLiveState,
  loadUserPresets,
  resetAllPresets,
  saveLiveState,
  saveUserPresets,
} from './presets.js';
import { analyzePitch, TUNINGS } from './tuner.js';

const IS_NATIVE_APK = isNativeApkRuntime();

// --- App State ---
let userPresets = loadUserPresets();
const savedSession = loadLiveState();
let activeSlot = savedSession.activeSlot;
let params = savedSession.params;
let tuningId = savedSession.tuningId || 'standard';
let ultraLow = Boolean(savedSession.ultraLow);
let customIrs = [];

let saveDebounceTimer = null;
let toastTimer = null;
let lastTunerResult = null;
let lastTunerTime = 0;
let tunerModalOpen = false;
let tapTimes = [];

// --- DOM References ---
const $ = (id) => document.getElementById(id);

const els = {
  html: document.documentElement,
  btnPower: $('btn-power'),
  powerLabel: $('power-label'),
  engineMeta: $('engine-meta'),
  srcButtons: document.querySelectorAll('[data-source]'),
  deviceSelect: $('device-select'),
  btnChannelSelect: $('btn-channel-select'),
  meterInFill: $('meter-in-fill'),
  meterInDb: $('meter-in-db'),
  meterOutL: $('meter-out-l'),
  meterOutR: $('meter-out-r'),
  meterOutDb: $('meter-out-db'),
  limIndicator: $('lim-indicator'),
  btnTuner: $('btn-tuner'),
  miniTunerNote: $('mini-tuner-note'),
  btnWakelock: $('btn-wakelock'),
  btnGuide: $('btn-guide'),
  btnMute: $('btn-mute'),
  safetyBanner: $('safety-banner'),
  safetyBannerText: $('safety-banner-text'),
  btnSafetyClear: $('btn-safety-clear'),
  presetBtns: document.querySelectorAll('.preset-btn'),
  btnSavePreset: $('btn-save-preset'),
  btnResetPresets: $('btn-reset-presets'),
  btnUltraLow: $('btn-ultra-low'),
  btnChBlues: $('btn-ch-blues'),
  btnChMetal: $('btn-ch-metal'),
  btnCabToggle: $('btn-cab-toggle'),
  cabDot: $('cab-dot'),
  irSelect: $('ir-select'),
  btnIrUpload: $('btn-ir-upload'),
  btnIrDelete: $('btn-ir-delete'),
  irFileInput: $('ir-file-input'),
  modGate: $('mod-gate'),
  btnGateToggle: $('btn-gate-toggle'),
  gateStatusPill: $('gate-status-pill'),
  modTs: $('mod-ts808'),
  btnTsToggle: $('btn-ts-toggle'),
  modRev: $('mod-reverb'),
  btnRevToggle: $('btn-rev-toggle'),
  modDel: $('mod-delay'),
  btnDelToggle: $('btn-del-toggle'),
  btnTapTempo: $('btn-tap-tempo'),
  tapBpmLabel: $('tap-bpm-label'),
  btnDelayDiv: $('btn-delay-div'),
  modalTuner: $('modal-tuner'),
  btnCloseTuner: $('btn-close-tuner'),
  tuningModeBtns: document.querySelectorAll('[data-tuning]'),
  btnTunerMute: $('btn-tuner-mute'),
  tunerNoteDisplay: $('tuner-note-display'),
  tunerHzDisplay: $('tuner-hz-display'),
  tunerCentsDisplay: $('tuner-cents-display'),
  tunerNeedle: $('tuner-needle'),
  tunerStrings: $('tuner-strings'),
  modalGuide: $('modal-guide'),
  btnCloseGuide: $('btn-close-guide'),
  guideLatencyDiag: $('guide-latency-diag'),
  toast: $('toast'),
};

function showToast(message) {
  els.toast.textContent = message;
  els.toast.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('is-visible');
  }, 2600);
}

function dbToPercent(db) {
  if (!Number.isFinite(db) || db <= -60) return 0;
  return Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
}

function formatDbShort(db) {
  if (!Number.isFinite(db) || db <= -58) return '-∞';
  return `${Math.round(db)}`;
}

function persistStateSoon() {
  clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => {
    saveLiveState({ activeSlot, params, tuningId, ultraLow });
  }, 180);
}

// --- Audio Engine Instance (Native C++ AAudio in APK, Web Audio in Browser) ---
const EngineClass = IS_NATIVE_APK ? NativeAmpBridgeEngine : GuitarAmpEngine;
const engine = new EngineClass({
  onStatusChange(stats) {
    els.btnPower.classList.toggle('is-on', stats.running);
    els.btnPower.setAttribute('aria-pressed', String(stats.running));
    els.powerLabel.textContent = stats.running ? 'POWER ON' : 'STANDBY';

    const srK = (stats.sampleRate / 1000).toFixed(stats.sampleRate % 1000 === 0 ? 0 : 1);
    const latStr = stats.latencyMs !== null ? `${stats.latencyMs}ms` : 'LOW LAT';
    const nativePrefix = stats.isNative ? `${stats.nativeTag} · ` : '';
    const modeStr = stats.running
      ? stats.inputMode === 'live'
        ? (stats.deviceLabel ? stats.deviceLabel.slice(0, 18) : 'EVO 4 LIVE')
        : stats.inputMode === 'di-blues'
          ? 'TEST DI BLUES'
          : 'TEST DI METAL D'
      : (stats.isNative ? 'AAudio READY' : 'READY');
    els.engineMeta.textContent = `${srK}kHz · ${nativePrefix}${latStr} · ${modeStr}`;

    if (els.guideLatencyDiag) {
      if (stats.running && stats.isNative) {
        const shareStr = stats.outputExclusive ? 'EXCLUSIVE' : 'SHARED';
        els.guideLatencyDiag.textContent =
          `실시간 진단: Native C++ AAudio (${shareStr}) · ${stats.sampleRate} Hz · Burst ${stats.renderQuantumSize}f / Buf ${stats.bufferSizeFrames}f · Est ~${latStr} · XRuns ${stats.xrunCount}`;
      } else if (stats.running) {
        const bMs = stats.baseLatencyMs ?? 0;
        const oMs = stats.outputLatencyMs ?? 0;
        els.guideLatencyDiag.textContent =
          `실시간 진단: ${stats.sampleRate} Hz · Quantum ${stats.renderQuantumSize}f · Base ${bMs}ms / Out ${oMs}ms · ${stats.ultraLowMode ? 'ULTRA LOW (2x · 0ms CAB)' : '4x HQ · IR'}`;
      } else {
        els.guideLatencyDiag.textContent = stats.isNative
          ? '현재 엔진: Native C++ AAudio 대기 중 (POWER ON 후 실시간 버스트/레이턴시 표시)'
          : '현재 오디오 엔진: 대기 중 (POWER ON 후 실시간 버퍼/레이턴시 표시)';
      }
    }

    els.btnChannelSelect.textContent = stats.channelIndex === 0 ? 'CH 1 JFET' : 'CH 2 IN';

    const isMuted = stats.userMuted || stats.safetyMuted;
    els.btnMute.classList.toggle('is-muted', isMuted);
    els.btnMute.setAttribute('aria-pressed', String(isMuted));
    els.btnMute.textContent = stats.safetyMuted ? 'SAFE MUTE' : stats.userMuted ? 'MUTED' : 'MUTE';

    els.srcButtons.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.source === stats.inputMode);
    });

    if (!stats.running) {
      els.meterInFill.style.width = '0%';
      els.meterOutL.style.width = '0%';
      els.meterOutR.style.width = '0%';
      els.meterInDb.textContent = '-∞';
      els.meterOutDb.textContent = '-∞';
      els.limIndicator.classList.remove('is-limiting');
    }
  },

  onDevicesChanged(inputs, activeDeviceId) {
    const prevVal = els.deviceSelect.value;
    els.deviceSelect.innerHTML = '';

    if (!inputs.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'EVO 4 / 기본 입력';
      els.deviceSelect.appendChild(opt);
      return;
    }

    const evoDevice = inputs.find((d) => /evo\s*4|audient/i.test(d.label));

    inputs.forEach((d, idx) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `오디오 입력 ${idx + 1}`;
      els.deviceSelect.appendChild(opt);
    });

    if (activeDeviceId && inputs.some((d) => d.deviceId === activeDeviceId)) {
      els.deviceSelect.value = activeDeviceId;
      engine.selectedDeviceId = activeDeviceId;
    } else if (evoDevice && !prevVal) {
      els.deviceSelect.value = evoDevice.deviceId;
      engine.selectedDeviceId = evoDevice.deviceId;
    } else if (prevVal && inputs.some((d) => d.deviceId === prevVal)) {
      els.deviceSelect.value = prevVal;
    }
  },

  onGateTelemetry(data) {
    els.meterInFill.style.width = `${dbToPercent(data.inputDb).toFixed(1)}%`;
    els.meterInDb.textContent = formatDbShort(data.inputDb);

    if (!data.enabled) {
      els.gateStatusPill.textContent = 'BYP';
      els.gateStatusPill.classList.remove('is-open', 'is-closed');
    } else if (data.open) {
      els.gateStatusPill.textContent = 'OPEN';
      els.gateStatusPill.classList.add('is-open');
      els.gateStatusPill.classList.remove('is-closed');
    } else {
      els.gateStatusPill.textContent = 'GATE';
      els.gateStatusPill.classList.add('is-closed');
      els.gateStatusPill.classList.remove('is-open');
    }
  },

  onOutputTelemetry(data) {
    els.meterOutL.style.width = `${dbToPercent(data.dbL).toFixed(1)}%`;
    els.meterOutR.style.width = `${dbToPercent(data.dbR).toFixed(1)}%`;
    els.meterOutDb.textContent = formatDbShort(Math.max(data.dbL, data.dbR));
    els.limIndicator.classList.toggle('is-limiting', Boolean(data.limiting));
  },

  onSafetyMute({ muted, reason }) {
    els.safetyBanner.hidden = !muted;
    if (muted && reason) {
      els.safetyBannerText.textContent = reason;
      showToast('USB 분리 감지 — 하울링 방지 자동 음소거됨');
    }
  },

  onWakeLockChange(active, supported) {
    els.btnWakelock.classList.toggle('is-active', active || engine.wakeLockEnabled);
    els.btnWakelock.textContent = !supported ? 'NO WAKE' : active ? 'WAKE ON' : 'WAKE';
  },

  onTunerData(data) {
    handleTunerFrame(data);
  },
});

// --- Build Vertical-Drag Knobs ---
const knobs = {};

function createAllKnobs() {
  const fmt10 = (v) => v.toFixed(1);
  const fmtPct = (v) => `${Math.round(v)}%`;
  const fmtHz = (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${Math.round(v)}Hz`);

  // Amp Head (6 large knobs)
  const ampDefs = [
    { key: 'gain', mount: 'mount-amp-gain', label: 'GAIN', def: 5.0 },
    { key: 'bass', mount: 'mount-amp-bass', label: 'BASS', def: 5.0 },
    { key: 'mid', mount: 'mount-amp-mid', label: 'MID', def: 5.0 },
    { key: 'treble', mount: 'mount-amp-treble', label: 'TREBLE', def: 5.0 },
    { key: 'presence', mount: 'mount-amp-presence', label: 'PRESENCE', def: 5.0 },
    { key: 'master', mount: 'mount-amp-master', label: 'MASTER', def: 6.5 },
  ];

  ampDefs.forEach((d) => {
    knobs[`amp.${d.key}`] = new TouchKnob($(d.mount), {
      id: `amp-${d.key}`,
      label: d.label,
      min: 0,
      max: 10,
      step: 0.1,
      defaultValue: d.def,
      value: params.amp[d.key],
      size: 'lg',
      format: fmt10,
      onChange: (val) => {
        params.amp[d.key] = val;
        engine.setAmpParams({ [d.key]: val });
        persistStateSoon();
      },
    });
  });

  // Cabinet Lo-Cut & Hi-Cut
  knobs['cab.loCut'] = new TouchKnob($('mount-cab-locut'), {
    id: 'cab-locut',
    label: 'LO-CUT',
    min: 40,
    max: 220,
    step: 5,
    scale: 'log',
    defaultValue: 85,
    value: params.cab.loCut,
    size: 'md',
    format: fmtHz,
    onChange: (val) => {
      params.cab.loCut = val;
      engine.setCabParams({ loCut: val });
      persistStateSoon();
    },
  });

  knobs['cab.hiCut'] = new TouchKnob($('mount-cab-hicut'), {
    id: 'cab-hicut',
    label: 'HI-CUT',
    min: 3500,
    max: 14000,
    step: 100,
    scale: 'log',
    defaultValue: 7400,
    value: params.cab.hiCut,
    size: 'md',
    format: fmtHz,
    onChange: (val) => {
      params.cab.hiCut = val;
      engine.setCabParams({ hiCut: val });
      persistStateSoon();
    },
  });

  // Noise Gate
  knobs['gate.threshold'] = new TouchKnob($('mount-gate-thresh'), {
    id: 'gate-thresh',
    label: 'THRESH',
    min: -80,
    max: -15,
    step: 1,
    defaultValue: -50,
    value: params.gate.threshold,
    size: 'md',
    format: (v) => `${Math.round(v)}dB`,
    onChange: (val) => {
      params.gate.threshold = val;
      engine.setGateParams({ threshold: val });
      persistStateSoon();
    },
  });

  knobs['gate.release'] = new TouchKnob($('mount-gate-release'), {
    id: 'gate-release',
    label: 'RELEASE',
    min: 15,
    max: 400,
    step: 5,
    scale: 'log',
    defaultValue: 60,
    value: params.gate.release,
    size: 'md',
    format: (v) => `${Math.round(v)}ms`,
    onChange: (val) => {
      params.gate.release = val;
      engine.setGateParams({ release: val });
      persistStateSoon();
    },
  });

  // TS-808 Overdrive / Booster
  knobs['ts808.drive'] = new TouchKnob($('mount-ts-drive'), {
    id: 'ts-drive',
    label: 'DRIVE',
    min: 0,
    max: 10,
    step: 0.1,
    defaultValue: 2.5,
    value: params.ts808.drive,
    size: 'sm',
    format: fmt10,
    onChange: (val) => {
      params.ts808.drive = val;
      engine.setTs808Params({ drive: val });
      persistStateSoon();
    },
  });

  knobs['ts808.tone'] = new TouchKnob($('mount-ts-tone'), {
    id: 'ts-tone',
    label: 'TONE',
    min: 0,
    max: 10,
    step: 0.1,
    defaultValue: 5.8,
    value: params.ts808.tone,
    size: 'sm',
    format: fmt10,
    onChange: (val) => {
      params.ts808.tone = val;
      engine.setTs808Params({ tone: val });
      persistStateSoon();
    },
  });

  knobs['ts808.level'] = new TouchKnob($('mount-ts-level'), {
    id: 'ts-level',
    label: 'LEVEL',
    min: 0,
    max: 10,
    step: 0.1,
    defaultValue: 7.0,
    value: params.ts808.level,
    size: 'sm',
    format: fmt10,
    onChange: (val) => {
      params.ts808.level = val;
      engine.setTs808Params({ level: val });
      persistStateSoon();
    },
  });

  // Spring Reverb
  knobs['reverb.mix'] = new TouchKnob($('mount-rev-mix'), {
    id: 'rev-mix',
    label: 'MIX',
    min: 0,
    max: 80,
    step: 1,
    defaultValue: 28,
    value: params.reverb.mix,
    size: 'sm',
    format: fmtPct,
    onChange: (val) => {
      params.reverb.mix = val;
      engine.setReverbParams({ mix: val });
      persistStateSoon();
    },
  });

  knobs['reverb.decay'] = new TouchKnob($('mount-rev-decay'), {
    id: 'rev-decay',
    label: 'DECAY',
    min: 10,
    max: 100,
    step: 1,
    defaultValue: 50,
    value: params.reverb.decay,
    size: 'sm',
    format: fmtPct,
    onChange: (val) => {
      params.reverb.decay = val;
      engine.setReverbParams({ decay: val });
      persistStateSoon();
    },
  });

  knobs['reverb.tone'] = new TouchKnob($('mount-rev-tone'), {
    id: 'rev-tone',
    label: 'TONE',
    min: 0,
    max: 100,
    step: 1,
    defaultValue: 55,
    value: params.reverb.tone,
    size: 'sm',
    format: fmtPct,
    onChange: (val) => {
      params.reverb.tone = val;
      engine.setReverbParams({ tone: val });
      persistStateSoon();
    },
  });

  // Stereo Solo Delay
  knobs['delay.timeMs'] = new TouchKnob($('mount-del-time'), {
    id: 'del-time',
    label: 'TIME',
    min: 40,
    max: 1000,
    step: 5,
    defaultValue: 380,
    value: params.delay.timeMs,
    size: 'sm',
    format: (v) => `${Math.round(v)}ms`,
    onChange: (val) => {
      params.delay.timeMs = val;
      updateDelayTapDisplay();
      engine.setDelayParams({ timeMs: val });
      persistStateSoon();
    },
  });

  knobs['delay.feedback'] = new TouchKnob($('mount-del-fdbk'), {
    id: 'del-fdbk',
    label: 'FDBK',
    min: 0,
    max: 85,
    step: 1,
    defaultValue: 30,
    value: params.delay.feedback,
    size: 'sm',
    format: fmtPct,
    onChange: (val) => {
      params.delay.feedback = val;
      engine.setDelayParams({ feedback: val });
      persistStateSoon();
    },
  });

  knobs['delay.mix'] = new TouchKnob($('mount-del-mix'), {
    id: 'del-mix',
    label: 'MIX',
    min: 0,
    max: 70,
    step: 1,
    defaultValue: 24,
    value: params.delay.mix,
    size: 'sm',
    format: fmtPct,
    onChange: (val) => {
      params.delay.mix = val;
      engine.setDelayParams({ mix: val });
      persistStateSoon();
    },
  });
}

// --- UI Sync Helpers ---
function setStompVisual(moduleEl, toggleBtn, enabled) {
  moduleEl.classList.toggle('is-engaged', enabled);
  moduleEl.classList.toggle('is-bypassed', !enabled);
  toggleBtn.classList.toggle('is-on', enabled);
  toggleBtn.setAttribute('aria-pressed', String(enabled));
  toggleBtn.textContent = enabled ? 'ON' : 'OFF';
}

function updateDelayTapDisplay() {
  const bpm = Math.round(60000 / Math.max(40, params.delay.timeMs));
  els.tapBpmLabel.textContent = `${bpm} BPM`;
  const divMap = { '1/4': '1/4', '1/8': '1/8', 'd1/8': '.1/8' };
  els.btnDelayDiv.textContent = divMap[params.delay.division] || '1/4';
}

function renderIrSelectOptions() {
  const prevId = params.cab.irId;
  els.irSelect.innerHTML = '';

  const builtGroup = document.createElement('optgroup');
  builtGroup.label = '내장 캐비닛 IR';
  BUILTIN_IRS.forEach((ir) => {
    const opt = document.createElement('option');
    opt.value = ir.id;
    opt.textContent = ir.name;
    builtGroup.appendChild(opt);
  });
  els.irSelect.appendChild(builtGroup);

  if (customIrs.length > 0) {
    const customGroup = document.createElement('optgroup');
    customGroup.label = '커스텀 IR (IndexedDB)';
    customIrs.forEach((ir) => {
      const opt = document.createElement('option');
      opt.value = ir.id;
      opt.textContent = `${ir.name} (${ir.durationMs}ms)`;
      customGroup.appendChild(opt);
    });
    els.irSelect.appendChild(customGroup);
  }

  const allIds = [...BUILTIN_IRS.map((x) => x.id), ...customIrs.map((x) => x.id)];
  const targetId = allIds.includes(prevId) ? prevId : BUILTIN_IRS[0].id;
  params.cab.irId = targetId;
  els.irSelect.value = targetId;
  els.btnIrDelete.hidden = targetId.startsWith('builtin:');
}

function syncUiFromParams() {
  // Channel
  const isMetal = params.channel === 'metal';
  els.html.setAttribute('data-channel', isMetal ? 'metal' : 'blues');
  els.btnChBlues.classList.toggle('is-active', !isMetal);
  els.btnChMetal.classList.toggle('is-active', isMetal);

  // Knobs
  knobs['amp.gain'].setValue(params.amp.gain);
  knobs['amp.bass'].setValue(params.amp.bass);
  knobs['amp.mid'].setValue(params.amp.mid);
  knobs['amp.treble'].setValue(params.amp.treble);
  knobs['amp.presence'].setValue(params.amp.presence);
  knobs['amp.master'].setValue(params.amp.master);

  knobs['cab.loCut'].setValue(params.cab.loCut);
  knobs['cab.hiCut'].setValue(params.cab.hiCut);

  knobs['gate.threshold'].setValue(params.gate.threshold);
  knobs['gate.release'].setValue(params.gate.release);

  knobs['ts808.drive'].setValue(params.ts808.drive);
  knobs['ts808.tone'].setValue(params.ts808.tone);
  knobs['ts808.level'].setValue(params.ts808.level);

  knobs['reverb.mix'].setValue(params.reverb.mix);
  knobs['reverb.decay'].setValue(params.reverb.decay);
  knobs['reverb.tone'].setValue(params.reverb.tone);

  knobs['delay.timeMs'].setValue(params.delay.timeMs);
  knobs['delay.feedback'].setValue(params.delay.feedback);
  knobs['delay.mix'].setValue(params.delay.mix);

  // Module toggles
  setStompVisual(els.modGate, els.btnGateToggle, params.gate.enabled);
  setStompVisual(els.modTs, els.btnTsToggle, params.ts808.enabled);
  setStompVisual(els.modRev, els.btnRevToggle, params.reverb.enabled);
  setStompVisual(els.modDel, els.btnDelToggle, params.delay.enabled);

  // Cab toggle & IR selection
  els.btnCabToggle.classList.toggle('is-on', params.cab.enabled);
  els.btnCabToggle.setAttribute('aria-pressed', String(params.cab.enabled));
  els.btnCabToggle.textContent = params.cab.enabled ? 'ON' : 'BYP';
  els.cabDot.style.opacity = params.cab.enabled ? '1' : '0.25';

  renderIrSelectOptions();
  updateDelayTapDisplay();

  // Ultra-Low Latency button state
  if (els.btnUltraLow) {
    els.btnUltraLow.classList.toggle('is-ultra-low', ultraLow);
    els.btnUltraLow.setAttribute('aria-pressed', String(ultraLow));
    els.btnUltraLow.textContent = ultraLow ? 'ULTRA LOW · 0ms CAB' : '4x HQ · IR';
  }

  // Active preset slot
  els.presetBtns.forEach((btn) => {
    btn.classList.toggle('is-active', Number(btn.dataset.slot) === activeSlot);
  });
}

// --- Chromatic YIN Tuner Rendering ---
function renderTuningStrings() {
  const tuning = TUNINGS[tuningId] || TUNINGS.standard;
  els.tunerStrings.innerHTML = '';
  tuning.strings.forEach((s) => {
    const div = document.createElement('div');
    div.className = 'string-pill';
    div.dataset.stringNum = String(s.num);
    div.innerHTML = `<span class="s-num">${s.num}번줄</span><span class="s-note">${s.label}</span>`;
    els.tunerStrings.appendChild(div);
  });

  els.tuningModeBtns.forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.tuning === tuningId);
  });
}

function handleTunerFrame(data) {
  const now = performance.now();
  const analyzed = data && data.frequency > 0 && data.confidence >= 0.55
    ? analyzePitch(data.frequency, tuningId, 440)
    : null;

  if (analyzed) {
    lastTunerResult = analyzed;
    lastTunerTime = now;
  } else if (now - lastTunerTime > 950) {
    lastTunerResult = null;
  }

  const res = lastTunerResult;
  if (!res) {
    els.miniTunerNote.textContent = '--';
    els.miniTunerNote.classList.remove('in-tune');
    if (tunerModalOpen) {
      els.tunerNoteDisplay.textContent = '--';
      els.tunerNoteDisplay.classList.remove('in-tune');
      els.tunerHzDisplay.textContent = '0.0 Hz';
      els.tunerCentsDisplay.textContent = '기타 줄을 튕겨주세요';
      els.tunerNeedle.style.left = '50%';
      els.tunerNeedle.classList.remove('in-tune');
      els.tunerStrings.querySelectorAll('.string-pill').forEach((el) => {
        el.classList.remove('is-closest', 'is-locked');
      });
    }
    return;
  }

  els.miniTunerNote.textContent = res.fullNote;
  els.miniTunerNote.classList.toggle('in-tune', res.inTune);

  if (!tunerModalOpen) return;

  const activeCents = res.isTargetStringMatch ? res.centsFromTargetString : res.cents;
  const clampedCents = Math.max(-50, Math.min(50, activeCents));
  const pct = 50 + (clampedCents / 50) * 48;
  const locked = Math.abs(activeCents) <= 3.5;

  els.tunerNoteDisplay.textContent = res.fullNote;
  els.tunerNoteDisplay.classList.toggle('in-tune', locked);
  els.tunerHzDisplay.textContent = `${res.frequency.toFixed(1)} Hz`;
  els.tunerCentsDisplay.textContent = locked
    ? 'IN TUNE'
    : `${activeCents > 0 ? '+' : ''}${activeCents.toFixed(1)} ¢`;

  els.tunerNeedle.style.left = `${pct.toFixed(1)}%`;
  els.tunerNeedle.classList.toggle('in-tune', locked);

  els.tunerStrings.querySelectorAll('.string-pill').forEach((el) => {
    const num = Number(el.dataset.stringNum);
    const isMatch = res.isTargetStringMatch && res.closestString.num === num;
    el.classList.toggle('is-closest', isMatch && !locked);
    el.classList.toggle('is-locked', isMatch && locked);
  });
}

// --- Event Wiring ---
function bindUiEvents() {
  // Power On / Standby
  els.btnPower.addEventListener('click', async () => {
    try {
      if (engine.isRunning) {
        await engine.stop();
        showToast('앰프 대기 모드 (STANDBY)');
      } else {
        engine.params = cloneParams(params);
        await engine.start(engine.inputMode, els.deviceSelect.value);
        showToast(
          engine.inputMode === 'live'
            ? 'EVO 4 48kHz 오디오 엔진 가동!'
            : 'TEST DI 리프 재생 시작!'
        );
      }
    } catch (err) {
      showToast(`오디오 시작 실패: ${err.message}`);
    }
  });

  // Input source selector (EVO 4 Live / TEST DI Blues / TEST DI Metal D)
  els.srcButtons.forEach((btn) => {
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.source;
      engine.params = cloneParams(params);
      try {
        await engine.setInputMode(mode, els.deviceSelect.value);
        if (mode === 'di-blues') showToast('TEST DI: Blues 리프 재생 중');
        else if (mode === 'di-metal') showToast('TEST DI: Drop D Metal 리프 재생 중');
        else showToast('EVO 4 라이브 입력 활성화 (Ch 1 JFET)');
      } catch (err) {
        showToast(`입력 전환 실패: ${err.message}`);
      }
    });
  });

  // Input device picker
  els.deviceSelect.addEventListener('change', async () => {
    engine.selectedDeviceId = els.deviceSelect.value;
    if (engine.isRunning && engine.inputMode === 'live') {
      try {
        await engine.setInputMode('live', engine.selectedDeviceId);
        showToast('오디오 입력 장치 변경 완료');
      } catch (err) {
        showToast(`장치 변경 실패: ${err.message}`);
      }
    }
  });

  // Front JFET Ch 1 (Left) <-> Ch 2 toggle
  els.btnChannelSelect.addEventListener('click', () => {
    const nextCh = engine.inputChannelIndex === 0 ? 1 : 0;
    engine.setInputChannel(nextCh);
    showToast(nextCh === 0 ? 'EVO 4 Ch 1 (전면 JFET Left) 선택됨' : 'EVO 4 Ch 2 (Right) 선택됨');
  });

  // Manual Mute Kill Switch
  els.btnMute.addEventListener('click', () => {
    if (engine.safetyMuted) {
      els.btnSafetyClear.click();
      return;
    }
    engine.setUserMute(!engine.userMuted);
  });

  // Safety Mute Banner Clear & Reconnect
  els.btnSafetyClear.addEventListener('click', async () => {
    try {
      await engine.clearSafetyMuteAndReconnect();
      showToast('안전 음소거 해제 및 오디오 재연결 완료');
    } catch (err) {
      showToast(`재연결 실패 (USB 확인 후 다시 시도): ${err.message}`);
    }
  });

  // Screen Wake Lock Toggle
  els.btnWakelock.addEventListener('click', async () => {
    const next = !engine.wakeLockEnabled;
    await engine.setWakeLockEnabled(next);
    showToast(next ? '화면 꺼짐 방지(Wake Lock) 켜짐' : '화면 꺼짐 방지 꺼짐');
  });

  // 4 One-Touch Preset Slots
  els.presetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const slot = Number(btn.dataset.slot);
      activeSlot = slot;
      params = cloneParams(userPresets[slot].params);
      syncUiFromParams();
      engine.applyAllParams(params);
      persistStateSoon();
      showToast(`프리셋 ${slot + 1}: ${userPresets[slot].name}`);
    });
  });

  // Save current rig to active slot
  els.btnSavePreset.addEventListener('click', () => {
    userPresets[activeSlot].params = cloneParams(params);
    saveUserPresets(userPresets);
    saveLiveState({ activeSlot, params, tuningId });
    els.btnSavePreset.classList.add('is-saved');
    els.btnSavePreset.textContent = 'SAVED ✓';
    setTimeout(() => {
      els.btnSavePreset.classList.remove('is-saved');
      els.btnSavePreset.textContent = 'SAVE SLOT';
    }, 1200);
    showToast(`슬롯 ${activeSlot + 1} (${userPresets[activeSlot].name}) 저장 완료`);
  });

  // Factory Reset Presets
  els.btnResetPresets.addEventListener('click', () => {
    userPresets = resetAllPresets();
    params = cloneParams(userPresets[activeSlot].params);
    syncUiFromParams();
    engine.applyAllParams(params);
    saveLiveState({ activeSlot, params, tuningId });
    showToast('4개 프리셋 공장 초기화 완료');
  });

  // Amp Channel Switch (BLUES / METAL)
  const setChannel = (ch) => {
    params.channel = ch;
    syncUiFromParams();
    engine.setChannel(ch);
    persistStateSoon();
  };
  els.btnChBlues.addEventListener('click', () => setChannel('blues'));
  els.btnChMetal.addEventListener('click', () => setChannel('metal'));

  // Cabinet Bypass & IR Selection / IndexedDB Upload / Delete
  els.btnCabToggle.addEventListener('click', () => {
    params.cab.enabled = !params.cab.enabled;
    syncUiFromParams();
    engine.setCabParams({ enabled: params.cab.enabled });
    persistStateSoon();
  });

  els.irSelect.addEventListener('change', async () => {
    const id = els.irSelect.value;
    params.cab.irId = id;
    els.btnIrDelete.hidden = id.startsWith('builtin:');
    persistStateSoon();
    if (engine.isInitialized) {
      try {
        await engine.setCabinetIr(id);
      } catch (err) {
        showToast(`IR 로드 오류: ${err.message}`);
      }
    }
  });

  els.btnIrUpload.addEventListener('click', () => {
    if (IS_NATIVE_APK) {
      window.NativeAmp.pickCustomIr();
      return;
    }
    els.irFileInput.value = '';
    els.irFileInput.click();
  });

  els.irFileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      if (!engine.isInitialized) {
        await engine.init(params);
      }
      const { meta, audioBuffer } = await saveCustomIrFile(file, engine.ctx);
      customIrs = await listCustomIrs();
      params.cab.irId = meta.id;
      params.cab.enabled = true;
      renderIrSelectOptions();
      await engine.setCabinetIr(meta.id, audioBuffer);
      engine.setCabParams({ enabled: true, irId: meta.id });
      persistStateSoon();
      showToast(`커스텀 IR 저장 완료: ${meta.name}`);
    } catch (err) {
      showToast(`WAV IR 업로드 실패: ${err.message}`);
    }
  });

  els.btnIrDelete.addEventListener('click', async () => {
    const id = params.cab.irId;
    if (id.startsWith('builtin:')) return;
    if (IS_NATIVE_APK) {
      window.NativeAmp.deleteCustomIr(id);
      customIrs = JSON.parse(window.NativeAmp.listCustomIrsJson() || '[]');
    } else {
      await deleteCustomIr(id);
      engine.evictIrCache(id);
      customIrs = await listCustomIrs();
    }
    params.cab.irId = BUILTIN_IRS[0].id;
    renderIrSelectOptions();
    if (engine.isInitialized) {
      await engine.setCabinetIr(params.cab.irId);
    }
    persistStateSoon();
    showToast('커스텀 IR 삭제됨');
  });

  // Pedal Stomp Toggles
  els.btnGateToggle.addEventListener('click', () => {
    params.gate.enabled = !params.gate.enabled;
    setStompVisual(els.modGate, els.btnGateToggle, params.gate.enabled);
    engine.setGateParams({ enabled: params.gate.enabled });
    persistStateSoon();
  });

  els.btnTsToggle.addEventListener('click', () => {
    params.ts808.enabled = !params.ts808.enabled;
    setStompVisual(els.modTs, els.btnTsToggle, params.ts808.enabled);
    engine.setTs808Params({ enabled: params.ts808.enabled });
    persistStateSoon();
  });

  els.btnRevToggle.addEventListener('click', () => {
    params.reverb.enabled = !params.reverb.enabled;
    setStompVisual(els.modRev, els.btnRevToggle, params.reverb.enabled);
    engine.setReverbParams({ enabled: params.reverb.enabled });
    persistStateSoon();
  });

  els.btnDelToggle.addEventListener('click', () => {
    params.delay.enabled = !params.delay.enabled;
    setStompVisual(els.modDel, els.btnDelToggle, params.delay.enabled);
    engine.setDelayParams({ enabled: params.delay.enabled });
    persistStateSoon();
  });

  // Stereo Delay Tap Tempo & Subdivision
  els.btnTapTempo.addEventListener('click', () => {
    const now = performance.now();
    if (tapTimes.length > 0 && now - tapTimes[tapTimes.length - 1] > 2200) {
      tapTimes = [];
    }
    tapTimes.push(now);
    if (tapTimes.length > 5) tapTimes.shift();

    els.btnTapTempo.classList.add('is-flash');
    setTimeout(() => els.btnTapTempo.classList.remove('is-flash'), 110);

    if (tapTimes.length >= 2) {
      let sum = 0;
      for (let i = 1; i < tapTimes.length; i++) {
        sum += tapTimes[i] - tapTimes[i - 1];
      }
      const avgMs = Math.max(120, Math.min(1000, Math.round(sum / (tapTimes.length - 1))));
      params.delay.timeMs = avgMs;
      knobs['delay.timeMs'].setValue(avgMs, false);
      updateDelayTapDisplay();
      engine.setDelayParams({ timeMs: avgMs });
      persistStateSoon();
    }
  });

  els.btnDelayDiv.addEventListener('click', () => {
    const order = ['1/4', '1/8', 'd1/8'];
    const idx = order.indexOf(params.delay.division);
    params.delay.division = order[(idx + 1) % order.length];
    updateDelayTapDisplay();
    engine.setDelayParams({ division: params.delay.division });
    persistStateSoon();
  });

  // Ultra-Low Latency Mode Toggle (2x OS + 0ms Analog Fast Cab, bypasses Convolver FFT)
  if (els.btnUltraLow) {
    els.btnUltraLow.addEventListener('click', () => {
      ultraLow = !ultraLow;
      engine.setUltraLowMode(ultraLow);
      syncUiFromParams();
      persistStateSoon();
      showToast(
        ultraLow
          ? '초저지연 모드 ON (2x OS · 0ms 아날로그 캐비닛 · Convolver 우회)'
          : '스튜디오 모드 ON (4x OS · WAV IR 컨볼버)'
      );
    });
  }

  // Tuner Modal (YIN capture tap runs ONLY while modal is open -> 0% audio-thread CPU while playing!)
  const openTuner = () => {
    tunerModalOpen = true;
    els.modalTuner.hidden = false;
    engine.setTunerActive(true);
    renderTuningStrings();
  };
  const closeTuner = () => {
    tunerModalOpen = false;
    els.modalTuner.hidden = true;
    engine.setTunerActive(false);
    els.miniTunerNote.textContent = '--';
    els.miniTunerNote.classList.remove('in-tune');
    if (engine.tunerMuted) {
      engine.setTunerMute(false);
      els.btnTunerMute.classList.remove('is-active');
      els.btnTunerMute.setAttribute('aria-pressed', 'false');
    }
  };

  els.btnTuner.addEventListener('click', openTuner);
  els.btnCloseTuner.addEventListener('click', closeTuner);
  els.modalTuner.addEventListener('click', (e) => {
    if (e.target === els.modalTuner) closeTuner();
  });

  els.tuningModeBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      tuningId = btn.dataset.tuning;
      renderTuningStrings();
      persistStateSoon();
    });
  });

  els.btnTunerMute.addEventListener('click', () => {
    const next = !engine.tunerMuted;
    engine.setTunerMute(next);
    els.btnTunerMute.classList.toggle('is-active', next);
    els.btnTunerMute.setAttribute('aria-pressed', String(next));
  });

  // EVO 4 Setup Guide Modal
  const openGuide = () => { els.modalGuide.hidden = false; };
  const closeGuide = () => { els.modalGuide.hidden = true; };

  els.btnGuide.addEventListener('click', openGuide);
  els.btnCloseGuide.addEventListener('click', closeGuide);
  els.modalGuide.addEventListener('click', (e) => {
    if (e.target === els.modalGuide) closeGuide();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!els.modalTuner.hidden) closeTuner();
      if (!els.modalGuide.hidden) closeGuide();
    }
  });
}

// --- Offline PWA Service Worker Registration ---
async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloaded) {
        reloaded = true;
        window.location.reload();
      }
    });
    const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    reg.update().catch(() => {});
  } catch {
    // Ignore SW errors in unsupported contexts
  }
}

// --- Bootstrap ---
async function bootstrap() {
  createAllKnobs();
  if (IS_NATIVE_APK) {
    try {
      customIrs = JSON.parse(window.NativeAmp.listCustomIrsJson() || '[]');
    } catch {
      customIrs = [];
    }
    window.__onNativeToast = (msg) => showToast(msg);
    window.__onNativeCustomIrAdded = async (metaJson) => {
      try {
        const meta = JSON.parse(metaJson);
        customIrs = JSON.parse(window.NativeAmp.listCustomIrsJson() || '[]');
        params.cab.irId = meta.id;
        params.cab.enabled = true;
        renderIrSelectOptions();
        engine.setCabParams({ enabled: true, irId: meta.id });
        persistStateSoon();
        showToast(`커스텀 IR 저장 완료: ${meta.name}`);
      } catch {}
    };
  } else {
    customIrs = await listCustomIrs();
  }

  engine.setUltraLowMode(ultraLow);
  syncUiFromParams();
  renderTuningStrings();
  bindUiEvents();
  if (IS_NATIVE_APK) {
    await engine.init(params);
    engine._emitEngineStatus();
  }
  await engine.refreshAudioDevices();
  if (!IS_NATIVE_APK) {
    registerServiceWorker();
  }
}

bootstrap();
