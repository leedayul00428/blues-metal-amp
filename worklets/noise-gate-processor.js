/**
 * AudioWorklet Noise Gate Processor
 * Tight guitar-oriented gate with sidechain HPF, hysteresis, hold timer,
 * and smooth click-free attack/release envelope.
 */

class NoiseGateProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'enabled', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'threshold', defaultValue: -50, minValue: -80, maxValue: -15, automationRate: 'k-rate' },
      { name: 'release', defaultValue: 60, minValue: 15, maxValue: 400, automationRate: 'k-rate' },
      { name: 'attack', defaultValue: 1.5, minValue: 0.5, maxValue: 20, automationRate: 'k-rate' },
      { name: 'hold', defaultValue: 22, minValue: 5, maxValue: 120, automationRate: 'k-rate' },
    ];
  }

  constructor() {
    super();
    this.env = 0.0;
    this.gain = 1.0;
    this.isOpen = true;
    this.holdCounter = 0;

    // 1-pole sidechain HPF (~115 Hz) so 50/60Hz mains hum doesn't chatter the gate
    this.hpPrevX = 0.0;
    this.hpPrevY = 0.0;
    const fc = 115.0;
    this.hpAlpha = 1.0 / (1.0 + (2.0 * Math.PI * fc) / sampleRate);

    // Telemetry throttle (~24 Hz)
    this.meterCounter = 0;
    this.meterInterval = Math.max(1, Math.round(sampleRate / 24));
    this.peakInput = 0.0;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0] || !output || !output[0]) {
      return true;
    }

    const inCh = input[0];
    const outCh = output[0];
    const enabled = parameters.enabled[0] >= 0.5;
    const threshDb = parameters.threshold[0];
    const releaseMs = parameters.release[0];
    const attackMs = parameters.attack[0];
    const holdMs = parameters.hold[0];

    const openThresh = Math.pow(10.0, threshDb / 20.0);
    const closeThresh = Math.pow(10.0, (threshDb - 3.5) / 20.0); // 3.5 dB hysteresis
    const holdSamples = Math.round((holdMs * sampleRate) / 1000.0);

    // Fast peak/RMS detector coefficients
    const detAttack = Math.exp(-1.0 / Math.max(1.0, 0.0008 * sampleRate));
    const detRelease = Math.exp(-1.0 / Math.max(1.0, 0.018 * sampleRate));

    // Gain smoothing coefficients
    const gAttack = Math.exp(-1.0 / Math.max(1.0, (attackMs * 0.001) * sampleRate));
    const gRelease = Math.exp(-1.0 / Math.max(1.0, (releaseMs * 0.001) * sampleRate));

    const floorGain = 0.00003; // -90 dB floor
    const hpAlpha = this.hpAlpha;

    let env = this.env;
    let gain = this.gain;
    let isOpen = this.isOpen;
    let holdCounter = this.holdCounter;
    let hpPrevX = this.hpPrevX;
    let hpPrevY = this.hpPrevY;
    let peakInput = this.peakInput;

    for (let i = 0; i < inCh.length; i++) {
      const x = inCh[i];
      const ax = Math.abs(x);
      if (ax > peakInput) peakInput = ax;

      // Sidechain HPF for clean pick-transient triggering
      const hp = hpAlpha * (hpPrevY + x - hpPrevX);
      hpPrevX = x;
      hpPrevY = hp;

      const absDet = Math.abs(hp);
      if (absDet > env) {
        env = detAttack * env + (1.0 - detAttack) * absDet;
      } else {
        env = detRelease * env + (1.0 - detRelease) * absDet;
      }

      if (!enabled) {
        isOpen = true;
        gain = gAttack * gain + (1.0 - gAttack) * 1.0;
        outCh[i] = x * gain;
      } else {
        if (isOpen) {
          if (env < closeThresh) {
            if (holdCounter > 0) {
              holdCounter--;
            } else {
              isOpen = false;
            }
          } else {
            holdCounter = holdSamples;
          }
        } else if (env >= openThresh) {
          isOpen = true;
          holdCounter = holdSamples;
        }

        const target = isOpen ? 1.0 : floorGain;
        if (target > gain) {
          gain = gAttack * gain + (1.0 - gAttack) * target;
        } else {
          gain = gRelease * gain + (1.0 - gRelease) * target;
        }

        outCh[i] = x * gain;
      }
    }

    // Denormal guard
    this.env = env < 1e-12 ? 0.0 : env;
    this.gain = gain;
    this.isOpen = isOpen;
    this.holdCounter = holdCounter;
    this.hpPrevX = Math.abs(hpPrevX) < 1e-15 ? 0.0 : hpPrevX;
    this.hpPrevY = Math.abs(hpPrevY) < 1e-15 ? 0.0 : hpPrevY;
    this.peakInput = peakInput;

    this.meterCounter += inCh.length;
    if (this.meterCounter >= this.meterInterval) {
      this.meterCounter = 0;
      const inputDb = 20.0 * Math.log10(Math.max(this.peakInput, 1e-5));
      const grDb = enabled ? 20.0 * Math.log10(Math.max(this.gain, floorGain)) : 0.0;
      this.port.postMessage({
        open: this.isOpen || !enabled,
        enabled,
        inputDb,
        grDb,
      });
      this.peakInput = 0.0;
    }

    return true;
  }
}

registerProcessor('noise-gate-processor', NoiseGateProcessor);
