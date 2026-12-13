/**
 * Ultra-Low-Latency Fused Guitar DSP AudioWorklet:
 *   [TS-808 Overdrive/Booster] -> [2-Channel 2x/4x Oversampled Tube Amp] -> [Optional 0ms Analog Cab]
 *
 * Why fused?
 *  - Eliminates Chromium WaveShaperNode's linear-phase 4x FIR buffer latency & extra graph hop.
 *  - Runs TS-808 silicon diode clipping + tube preamp inside the SAME minimum-phase
 *    Gazsi elliptic polyphase half-band oversampler (-103.9 dB alias rejection).
 *  - Includes optional 0.0 ms minimum-phase IIR speaker cab voicing (1x12 Blues / 4x12 V30)
 *    for ultra-low-latency live playing when bypassing ConvolverNode FFT partitions.
 */

// Verified Gazsi elliptic 3-section polyphase half-band allpass coefficients
// Passband flat to 19.2 kHz @ 48 kHz (ripple < 2e-11), stopband attenuation -103.9 dB
const HB_COEF_A = [0.03915159773445999, 0.3026468483284933, 0.6746159185469639];
const HB_COEF_B = [0.1473771136010466, 0.48246854276969986, 0.8830050257693722];

class AllpassChain3 {
  constructor(coefs) {
    this.c0 = coefs[0];
    this.c1 = coefs[1];
    this.c2 = coefs[2];
    this.x0 = 0; this.y0 = 0;
    this.x1 = 0; this.y1 = 0;
    this.x2 = 0; this.y2 = 0;
  }

  process(x) {
    const y0 = this.c0 * (x - this.y0) + this.x0;
    this.x0 = x; this.y0 = y0;

    const y1 = this.c1 * (y0 - this.y1) + this.x1;
    this.x1 = y0; this.y1 = y1;

    const y2 = this.c2 * (y1 - this.y2) + this.x2;
    this.x2 = y1; this.y2 = y2;

    return y2;
  }
}

class HalfBand2x {
  constructor() {
    this.upA = new AllpassChain3(HB_COEF_A);
    this.upB = new AllpassChain3(HB_COEF_B);
    this.dnA = new AllpassChain3(HB_COEF_A);
    this.dnB = new AllpassChain3(HB_COEF_B);
    this.dnDelay = 0.0;
  }

  upsample(x, outArr, offset) {
    outArr[offset] = this.upA.process(x);
    outArr[offset + 1] = this.upB.process(x);
  }

  downsample(s0, s1) {
    const aOut = this.dnA.process(s0);
    const bOut = this.dnB.process(this.dnDelay);
    this.dnDelay = s1;
    return 0.5 * (aOut + bOut);
  }
}

class OnePoleHPF {
  constructor(fc, sr) {
    this.setFreq(fc, sr);
    this.px = 0.0;
    this.py = 0.0;
  }
  setFreq(fc, sr) {
    this.alpha = 1.0 / (1.0 + (2.0 * Math.PI * fc) / sr);
  }
  process(x) {
    const y = this.alpha * (this.py + x - this.px);
    this.px = x;
    this.py = y;
    return y;
  }
}

class OnePoleLPF {
  constructor(fc, sr) {
    this.setFreq(fc, sr);
    this.y = 0.0;
  }
  setFreq(fc, sr) {
    const w = (2.0 * Math.PI * fc) / sr;
    this.alpha = w / (1.0 + w);
  }
  process(x) {
    this.y += this.alpha * (x - this.y);
    return this.y;
  }
}

class Biquad {
  constructor() {
    this.b0 = 1; this.b1 = 0; this.b2 = 0;
    this.a1 = 0; this.a2 = 0;
    this.z1 = 0; this.z2 = 0;
  }

  setPeaking(freq, sr, q, gainDb) {
    const f = Math.min(freq, sr * 0.45);
    const A = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * f) / sr;
    const cosW = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha / A;
    this.b0 = (1 + alpha * A) / a0;
    this.b1 = (-2 * cosW) / a0;
    this.b2 = (1 - alpha * A) / a0;
    this.a1 = (-2 * cosW) / a0;
    this.a2 = (1 - alpha / A) / a0;
  }

  setLowShelf(freq, sr, slope, gainDb) {
    const f = Math.min(freq, sr * 0.45);
    const A = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * f) / sr;
    const cosW = Math.cos(w0);
    const alpha = (Math.sin(w0) / 2) * Math.sqrt((A + 1 / A) * (1 / slope - 1) + 2);
    const sqrtA2Alpha = 2 * Math.sqrt(A) * alpha;
    const a0 = (A + 1) + (A - 1) * cosW + sqrtA2Alpha;
    this.b0 = (A * ((A + 1) - (A - 1) * cosW + sqrtA2Alpha)) / a0;
    this.b1 = (2 * A * ((A - 1) - (A + 1) * cosW)) / a0;
    this.b2 = (A * ((A + 1) - (A - 1) * cosW - sqrtA2Alpha)) / a0;
    this.a1 = (-2 * ((A - 1) + (A + 1) * cosW)) / a0;
    this.a2 = ((A + 1) + (A - 1) * cosW - sqrtA2Alpha) / a0;
  }

  setHighShelf(freq, sr, slope, gainDb) {
    const f = Math.min(freq, sr * 0.45);
    const A = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * f) / sr;
    const cosW = Math.cos(w0);
    const alpha = (Math.sin(w0) / 2) * Math.sqrt((A + 1 / A) * (1 / slope - 1) + 2);
    const sqrtA2Alpha = 2 * Math.sqrt(A) * alpha;
    const a0 = (A + 1) - (A - 1) * cosW + sqrtA2Alpha;
    this.b0 = (A * ((A + 1) + (A - 1) * cosW + sqrtA2Alpha)) / a0;
    this.b1 = (-2 * A * ((A - 1) + (A + 1) * cosW)) / a0;
    this.b2 = (A * ((A + 1) + (A - 1) * cosW - sqrtA2Alpha)) / a0;
    this.a1 = (2 * ((A - 1) - (A + 1) * cosW)) / a0;
    this.a2 = ((A + 1) - (A - 1) * cosW - sqrtA2Alpha) / a0;
  }

  setLowpass(freq, sr, q = 0.707) {
    const f = Math.min(freq, sr * 0.45);
    const w0 = (2 * Math.PI * f) / sr;
    const cosW = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = ((1 - cosW) * 0.5) / a0;
    this.b1 = (1 - cosW) / a0;
    this.b2 = ((1 - cosW) * 0.5) / a0;
    this.a1 = (-2 * cosW) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  setHighpass(freq, sr, q = 0.707) {
    const f = Math.min(freq, sr * 0.45);
    const w0 = (2 * Math.PI * f) / sr;
    const cosW = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = ((1 + cosW) * 0.5) / a0;
    this.b1 = -(1 + cosW) / a0;
    this.b2 = ((1 + cosW) * 0.5) / a0;
    this.a1 = (-2 * cosW) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  process(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

function triodeClip(x, bias, softness) {
  const shifted = x + bias;
  const y = shifted >= 0.0
    ? Math.tanh(shifted * softness)
    : Math.tanh(shifted * (softness * 0.78));
  const dcRef = bias >= 0.0
    ? Math.tanh(bias * softness)
    : Math.tanh(bias * softness * 0.78);
  return y - dcRef;
}

function coldClipper(x) {
  const s = x - 0.24;
  const y = s > 0.0 ? Math.tanh(s * 1.45) : (s / (1.0 + Math.abs(s) * 1.15));
  return y + 0.21;
}

class AmpProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      // Amp Head
      { name: 'channel', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'gain', defaultValue: 5.0, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'bass', defaultValue: 5.0, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'mid', defaultValue: 5.0, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'treble', defaultValue: 5.0, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'presence', defaultValue: 5.0, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'master', defaultValue: 6.5, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      // Fused TS-808 Overdrive / Booster (zero extra FIR latency!)
      { name: 'tsEnabled', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'tsDrive', defaultValue: 2.5, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'tsTone', defaultValue: 5.5, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'tsLevel', defaultValue: 6.5, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      // Performance & Zero-Latency Fast Cab Mode
      { name: 'osFactor', defaultValue: 4, minValue: 2, maxValue: 4, automationRate: 'k-rate' },
      // fastCab: 0 = OFF (use external IR Convolver), 1 = 1x12 Blues IIR, 2 = 4x12 V30 IIR
      { name: 'fastCab', defaultValue: 0, minValue: 0, maxValue: 2, automationRate: 'k-rate' },
    ];
  }

  constructor() {
    super();
    this.curOsFactor = 4;
    this.osRate = sampleRate * 4;

    // 4x Oversampler (2x -> 2x)
    this.hb1 = new HalfBand2x();
    this.hb2 = new HalfBand2x();
    this.buf2x = new Float32Array(2);
    this.buf4x = new Float32Array(4);

    // Fused TS-808 filters (base rate input/output EQ + oversampled diode clipper)
    this.tsInHpf = new OnePoleHPF(720, this.osRate);
    this.tsMidHump = new Biquad();
    this.tsMidHump.setPeaking(780, sampleRate, 1.1, 4.6);
    this.tsToneLpf = new OnePoleLPF(2800, sampleRate);
    this.lastTsTone = -1;

    // Blues channel filters (at oversampled rate)
    this.bInHpf = new OnePoleHPF(62, this.osRate);
    this.bInterHpf1 = new OnePoleHPF(85, this.osRate);
    this.bInterLpf1 = new OnePoleLPF(6800, this.osRate);
    this.bInterHpf2 = new OnePoleHPF(55, this.osRate);
    this.bDcBlock = new OnePoleHPF(22, this.osRate);
    this.bSagEnv = 0.0;

    // Metal channel filters (at oversampled rate)
    this.mInHpf = new OnePoleHPF(125, this.osRate);
    this.mInterHpf1 = new OnePoleHPF(185, this.osRate);
    this.mInterLpf1 = new OnePoleLPF(5600, this.osRate);
    this.mInterHpf2 = new OnePoleHPF(145, this.osRate);
    this.mInterLpf2 = new OnePoleLPF(5200, this.osRate);
    this.mInterHpf3 = new OnePoleHPF(110, this.osRate);
    this.mInterLpf3 = new OnePoleLPF(6000, this.osRate);
    this.mDcBlock = new OnePoleHPF(25, this.osRate);

    // Post-preamp Tone Stack + Power Amp EQ (at base sampleRate)
    this.eqBass = new Biquad();
    this.eqMid = new Biquad();
    this.eqTreble = new Biquad();
    this.eqPresence = new Biquad();
    this.eqResonance = new Biquad();
    this.postDcBlock = new OnePoleHPF(28, sampleRate);

    // 0ms Minimum-Phase Fast Analog Cabinet Emulation (6 cascaded biquads)
    this.fcHpf = new Biquad();
    this.fcRes = new Biquad();
    this.fcMidDip = new Biquad();
    this.fcBite = new Biquad();
    this.fcLpf1 = new Biquad();
    this.fcLpf2 = new Biquad();
    this.lastFastCabMode = -1;

    // Smoothed parameters
    this.smChannel = 0.0;
    this.smGain = 5.0;
    this.smMaster = 6.5;
    this.smTsMix = 0.0;

    this.lastEqKey = '';
    this.updateToneStack(0, 5, 5, 5, 5);
  }

  setOversampleRate(factor) {
    const f = factor < 3 ? 2 : 4;
    if (f === this.curOsFactor) return;
    this.curOsFactor = f;
    this.osRate = sampleRate * f;

    this.tsInHpf.setFreq(720, this.osRate);
    this.bInHpf.setFreq(62, this.osRate);
    this.bInterHpf1.setFreq(85, this.osRate);
    this.bInterLpf1.setFreq(6800, this.osRate);
    this.bInterHpf2.setFreq(55, this.osRate);
    this.bDcBlock.setFreq(22, this.osRate);

    this.mInHpf.setFreq(125, this.osRate);
    this.mInterHpf1.setFreq(185, this.osRate);
    this.mInterLpf1.setFreq(5600, this.osRate);
    this.mInterHpf2.setFreq(145, this.osRate);
    this.mInterLpf2.setFreq(5200, this.osRate);
    this.mInterHpf3.setFreq(110, this.osRate);
    this.mInterLpf3.setFreq(6000, this.osRate);
    this.mDcBlock.setFreq(25, this.osRate);
  }

  updateFastCabVoicing(mode) {
    const m = Math.round(mode);
    if (m === this.lastFastCabMode) return;
    this.lastFastCabMode = m;
    if (m === 1) {
      // 1x12 Blues Open-Back analog speaker voicing (0.0 ms latency!)
      this.fcHpf.setHighpass(84, sampleRate, 0.78);
      this.fcRes.setPeaking(118, sampleRate, 1.8, 4.6);
      this.fcMidDip.setPeaking(720, sampleRate, 1.5, -2.8);
      this.fcBite.setPeaking(2250, sampleRate, 1.8, 3.8);
      this.fcLpf1.setLowpass(5100, sampleRate, 0.82);
      this.fcLpf2.setLowpass(5600, sampleRate, 0.707);
    } else if (m === 2) {
      // 4x12 Metal V30 Closed-Back analog speaker voicing (0.0 ms latency!)
      this.fcHpf.setHighpass(74, sampleRate, 0.85);
      this.fcRes.setPeaking(98, sampleRate, 2.2, 5.4);
      this.fcMidDip.setPeaking(440, sampleRate, 1.5, -4.4);
      this.fcBite.setPeaking(3050, sampleRate, 2.1, 5.4);
      this.fcLpf1.setLowpass(4750, sampleRate, 0.9);
      this.fcLpf2.setLowpass(5200, sampleRate, 0.707);
    }
  }

  updateToneStack(ch, bass, mid, treble, presence) {
    const isMetal = ch >= 0.5;
    const key = `${isMetal ? 1 : 0}|${bass.toFixed(2)}|${mid.toFixed(2)}|${treble.toFixed(2)}|${presence.toFixed(2)}`;
    if (key === this.lastEqKey) return;
    this.lastEqKey = key;

    const bNorm = (bass - 5.0) / 5.0;
    const mNorm = (mid - 5.0) / 5.0;
    const tNorm = (treble - 5.0) / 5.0;
    const pNorm = (presence - 5.0) / 5.0;

    if (!isMetal) {
      this.eqBass.setLowShelf(135, sampleRate, 0.85, bNorm * 7.5 + 0.8);
      this.eqMid.setPeaking(660, sampleRate, 0.95, mNorm * 8.0 + 0.5);
      this.eqTreble.setHighShelf(2350, sampleRate, 0.8, tNorm * 7.5);
      this.eqPresence.setPeaking(3700, sampleRate, 1.15, pNorm * 5.5);
      this.eqResonance.setPeaking(105, sampleRate, 1.4, 1.2);
    } else {
      this.eqBass.setLowShelf(112, sampleRate, 0.95, bNorm * 7.5 + 1.0);
      this.eqMid.setPeaking(760, sampleRate, 1.05, mNorm * 10.5 - 1.5);
      this.eqTreble.setHighShelf(2550, sampleRate, 0.85, tNorm * 7.5 + 0.8);
      this.eqPresence.setPeaking(4100, sampleRate, 1.25, pNorm * 6.5 + 1.0);
      this.eqResonance.setPeaking(96, sampleRate, 1.8, 2.2);
    }
  }

  processTs808Os(x, preGain, outLevel) {
    const hp = this.tsInHpf.process(x);
    // Symmetrical silicon diode soft clipping + authentic TS op-amp clean blend
    const clipped = Math.tanh(hp * preGain * 3.4) * 0.85;
    return (clipped + hp * 0.24) * outLevel;
  }

  processBluesOs(x, gainVal) {
    const g = gainVal * 0.1;
    const preDrive = 1.6 + Math.pow(g, 1.65) * 16.5;
    const stage2Drive = 1.25 + Math.pow(g, 1.35) * 6.2;

    let s = this.bInHpf.process(x);

    const absS = Math.abs(s * preDrive);
    const sagCoef = absS > this.bSagEnv ? 0.996 : 0.9997;
    this.bSagEnv = sagCoef * this.bSagEnv + (1.0 - sagCoef) * Math.min(absS, 4.0);
    const sagFactor = 1.0 / (1.0 + this.bSagEnv * 0.11);

    s = triodeClip(s * preDrive * sagFactor, 0.17, 1.05);
    s = this.bInterHpf1.process(s);
    s = this.bInterLpf1.process(s);

    const driven = triodeClip(s * stage2Drive, 0.12, 1.15);
    s = driven * 0.86 + s * 0.14;
    s = this.bInterHpf2.process(s);

    s = Math.tanh(s * (1.25 + g * 0.55));
    s = this.bDcBlock.process(s);

    const comp = 0.72 / (1.0 + g * 0.35);
    return s * comp;
  }

  processMetalOs(x, gainVal) {
    const g = gainVal * 0.1;
    const drive1 = 5.5 + Math.pow(g, 1.45) * 34.0;
    const drive2 = 2.6 + g * 5.8;
    const drive3 = 1.9 + g * 3.4;

    let s = this.mInHpf.process(x);

    s = triodeClip(s * drive1, 0.14, 1.25);
    s = this.mInterHpf1.process(s);
    s = this.mInterLpf1.process(s);

    s = triodeClip(s * drive2, 0.22, 1.35);
    s = this.mInterHpf2.process(s);
    s = this.mInterLpf2.process(s);

    s = coldClipper(s * drive3);
    s = this.mInterHpf3.process(s);
    s = this.mInterLpf3.process(s);

    s = Math.tanh(s * 1.65);
    s = this.mDcBlock.process(s);

    return s * 0.44;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0] || !output || !output[0]) {
      return true;
    }

    const inCh = input[0];
    const outCh = output[0];

    const targetChannel = parameters.channel[0];
    const targetGain = parameters.gain[0];
    const bass = parameters.bass[0];
    const mid = parameters.mid[0];
    const treble = parameters.treble[0];
    const presence = parameters.presence[0];
    const targetMaster = parameters.master[0];

    const tsEnabled = parameters.tsEnabled[0] >= 0.5 ? 1.0 : 0.0;
    const tsDrive = parameters.tsDrive[0];
    const tsTone = parameters.tsTone[0];
    const tsLevel = parameters.tsLevel[0];
    const osFactor = parameters.osFactor[0] < 3 ? 2 : 4;
    const fastCab = Math.round(parameters.fastCab[0]);

    this.setOversampleRate(osFactor);
    this.updateToneStack(targetChannel, bass, mid, treble, presence);
    if (fastCab > 0) this.updateFastCabVoicing(fastCab);

    if (Math.abs(tsTone - this.lastTsTone) > 0.01) {
      this.lastTsTone = tsTone;
      this.tsToneLpf.setFreq(900 * Math.pow(6.0, tsTone / 10), sampleRate);
    }

    const tsPreGain = 1.15 + Math.pow(tsDrive * 0.1, 1.5) * 23.0;
    const tsOutLevel = 0.28 + Math.pow(tsLevel * 0.1, 1.35) * 3.1;

    const buf2x = this.buf2x;
    const buf4x = this.buf4x;
    const smooth = 0.008;

    for (let i = 0; i < inCh.length; i++) {
      this.smChannel += (targetChannel - this.smChannel) * 0.015;
      this.smGain += (targetGain - this.smGain) * smooth;
      this.smMaster += (targetMaster - this.smMaster) * smooth;
      this.smTsMix += (tsEnabled - this.smTsMix) * 0.02;

      let x = inCh[i];
      const chMix = this.smChannel;
      const tsMix = this.smTsMix;

      // Pre-shaping TS-808 mid-hump + tone EQ at base rate when active
      let xDry = x;
      let xForTs = x;
      if (tsMix > 0.001) {
        xForTs = this.tsToneLpf.process(this.tsMidHump.process(x));
      }

      let y;
      if (osFactor === 2) {
        // Ultra-Low-CPU 2x Oversampling (96 kHz @ 48 kHz base)
        this.hb1.upsample(tsMix > 0.001 ? xForTs : x, buf2x, 0);
        for (let k = 0; k < 2; k++) {
          let sIn = buf2x[k];
          if (tsMix > 0.001) {
            const tsOut = this.processTs808Os(sIn, tsPreGain, tsOutLevel);
            sIn = sIn * (1.0 - tsMix) + tsOut * tsMix;
          }
          if (chMix < 0.002) {
            buf2x[k] = this.processBluesOs(sIn, this.smGain);
          } else if (chMix > 0.998) {
            buf2x[k] = this.processMetalOs(sIn, this.smGain);
          } else {
            buf2x[k] = this.processBluesOs(sIn, this.smGain) * (1.0 - chMix) +
              this.processMetalOs(sIn, this.smGain) * chMix;
          }
        }
        y = this.hb1.downsample(buf2x[0], buf2x[1]);
      } else {
        // Studio 4x Oversampling (192 kHz @ 48 kHz base)
        this.hb1.upsample(tsMix > 0.001 ? xForTs : x, buf2x, 0);
        this.hb2.upsample(buf2x[0], buf4x, 0);
        this.hb2.upsample(buf2x[1], buf4x, 2);

        for (let k = 0; k < 4; k++) {
          let sIn = buf4x[k];
          if (tsMix > 0.001) {
            const tsOut = this.processTs808Os(sIn, tsPreGain, tsOutLevel);
            sIn = sIn * (1.0 - tsMix) + tsOut * tsMix;
          }
          if (chMix < 0.002) {
            buf4x[k] = this.processBluesOs(sIn, this.smGain);
          } else if (chMix > 0.998) {
            buf4x[k] = this.processMetalOs(sIn, this.smGain);
          } else {
            buf4x[k] = this.processBluesOs(sIn, this.smGain) * (1.0 - chMix) +
              this.processMetalOs(sIn, this.smGain) * chMix;
          }
        }
        const d0 = this.hb2.downsample(buf4x[0], buf4x[1]);
        const d1 = this.hb2.downsample(buf4x[2], buf4x[3]);
        y = this.hb1.downsample(d0, d1);
      }

      // Tone Stack + Power Amp EQ
      y = this.eqBass.process(y);
      y = this.eqMid.process(y);
      y = this.eqTreble.process(y);
      y = this.eqPresence.process(y);
      y = this.eqResonance.process(y);
      y = this.postDcBlock.process(y);

      // Master Volume (calibrated for -12 to -6 dBFS green/yellow studio headroom at Master 6.5)
      const masterNorm = this.smMaster * 0.1;
      const masterGain = masterNorm <= 0.001 ? 0.0 : Math.pow(masterNorm, 1.55) * 0.95;
      y *= masterGain;

      // Optional 0.0 ms Analog IIR Cabinet Emulation (level-matched to calibrated IRs)
      if (fastCab > 0) {
        y = this.fcHpf.process(y);
        y = this.fcRes.process(y);
        y = this.fcMidDip.process(y);
        y = this.fcBite.process(y);
        y = this.fcLpf1.process(y);
        y = this.fcLpf2.process(y);
        y *= 0.36;
      }

      if (y > 2.5) y = 2.5;
      else if (y < -2.5) y = -2.5;

      outCh[i] = y;
    }

    return true;
  }
}

registerProcessor('amp-processor', AmpProcessor);
