/**
 * Chromatic Tuner Logic & Guitar Tuning Presets
 * Supports Standard, Eb Standard, Drop D, and Drop C
 */

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

export const TUNINGS = {
  standard: {
    id: 'standard',
    label: 'Standard',
    useFlats: false,
    strings: [
      { num: 6, label: 'E2', midi: 40 },
      { num: 5, label: 'A2', midi: 45 },
      { num: 4, label: 'D3', midi: 50 },
      { num: 3, label: 'G3', midi: 55 },
      { num: 2, label: 'B3', midi: 59 },
      { num: 1, label: 'E4', midi: 64 },
    ],
  },
  eb: {
    id: 'eb',
    label: 'Eb Standard',
    useFlats: true,
    strings: [
      { num: 6, label: 'Eb2', midi: 39 },
      { num: 5, label: 'Ab2', midi: 44 },
      { num: 4, label: 'Db3', midi: 49 },
      { num: 3, label: 'Gb3', midi: 54 },
      { num: 2, label: 'Bb3', midi: 58 },
      { num: 1, label: 'Eb4', midi: 63 },
    ],
  },
  dropD: {
    id: 'dropD',
    label: 'Drop D',
    useFlats: false,
    strings: [
      { num: 6, label: 'D2', midi: 38 },
      { num: 5, label: 'A2', midi: 45 },
      { num: 4, label: 'D3', midi: 50 },
      { num: 3, label: 'G3', midi: 55 },
      { num: 2, label: 'B3', midi: 59 },
      { num: 1, label: 'E4', midi: 64 },
    ],
  },
  dropC: {
    id: 'dropC',
    label: 'Drop C',
    useFlats: false,
    strings: [
      { num: 6, label: 'C2', midi: 36 },
      { num: 5, label: 'G2', midi: 43 },
      { num: 4, label: 'C3', midi: 48 },
      { num: 3, label: 'F3', midi: 53 },
      { num: 2, label: 'A3', midi: 57 },
      { num: 1, label: 'D4', midi: 62 },
    ],
  },
};

export function midiToHz(midi, a4 = 440) {
  return a4 * Math.pow(2, (midi - 69) / 12);
}

export function analyzePitch(frequency, tuningId = 'standard', a4 = 440) {
  if (!frequency || frequency <= 0 || !Number.isFinite(frequency)) {
    return null;
  }

  const tuning = TUNINGS[tuningId] || TUNINGS.standard;
  const midiFloat = 69 + 12 * Math.log2(frequency / a4);
  const nearestMidi = Math.round(midiFloat);
  const cents = (midiFloat - nearestMidi) * 100;

  const pitchClass = ((nearestMidi % 12) + 12) % 12;
  const octave = Math.floor(nearestMidi / 12) - 1;
  const noteName = tuning.useFlats ? FLAT_NAMES[pitchClass] : NOTE_NAMES[pitchClass];

  // Find closest target string in selected tuning
  let closestString = tuning.strings[0];
  let minDist = Infinity;
  for (const s of tuning.strings) {
    const dist = Math.abs(midiFloat - s.midi);
    if (dist < minDist) {
      minDist = dist;
      closestString = s;
    }
  }

  const centsFromTargetString = (midiFloat - closestString.midi) * 100;
  const isTargetStringMatch = minDist <= 1.2; // Within ~1.2 semitones of a string
  const inTune = Math.abs(cents) <= 3.5;
  const targetInTune = Math.abs(centsFromTargetString) <= 3.5;

  return {
    frequency,
    noteName,
    octave,
    fullNote: `${noteName}${octave}`,
    cents,
    inTune,
    closestString,
    centsFromTargetString,
    isTargetStringMatch,
    targetInTune,
  };
}
