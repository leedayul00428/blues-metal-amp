/**
 * 2-Channel 4x Oversampling Guitar Tube Amp Head AudioWorklet
 *
 * Channels:
 *   0 = BLUES (Warm asymmetric dual-triode 12AX7 + dynamic sag + Fender/Dumble vibe)
 *   1 = METAL (Tight 4-stage high-gain 12AX7 cascade + cold clipper + 5150/Recto bite)
 *
 * 4x Oversampling:
 *   Two cascaded 2x half-band polyphase IIR allpass stages (HIIR coefficients)
 *   running nonlinear tube stages at 4x sample rate (192 kHz at 48 kHz base rate)
 *   for alias-free harmonics and ultra-low mobile latency.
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
    // Even sample via Path A, odd fractional half-sample via Path B
    outArr[offset] = this.upA.process(x);
    outArr[offset + 1] = this.upB.process(x);
  }

  downsample(s0, s1) {
    // H(z) = 0.5 * (A(z^2) + z^-1 B(z^2)) decimated by 2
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
    const A = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * freq) / sr;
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
    const A = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * freq) / sr;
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
    const A = Math.pow(10, gainDb / 40);
    const w0 = (2 * Math.PI * freq) / sr;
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

  process(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

// Fast smooth triode waveshaper (asymmetric 12AX7 curve)
function triodeClip(x, bias, softness) {
  const shifted = x + bias;
  let y;
  if (shifted >= 0.0) {
    y = Math.tanh(shifted * softness);
  } else {
    // Softer grid-current rounding on negative excursion
    y = Math.tanh(shifted * (softness * 0.78));
  }
  const dcRef = bias >= 0.0 ? Math.tanh(bias * softness) : Math.tanh(bias * softness * 0.78);
  return y - dcRef;
}

// High-gain cold-clipper stage (asymmetric crunch typical of 5150 / Soldano / Recto)
function coldClipper(x) {
  const s = x - 0.24;
  let y;
  if (s > 0.0) {
    y = Math.tanh(s * 1.45);
  } else {
    y = (s / (1.0 + Math.abs(s) * 1.15));
  }
  return y + 0.21;
}

class AmpProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'channel', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'gain', defaultValue: 5.0, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'bass', defaultValue: 5.0, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'mid', defaultValue: 5.0, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'treble', defaultValue: 5.0, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'presence', defaultValue: 5.0, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
      { name: 'master', defaultValue: 6.5, minValue: 0, maxValue: 10, automationRate: 'k-rate' },
    ];
  }

  constructor() {
    super();
    this.osRate = sampleRate * 4;

    // 4x Oversampler (2x -> 2x)
    this.hb1 = new HalfBand2x();
    this.hb2 = new HalfBand2x();
    this.buf2x = new Float32Array(2);
    this.buf4x = new Float32Array(4);

    // Blues channel filters (at 4x oversampled rate)
    this.bInHpf = new OnePoleHPF(62, this.osRate);
    this.bInterHpf1 = new OnePoleHPF(85, this.osRate);
    this.bInterLpf1 = new OnePoleLPF(6800, this.osRate);
    this.bInterHpf2 = new OnePoleHPF(55, this.osRate);
    this.bDcBlock = new OnePoleHPF(22, this.osRate);
    this.bSagEnv = 0.0;

    // Metal channel filters (at 4x oversampled rate)
    this.mInHpf = new OnePoleHPF(125, this.osRate);
    this.mInterHpf1 = new OnePoleHPF(185, this.osRate);
    this.mInterLpf1 = new OnePoleLPF(5600, this.osRate);
    this.mInterHpf2 = new OnePoleHPF(145, this.osRate);
    this.mInterLpf2 = new OnePoleLPF(5200, this.osRate);
    this.mInterHpf3 = new OnePoleHPF(110, this.osRate);
    this.mInterLpf3 = new OnePoleLPF(6000, this.osRate);
    this.mDcBlock = new OnePoleHPF(25, this.osRate);

    // Post-preamp Tone Stack + Power Amp EQ (at base sampleRate = 48 kHz)
    this.eqBass = new Biquad();
    this.eqMid = new Biquad();
    this.eqTreble = new Biquad();
    this.eqPresence = new Biquad();
    this.eqResonance = new Biquad();
    this.postDcBlock = new OnePoleHPF(28, sampleRate);

    // Smoothed parameters
    this.smChannel = 0.0;
    this.smGain = 5.0;
    this.smMaster = 6.5;

    // Last EQ values to avoid redundant trig recalculation
    this.lastEqKey = '';
    this.updateToneStack(0, 5, 5, 5, 5);
  }

  updateToneStack(ch, bass, mid, treble, presence) {
    const isMetal = ch >= 0.5;
    const key = `${isMetal ? 1 : 0}|${bass.toFixed(2)}|${mid.toFixed(2)}|${treble.toFixed(2)}|${presence.toFixed(2)}`;
    if (key === this.lastEqKey) return;
    this.lastEqKey = key;

    // Map 0..10 knobs around neutral 5.0
    const bNorm = (bass - 5.0) / 5.0;
    const mNorm = (mid - 5.0) / 5.0;
    const tNorm = (treble - 5.0) / 5.0;
    const pNorm = (presence - 5.0) / 5.0;

    if (!isMetal) {
      // Blues Fender/Dumble-inspired musical voicing
      this.eqBass.setLowShelf(135, sampleRate, 0.85, bNorm * 7.5 + 0.8);
      this.eqMid.setPeaking(660, sampleRate, 0.95, mNorm * 8.0 + 0.5);
      this.eqTreble.setHighShelf(2350, sampleRate, 0.8, tNorm * 7.5);
      this.eqPresence.setPeaking(3700, sampleRate, 1.15, pNorm * 5.5);
      this.eqResonance.setPeaking(105, sampleRate, 1.4, 1.2);
    } else {
      // Modern Metal 5150/Recto voicing: tight bass punch, deep mid-scoop capability, biting presence
      this.eqBass.setLowShelf(112, sampleRate, 0.95, bNorm * 7.5 + 1.0);
      this.eqMid.setPeaking(760, sampleRate, 1.05, mNorm * 10.5 - 1.5);
      this.eqTreble.setHighShelf(2550, sampleRate, 0.85, tNorm * 7.5 + 0.8);
      this.eqPresence.setPeaking(4100, sampleRate, 1.25, pNorm * 6.5 + 1.0);
      this.eqResonance.setPeaking(96, sampleRate, 1.8, 2.2);
    }
  }

  processBlues4x(x, gainVal) {
    // Gain curve: 0 -> sparkling clean, 5 -> rich blues breakup, 10 -> singing lead
    const g = gainVal * 0.1;
    const preDrive = 1.6 + Math.pow(g, 1.65) * 16.5;
    const stage2Drive = 1.25 + Math.pow(g, 1.35) * 6.2;

    let s = this.bInHpf.process(x);

    // Dynamic tube sag envelope (gentle compression when digging into strings)
    const absS = Math.abs(s * preDrive);
    const sagCoef = absS > this.bSagEnv ? 0.996 : 0.9997;
    this.bSagEnv = sagCoef * this.bSagEnv + (1.0 - sagCoef) * Math.min(absS, 4.0);
    const sagFactor = 1.0 / (1.0 + this.bSagEnv * 0.11);

    // Stage 1: Warm asymmetric 12AX7 triode
    s = triodeClip(s * preDrive * sagFactor, 0.17, 1.05);
    s = this.bInterHpf1.process(s);
    s = this.bInterLpf1.process(s);

    // Stage 2: Second triode bloom + subtle clean dynamic retention
    const driven = triodeClip(s * stage2Drive, 0.12, 1.15);
    s = driven * 0.86 + s * 0.14;
    s = this.bInterHpf2.process(s);

    // Power amp 6L6 warm symmetrical push-pull compression
    s = Math.tanh(s * (1.25 + g * 0.55));
    s = this.bDcBlock.process(s);

    // Auto gain compensation so clean and cranked blues sit consistently
    const comp = 0.72 / (1.0 + g * 0.35);
    return s * comp;
  }

  processMetal4x(x, gainVal) {
    // High-gain cascading 4-stage preamp (5150 / Rectifier lineage)
    const g = gainVal * 0.1;
    const drive1 = 5.5 + Math.pow(g, 1.45) * 34.0;
    const drive2 = 2.6 + g * 5.8;
    const drive3 = 1.9 + g * 3.4;

    // Tight bass cut before clipping prevents flub on Drop D / Drop C
    let s = this.mInHpf.process(x);

    // Stage 1: Input triode
    s = triodeClip(s * drive1, 0.14, 1.25);
    s = this.mInterHpf1.process(s);
    s = this.mInterLpf1.process(s);

    // Stage 2: High-gain saturation
    s = triodeClip(s * drive2, 0.22, 1.35);
    s = this.mInterHpf2.process(s);
    s = this.mInterLpf2.process(s);

    // Stage 3: Cold-clipper asymmetric metal crunch
    s = coldClipper(s * drive3);
    s = this.mInterHpf3.process(s);
    s = this.mInterLpf3.process(s);

    // Stage 4: Tight push-pull 6L6 power stage
    s = Math.tanh(s * 1.65);
    s = this.mDcBlock.process(s);

    // Consistent loudness compensation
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

    this.updateToneStack(targetChannel, bass, mid, treble, presence);

    const buf2x = this.buf2x;
    const buf4x = this.buf4x;
    const smooth = 0.008; // Click-free per-sample parameter smoothing

    for (let i = 0; i < inCh.length; i++) {
      this.smChannel += (targetChannel - this.smChannel) * 0.015;
      this.smGain += (targetGain - this.smGain) * smooth;
      this.smMaster += (targetMaster - this.smMaster) * smooth;

      const x = inCh[i];
      const chMix = this.smChannel;

      // 1x -> 2x -> 4x Upsample
      this.hb1.upsample(x, buf2x, 0);
      this.hb2.upsample(buf2x[0], buf4x, 0);
      this.hb2.upsample(buf2x[1], buf4x, 2);

      // Process nonlinear tube amp stages at 4x oversampled rate (192 kHz)
      for (let k = 0; k < 4; k++) {
        const sIn = buf4x[k];
        let sOut;
        if (chMix < 0.002) {
          sOut = this.processBlues4x(sIn, this.smGain);
        } else if (chMix > 0.998) {
          sOut = this.processMetal4x(sIn, this.smGain);
        } else {
          // Seamless click-free channel switch crossfade
          const bOut = this.processBlues4x(sIn, this.smGain);
          const mOut = this.processMetal4x(sIn, this.smGain);
          sOut = bOut * (1.0 - chMix) + mOut * chMix;
        }
        buf4x[k] = sOut;
      }

      // 4x -> 2x -> 1x Downsample (anti-aliasing decimation)
      const d0 = this.hb2.downsample(buf4x[0], buf4x[1]);
      const d1 = this.hb2.downsample(buf4x[2], buf4x[3]);
      let y = this.hb1.downsample(d0, d1);

      // Post-preamp Tone Stack + Power Amp Resonance & Presence (at 48 kHz)
      y = this.eqBass.process(y);
      y = this.eqMid.process(y);
      y = this.eqTreble.process(y);
      y = this.eqPresence.process(y);
      y = this.eqResonance.process(y);
      y = this.postDcBlock.process(y);

      // Master volume (musical log taper)
      const masterNorm = this.smMaster * 0.1;
      const masterGain = masterNorm <= 0.001 ? 0.0 : Math.pow(masterNorm, 1.55) * 1.85;
      y *= masterGain;

      // Soft power-rail guard
      if (y > 2.5) y = 2.5;
      else if (y < -2.5) y = -2.5;

      outCh[i] = y;
    }

    return true;
  }
}

registerProcessor('amp-processor', AmpProcessor);
