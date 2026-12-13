/**
 * Cabinet Impulse Response (IR) Store
 * - Built-in studio WAV cabinets (1x12 Blues Open, 4x12 Metal V30)
 * - Custom .wav upload persisted offline in IndexedDB
 */

export const BUILTIN_IRS = [
  {
    id: 'builtin:1x12-blues-open',
    name: '1x12 Blues Open',
    url: './irs/1x12-blues-open.wav',
    builtin: true,
    description: 'Alnico 12" Open-Back · Warm Chime',
  },
  {
    id: 'builtin:4x12-metal-v30',
    name: '4x12 Metal V30',
    url: './irs/4x12-metal-v30.wav',
    builtin: true,
    description: 'Closed-Back Vintage 30 · Tight Chug',
  },
];

const DB_NAME = 'evo-amp-ir-db';
const DB_VERSION = 1;
const STORE_NAME = 'custom_irs';

function openDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB is not supported in this browser.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IR IndexedDB.'));
  });
}

export async function listCustomIrs() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const items = (req.result || []).map((row) => ({
          id: row.id,
          name: row.name,
          builtin: false,
          addedAt: row.addedAt || 0,
          durationMs: row.durationMs || 0,
          sampleRate: row.sampleRate || 48000,
        }));
        items.sort((a, b) => a.addedAt - b.addedAt);
        resolve(items);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function getCustomIrBuffer(id) {
  const db = await openDb();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = () => resolve(req.result ? req.result.data : null);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCustomIrFile(file, audioCtx) {
  const rawBuffer = await file.arrayBuffer();
  // Validate that the browser can decode this WAV file
  const copyForDecode = rawBuffer.slice(0);
  const decoded = await audioCtx.decodeAudioData(copyForDecode);

  if (decoded.length < 16) {
    throw new Error('IR 파일이 너무 짧습니다.');
  }

  const cleanName = file.name.replace(/\.wav$/i, '').slice(0, 36) || 'Custom IR';
  const id = `custom:${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const record = {
    id,
    name: cleanName,
    data: rawBuffer,
    addedAt: Date.now(),
    durationMs: Math.round((decoded.length / decoded.sampleRate) * 1000),
    sampleRate: decoded.sampleRate,
  };

  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  return {
    meta: {
      id: record.id,
      name: record.name,
      builtin: false,
      addedAt: record.addedAt,
      durationMs: record.durationMs,
      sampleRate: record.sampleRate,
    },
    audioBuffer: normalizeIrBuffer(audioCtx, decoded),
  };
}

export async function deleteCustomIr(id) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Normalize cabinet IR to consistent loudness & cap length (max 500 ms)
 * so custom IRs never overload the convolver or jump drastically in volume.
 */
export function normalizeIrBuffer(audioCtx, decoded) {
  const maxSamples = Math.min(decoded.length, Math.floor(decoded.sampleRate * 0.5));
  const out = audioCtx.createBuffer(1, maxSamples, decoded.sampleRate);
  const src0 = decoded.getChannelData(0);
  const src1 = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : null;
  const dst = out.getChannelData(0);

  let sumSq = 0;
  for (let i = 0; i < maxSamples; i++) {
    const s = src1 ? 0.5 * (src0[i] + src1[i]) : src0[i];
    dst[i] = s;
    sumSq += s * s;
  }

  // Smooth fade-out on last 64 samples if truncated
  const fade = Math.min(64, maxSamples);
  for (let i = 0; i < fade; i++) {
    const w = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fade));
    dst[maxSamples - fade + i] *= w;
  }

  // Normalize energy (L2 norm) so all cabinet IRs sit at unified loudness
  const energy = Math.sqrt(sumSq);
  const targetEnergy = 2.05; // Matches generated 2048-sample RMS ~0.045
  let scale = energy > 1e-6 ? targetEnergy / energy : 1.0;

  let peak = 0;
  for (let i = 0; i < maxSamples; i++) {
    const a = Math.abs(dst[i] * scale);
    if (a > peak) peak = a;
  }
  if (peak > 0.92) {
    scale *= 0.92 / peak;
  }

  for (let i = 0; i < maxSamples; i++) {
    dst[i] *= scale;
  }

  return out;
}

export async function loadIrAudioBuffer(id, audioCtx) {
  const builtin = BUILTIN_IRS.find((item) => item.id === id);
  let arrayBuf = null;

  if (builtin) {
    const resp = await fetch(builtin.url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch IR: ${builtin.url}`);
    }
    arrayBuf = await resp.arrayBuffer();
  } else {
    arrayBuf = await getCustomIrBuffer(id);
    if (!arrayBuf) {
      // Fallback to first built-in IR if custom IR was deleted
      const resp = await fetch(BUILTIN_IRS[0].url);
      arrayBuf = await resp.arrayBuffer();
    }
  }

  const decoded = await audioCtx.decodeAudioData(arrayBuf.slice(0));
  return normalizeIrBuffer(audioCtx, decoded);
}
