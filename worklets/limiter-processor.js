/**
 * Stereo Brickwall Output Limiter & Safety Peak Meter AudioWorklet
 *
 * Guarantees hard ceiling at -0.3 dBFS (0.966) with fast transparent gain
 * reduction so hot transients, cable plugs, or high-gain bursts never clip
 * or hurt ears on headphones.
 */

class BrickwallLimiterProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'ceiling', defaultValue: 0.966, minValue: 0.1, maxValue: 0.99, automationRate: 'k-rate' },
      { name: 'releaseMs', defaultValue: 55, minValue: 10, maxValue: 300, automationRate: 'k-rate' },
    ];
  }

  constructor() {
    super();
    this.gain = 1.0;
    this.meterCounter = 0;
    this.meterInterval = Math.max(1, Math.round(sampleRate / 28));
    this.peakL = 0.0;
    this.peakR = 0.0;
    this.minGain = 1.0;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !output || !output[0]) return true;

    const inL = input[0];
    const inR = input.length > 1 && input[1] ? input[1] : input[0];
    const outL = output[0];
    const outR = output.length > 1 && output[1] ? output[1] : null;

    if (!inL) return true;

    const ceiling = parameters.ceiling[0];
    const releaseMs = parameters.releaseMs[0];
    const releaseCoef = Math.exp(-1.0 / Math.max(1.0, (releaseMs * 0.001) * sampleRate));
    const kneeStart = ceiling * 0.88;

    let gain = this.gain;
    let peakL = this.peakL;
    let peakR = this.peakR;
    let minGain = this.minGain;

    for (let i = 0; i < inL.length; i++) {
      const sL = inL[i];
      const sR = inR[i];
      const absMax = Math.max(Math.abs(sL), Math.abs(sR));

      // Instant attack peak detector
      let targetGain = 1.0;
      if (absMax > ceiling) {
        targetGain = ceiling / absMax;
      }

      if (targetGain < gain) {
        gain = targetGain; // Zero-latency brickwall catch
      } else {
        gain = releaseCoef * gain + (1.0 - releaseCoef) * targetGain;
      }

      if (gain < minGain) minGain = gain;

      let yL = sL * gain;
      let yR = sR * gain;

      // Smooth soft-knee safety polish between kneeStart and ceiling
      if (Math.abs(yL) > kneeStart) {
        const sign = yL >= 0 ? 1 : -1;
        const over = (Math.abs(yL) - kneeStart) / (ceiling - kneeStart);
        yL = sign * (kneeStart + (ceiling - kneeStart) * Math.tanh(over));
      }
      if (Math.abs(yR) > kneeStart) {
        const sign = yR >= 0 ? 1 : -1;
        const over = (Math.abs(yR) - kneeStart) / (ceiling - kneeStart);
        yR = sign * (kneeStart + (ceiling - kneeStart) * Math.tanh(over));
      }

      // Absolute hard brickwall safety clamp
      if (yL > ceiling) yL = ceiling;
      else if (yL < -ceiling) yL = -ceiling;
      if (yR > ceiling) yR = ceiling;
      else if (yR < -ceiling) yR = -ceiling;

      outL[i] = yL;
      if (outR) outR[i] = yR;

      const aL = Math.abs(yL);
      const aR = Math.abs(yR);
      if (aL > peakL) peakL = aL;
      if (aR > peakR) peakR = aR;
    }

    this.gain = gain;
    this.peakL = peakL;
    this.peakR = peakR;
    this.minGain = minGain;

    this.meterCounter += inL.length;
    if (this.meterCounter >= this.meterInterval) {
      this.meterCounter = 0;
      const dbL = 20.0 * Math.log10(Math.max(this.peakL, 1e-5));
      const dbR = 20.0 * Math.log10(Math.max(this.peakR, 1e-5));
      const grDb = 20.0 * Math.log10(Math.max(this.minGain, 1e-4));
      this.port.postMessage({
        dbL,
        dbR,
        grDb,
        limiting: grDb < -0.4,
      });
      this.peakL = 0.0;
      this.peakR = 0.0;
      this.minGain = 1.0;
    }

    return true;
  }
}

registerProcessor('limiter-processor', BrickwallLimiterProcessor);
