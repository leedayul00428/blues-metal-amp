/**
 * Preset Definitions & localStorage Auto-Persistence
 * 4 One-Touch Slots: Blues Clean / Blues Lead / Metal Rhythm / Metal Solo
 */

export const STORAGE_KEYS = {
  STATE: 'evo_amp_live_state_v1',
  PRESETS: 'evo_amp_user_presets_v1',
  META: 'evo_amp_meta_v1',
};

export const FACTORY_PRESETS = [
  {
    id: 'blues-clean',
    slot: 0,
    name: 'Blues Clean',
    subtitle: '1x12 Open · Warm Chime',
    accent: 'blues',
    params: {
      channel: 'blues',
      amp: {
        gain: 2.8,
        bass: 5.8,
        mid: 5.6,
        treble: 6.2,
        presence: 5.4,
        master: 6.8,
      },
      gate: {
        enabled: false,
        threshold: -62,
        release: 90,
      },
      ts808: {
        enabled: false,
        drive: 2.5,
        tone: 5.4,
        level: 6.0,
      },
      cab: {
        enabled: true,
        irId: 'builtin:1x12-blues-open',
        loCut: 75,
        hiCut: 8800,
      },
      reverb: {
        enabled: true,
        mix: 34,
        decay: 56,
        tone: 58,
      },
      delay: {
        enabled: false,
        timeMs: 380,
        feedback: 26,
        mix: 18,
        division: '1/4',
      },
    },
  },
  {
    id: 'blues-lead',
    slot: 1,
    name: 'Blues Lead',
    subtitle: 'TS-808 · Singing Sustain',
    accent: 'blues',
    params: {
      channel: 'blues',
      amp: {
        gain: 6.4,
        bass: 5.0,
        mid: 6.8,
        treble: 6.0,
        presence: 5.8,
        master: 6.4,
      },
      gate: {
        enabled: true,
        threshold: -56,
        release: 80,
      },
      ts808: {
        enabled: true,
        drive: 4.2,
        tone: 5.8,
        level: 6.8,
      },
      cab: {
        enabled: true,
        irId: 'builtin:1x12-blues-open',
        loCut: 85,
        hiCut: 7600,
      },
      reverb: {
        enabled: true,
        mix: 26,
        decay: 48,
        tone: 54,
      },
      delay: {
        enabled: true,
        timeMs: 390,
        feedback: 30,
        mix: 22,
        division: '1/4',
      },
    },
  },
  {
    id: 'metal-rhythm',
    slot: 2,
    name: 'Metal Rhythm',
    subtitle: '4x12 V30 · Tight Chug',
    accent: 'metal',
    params: {
      channel: 'metal',
      amp: {
        gain: 7.4,
        bass: 5.8,
        mid: 4.1,
        treble: 6.8,
        presence: 6.6,
        master: 6.4,
      },
      gate: {
        enabled: true,
        threshold: -46,
        release: 42,
      },
      ts808: {
        enabled: true,
        drive: 0.9,
        tone: 6.5,
        level: 8.2,
      },
      cab: {
        enabled: true,
        irId: 'builtin:4x12-metal-v30',
        loCut: 95,
        hiCut: 6800,
      },
      reverb: {
        enabled: false,
        mix: 12,
        decay: 35,
        tone: 48,
      },
      delay: {
        enabled: false,
        timeMs: 360,
        feedback: 24,
        mix: 16,
        division: '1/4',
      },
    },
  },
  {
    id: 'metal-solo',
    slot: 3,
    name: 'Metal Solo',
    subtitle: 'Liquid Lead · Stereo Delay',
    accent: 'metal',
    params: {
      channel: 'metal',
      amp: {
        gain: 8.0,
        bass: 5.0,
        mid: 6.6,
        treble: 6.6,
        presence: 6.8,
        master: 6.8,
      },
      gate: {
        enabled: true,
        threshold: -50,
        release: 68,
      },
      ts808: {
        enabled: true,
        drive: 2.8,
        tone: 6.2,
        level: 7.8,
      },
      cab: {
        enabled: true,
        irId: 'builtin:4x12-metal-v30',
        loCut: 90,
        hiCut: 7200,
      },
      reverb: {
        enabled: true,
        mix: 18,
        decay: 44,
        tone: 52,
      },
      delay: {
        enabled: true,
        timeMs: 420,
        feedback: 36,
        mix: 30,
        division: 'd1/8',
      },
    },
  },
];

export function cloneParams(params) {
  return JSON.parse(JSON.stringify(params));
}

function mergeWithDefaults(candidate, fallback) {
  if (!candidate || typeof candidate !== 'object') return cloneParams(fallback);
  return {
    channel: candidate.channel === 'metal' ? 'metal' : 'blues',
    amp: { ...fallback.amp, ...(candidate.amp || {}) },
    gate: { ...fallback.gate, ...(candidate.gate || {}) },
    ts808: { ...fallback.ts808, ...(candidate.ts808 || {}) },
    cab: { ...fallback.cab, ...(candidate.cab || {}) },
    reverb: { ...fallback.reverb, ...(candidate.reverb || {}) },
    delay: { ...fallback.delay, ...(candidate.delay || {}) },
  };
}

export function loadUserPresets() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.PRESETS);
    if (!raw) return FACTORY_PRESETS.map((p) => ({ ...p, params: cloneParams(p.params) }));
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 4) {
      return FACTORY_PRESETS.map((p) => ({ ...p, params: cloneParams(p.params) }));
    }
    return FACTORY_PRESETS.map((factory, idx) => ({
      ...factory,
      params: mergeWithDefaults(parsed[idx]?.params, factory.params),
    }));
  } catch {
    return FACTORY_PRESETS.map((p) => ({ ...p, params: cloneParams(p.params) }));
  }
}

export function saveUserPresets(presets) {
  try {
    localStorage.setItem(STORAGE_KEYS.PRESETS, JSON.stringify(presets));
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function loadLiveState() {
  const presets = loadUserPresets();
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.STATE);
    if (!raw) {
      return { activeSlot: 0, params: cloneParams(presets[0].params), tuningId: 'standard', ultraLow: false };
    }
    const parsed = JSON.parse(raw);
    const activeSlot = Number.isInteger(parsed.activeSlot) && parsed.activeSlot >= 0 && parsed.activeSlot < 4
      ? parsed.activeSlot
      : 0;
    const base = presets[activeSlot]?.params || FACTORY_PRESETS[0].params;
    return {
      activeSlot,
      params: mergeWithDefaults(parsed.params, base),
      tuningId: typeof parsed.tuningId === 'string' ? parsed.tuningId : 'standard',
      ultraLow: Boolean(parsed.ultraLow),
    };
  } catch {
    return { activeSlot: 0, params: cloneParams(presets[0].params), tuningId: 'standard', ultraLow: false };
  }
}

export function saveLiveState(state) {
  try {
    localStorage.setItem(STORAGE_KEYS.STATE, JSON.stringify(state));
  } catch {
    // Ignore storage errors
  }
}

export function resetAllPresets() {
  const fresh = FACTORY_PRESETS.map((p) => ({ ...p, params: cloneParams(p.params) }));
  saveUserPresets(fresh);
  return fresh;
}
