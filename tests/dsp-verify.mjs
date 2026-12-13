/**
 * Automated Verification Suite (v2 Ultra-Low-Latency)
 * Verifies SW precache assets, WAV IR headers, Noise Gate, Fused TS-808 + 2x/4x Amp + 0ms Fast Cab,
 * Zero-Math Tuner Tap + Off-Thread YIN Pitch Accuracy, Stereo Brickwall Limiter, and TEST DI Buffers.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { analyzePitch, detectPitchYin } from '../src/tuner.js';
import { createBluesDiBuffer, createMetalDiBuffer } from '../src/test-di-synth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadWorkletClass(relPath) {
  const code = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  let registered = null;
  const messages = [];

  class FakeAudioWorkletProcessor {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage(msg) {
          messages.push(msg);
        },
      };
    }
  }

  const sandbox = {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    sampleRate: 48000,
    registerProcessor(name, cls) {
      registered = { name, cls };
    },
    Float32Array,
    Math,
    Number,
    console,
  };
  vm.runInNewContext(code, sandbox, { filename: relPath });
  assert.ok(registered, `Worklet ${relPath} must call registerProcessor`);
  return { ...registered, messages };
}

console.log('1. Checking SW PRECACHE_URLS & manifest assets...');
const swCode = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
assert.ok(swCode.includes("evo-amp-pwa-v2"), 'SW cache version must be bumped to v2');
const precacheMatch = swCode.match(/PRECACHE_URLS\s*=\s*\[([\s\S]*?)\]/);
assert.ok(precacheMatch, 'PRECACHE_URLS array must exist in sw.js');
const urls = [...precacheMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
for (const u of urls) {
  const target = u === './' ? 'index.html' : u.replace(/^\.\//, '');
  assert.ok(fs.existsSync(path.join(ROOT, target)), `Precached asset missing on disk: ${target}`);
}
console.log(`   OK (${urls.length} precached assets verified, SW v2)`);

console.log('2. Checking built-in 48kHz WAV cabinet IR headers...');
for (const wavFile of ['irs/1x12-blues-open.wav', 'irs/4x12-metal-v30.wav']) {
  const buf = fs.readFileSync(path.join(ROOT, wavFile));
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  assert.equal(buf.readUInt16LE(22), 1);
  assert.equal(buf.readUInt32LE(24), 48000);
  assert.equal(buf.readUInt16LE(34), 16);
}
console.log('   OK (both 48kHz 16-bit mono IR WAVs valid)');

console.log('3. Testing Noise Gate AudioWorklet...');
{
  const { cls } = loadWorkletClass('worklets/noise-gate-processor.js');
  const gate = new cls();
  const params = {
    enabled: new Float32Array([1]),
    threshold: new Float32Array([-40]),
    release: new Float32Array([25]),
    attack: new Float32Array([1]),
    hold: new Float32Array([10]),
  };
  const out = new Float32Array(128);
  let lastRmsOpen = 0;
  for (let b = 0; b < 40; b++) {
    const inp = new Float32Array(128);
    for (let i = 0; i < 128; i++) inp[i] = 0.25 * Math.sin((2 * Math.PI * 220 * (b * 128 + i)) / 48000);
    gate.process([[inp]], [[out]], params);
    lastRmsOpen = Math.sqrt(out.reduce((a, v) => a + v * v, 0) / 128);
  }
  assert.ok(lastRmsOpen > 0.15);

  let lastRmsClosed = 1;
  for (let b = 0; b < 120; b++) {
    const inp = new Float32Array(128);
    for (let i = 0; i < 128; i++) inp[i] = 0.0005 * Math.sin((2 * Math.PI * 60 * (b * 128 + i)) / 48000);
    gate.process([[inp]], [[out]], params);
    lastRmsClosed = Math.sqrt(out.reduce((a, v) => a + v * v, 0) / 128);
  }
  assert.ok(lastRmsClosed < 1e-6);
  console.log(`   OK (open RMS=${lastRmsOpen.toFixed(4)}, closed RMS=${lastRmsClosed.toExponential(2)})`);
}

console.log('4. Testing Fused TS-808 + 2x/4x Amp + 0ms Fast Cab AudioWorklet...');
{
  const { cls } = loadWorkletClass('worklets/amp-processor.js');
  const amp = new cls();
  const configs = [
    ['BLUES 4x + IR mode', 0, 6.5, 1, 4, 0],
    ['METAL 4x + TS-808 + IR mode', 1, 8.2, 1, 4, 0],
    ['BLUES 2x ULTRA LOW + 0ms Fast Cab', 0, 5.5, 1, 2, 1],
    ['METAL 2x ULTRA LOW + 0ms Fast V30', 1, 8.0, 1, 2, 2],
  ];

  for (const [label, chVal, gainVal, tsOn, osFactor, fastCab] of configs) {
    const params = {
      channel: new Float32Array([chVal]),
      gain: new Float32Array([gainVal]),
      bass: new Float32Array([5.5]),
      mid: new Float32Array([5.0]),
      treble: new Float32Array([6.2]),
      presence: new Float32Array([6.0]),
      master: new Float32Array([6.5]),
      tsEnabled: new Float32Array([tsOn]),
      tsDrive: new Float32Array([3.0]),
      tsTone: new Float32Array([6.0]),
      tsLevel: new Float32Array([7.5]),
      osFactor: new Float32Array([osFactor]),
      fastCab: new Float32Array([fastCab]),
    };
    const out = new Float32Array(128);
    let maxAbs = 0;
    let rmsSum = 0;
    for (let b = 0; b < 60; b++) {
      const inp = new Float32Array(128);
      for (let i = 0; i < 128; i++) {
        const t = (b * 128 + i) / 48000;
        inp[i] = 0.2 * Math.sin(2 * Math.PI * 110 * t) + 0.1 * Math.sin(2 * Math.PI * 220 * t);
      }
      amp.process([[inp]], [[out]], params);
      for (let i = 0; i < 128; i++) {
        assert.ok(Number.isFinite(out[i]), `${label} produced NaN`);
        const a = Math.abs(out[i]);
        if (a > maxAbs) maxAbs = a;
        if (b >= 30) rmsSum += out[i] * out[i];
      }
    }
    const rms = Math.sqrt(rmsSum / (30 * 128));
    assert.ok(rms > 0.04 && maxAbs <= 2.5, `${label} output unexpected: rms=${rms}, max=${maxAbs}`);
    console.log(`   OK (${label}: RMS=${rms.toFixed(3)}, peak=${maxAbs.toFixed(3)})`);
  }
}

console.log('5. Testing Zero-Math Tuner Tap (Idle=0 msgs) + Off-Thread YIN Pitch Accuracy...');
{
  const { cls, messages } = loadWorkletClass('worklets/yin-tuner-processor.js');
  const tap = new cls();

  // Verify idle by default -> 0 messages posted when Tuner modal is closed!
  for (let b = 0; b < 48; b++) {
    tap.process([[new Float32Array(128)]]);
  }
  assert.equal(messages.length, 0, 'Tuner worklet must post 0 frames when inactive');

  // Enable tuner tap -> verify off-thread YIN accuracy across Drop C..E4
  tap.port.onmessage({ data: { active: true } });
  const testNotes = [
    { label: 'C2 (Drop C)', hz: 65.4064, tuning: 'dropC', expectedNote: 'C2' },
    { label: 'D2 (Drop D)', hz: 73.4162, tuning: 'dropD', expectedNote: 'D2' },
    { label: 'Eb2 (Eb Std)', hz: 77.7817, tuning: 'eb', expectedNote: 'Eb2' },
    { label: 'E2 (Standard)', hz: 82.4069, tuning: 'standard', expectedNote: 'E2' },
    { label: 'A2 (Standard)', hz: 110.0, tuning: 'standard', expectedNote: 'A2' },
    { label: 'E4 (High E)', hz: 329.6276, tuning: 'standard', expectedNote: 'E4' },
  ];

  for (const tc of testNotes) {
    messages.length = 0;
    for (let b = 0; b < 48; b++) {
      const inp = new Float32Array(128);
      for (let i = 0; i < 128; i++) {
        const t = (b * 128 + i) / 48000;
        inp[i] =
          0.35 * Math.sin(2 * Math.PI * tc.hz * t) +
          0.18 * Math.sin(2 * Math.PI * tc.hz * 2 * t) +
          0.08 * Math.sin(2 * Math.PI * tc.hz * 3 * t);
      }
      tap.process([[inp]]);
    }
    assert.ok(messages.length > 0, `Tuner tap posted no frame for ${tc.label}`);
    const lastMsg = messages[messages.length - 1];
    const yinRes = detectPitchYin(lastMsg.frame, lastMsg.sampleRate);
    const analyzed = analyzePitch(yinRes.frequency, tc.tuning, 440);
    assert.ok(analyzed, `analyzePitch failed for ${tc.label}`);
    assert.equal(analyzed.fullNote, tc.expectedNote);
    assert.ok(Math.abs(analyzed.cents) < 1.5, `${tc.label}: err=${analyzed.cents.toFixed(2)}c`);
    console.log(`   OK (${tc.label}: ${analyzed.fullNote} @ ${yinRes.frequency.toFixed(2)}Hz, err=${analyzed.cents.toFixed(2)}¢)`);
  }
}

console.log('6. Testing Stereo Brickwall Limiter AudioWorklet ceiling...');
{
  const { cls } = loadWorkletClass('worklets/limiter-processor.js');
  const lim = new cls();
  const params = { ceiling: new Float32Array([0.966]), releaseMs: new Float32Array([50]) };
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  let maxOut = 0;
  for (let b = 0; b < 20; b++) {
    const inL = new Float32Array(128);
    const inR = new Float32Array(128);
    for (let i = 0; i < 128; i++) {
      inL[i] = 8.0 * Math.sin((2 * Math.PI * 440 * (b * 128 + i)) / 48000);
      inR[i] = -8.0 * Math.cos((2 * Math.PI * 330 * (b * 128 + i)) / 48000);
    }
    lim.process([[inL, inR]], [[outL, outR]], params);
    for (let i = 0; i < 128; i++) maxOut = Math.max(maxOut, Math.abs(outL[i]), Math.abs(outR[i]));
  }
  assert.ok(maxOut <= 0.9660001);
  console.log(`   OK (+18dB burst capped cleanly at ${maxOut.toFixed(4)} <= 0.966)`);
}

console.log('7. Testing Physical-Modeling TEST DI Buffers...');
{
  const fakeCtx = {
    sampleRate: 48000,
    createBuffer(ch, len) {
      const data = new Float32Array(len);
      return { numberOfChannels: ch, length: len, sampleRate: 48000, getChannelData: () => data };
    },
  };
  for (const [name, buf] of [['Blues DI', createBluesDiBuffer(fakeCtx)], ['Metal D DI', createMetalDiBuffer(fakeCtx)]]) {
    const d = buf.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < d.length; i++) {
      assert.ok(Number.isFinite(d[i]));
      peak = Math.max(peak, Math.abs(d[i]));
    }
    assert.ok(peak > 0.2 && peak < 0.6);
    console.log(`   OK (${name}: ${(d.length / 48000).toFixed(2)}s, peak=${peak.toFixed(3)})`);
  }
}

console.log('\nALL v2 ULTRA-LOW-LATENCY DSP, WORKLET, IR, AND PWA CHECKS PASSED!');
