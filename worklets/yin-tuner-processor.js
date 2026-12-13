/**
 * AudioWorklet Chromatic YIN Pitch Detector
 *
 * Implements de Cheveigné & Kawahara (2002) YIN algorithm with CMNDF
 * and parabolic interpolation for accurate low-register guitar tuning
 * (supports Standard, Eb, Drop D, Drop C down to ~50 Hz).
 */

class YinTunerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufSize = 2048; // 42.67 ms window @ 48 kHz -> detects down to ~47 Hz cleanly
    this.halfSize = this.bufSize >> 1; // 1024 lags
    this.ring = new Float32Array(this.bufSize);
    this.writeIdx = 0;
    this.samplesSinceRun = 0;
    this.hopSize = 1536; // ~31 Hz when active, throttled cleanly
    this.active = true;
    this.highRate = false;

    this.workBuf = new Float32Array(this.bufSize);
    this.diff = new Float32Array(this.halfSize);
    this.cmndf = new Float32Array(this.halfSize);

    // Search bounds for guitar fundamentals (52 Hz .. 1350 Hz)
    this.minTau = Math.max(16, Math.floor(sampleRate / 1350));
    this.maxTau = Math.min(this.halfSize - 2, Math.ceil(sampleRate / 52));

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;
      if (typeof msg.active === 'boolean') this.active = msg.active;
      if (typeof msg.highRate === 'boolean') {
        this.highRate = msg.highRate;
        this.hopSize = msg.highRate ? 1536 : 3072; // ~31 Hz open vs ~15 Hz mini badge
      }
    };
  }

  detectYin() {
    const N = this.bufSize;
    const half = this.halfSize;
    const buf = this.workBuf;

    // Linearize ring buffer oldest -> newest
    const w = this.writeIdx;
    let rmsSq = 0.0;
    let mean = 0.0;
    for (let i = 0; i < N; i++) {
      const s = this.ring[(w + i) % N];
      buf[i] = s;
      mean += s;
    }
    mean /= N;

    for (let i = 0; i < N; i++) {
      const v = buf[i] - mean;
      buf[i] = v;
      rmsSq += v * v;
    }
    const rms = Math.sqrt(rmsSq / N);
    const rmsDb = 20.0 * Math.log10(Math.max(rms, 1e-6));

    // Silence gate (-56 dBFS)
    if (rmsDb < -56.0) {
      return { frequency: 0, confidence: 0, rmsDb };
    }

    // Step 1 & 2: Difference function d(tau)
    const diff = this.diff;
    const cmndf = this.cmndf;
    const maxTau = this.maxTau;
    const minTau = this.minTau;

    diff[0] = 0.0;
    cmndf[0] = 1.0;

    let runningSum = 0.0;
    for (let tau = 1; tau <= maxTau; tau++) {
      let sum = 0.0;
      for (let i = 0; i < half; i++) {
        const delta = buf[i] - buf[i + tau];
        sum += delta * delta;
      }
      diff[tau] = sum;
      runningSum += sum;
      cmndf[tau] = runningSum > 1e-12 ? (sum * tau) / runningSum : 1.0;
    }

    // Step 3: Absolute threshold (0.14) to pick fundamental dip
    const threshold = 0.14;
    let tauEstimate = -1;

    for (let tau = minTau; tau < maxTau; tau++) {
      if (cmndf[tau] < threshold) {
        while (tau + 1 < maxTau && cmndf[tau + 1] < cmndf[tau]) {
          tau++;
        }
        tauEstimate = tau;
        break;
      }
    }

    // Fallback: global minimum if weakly periodic (e.g., heavily muted decay)
    if (tauEstimate === -1) {
      let bestVal = 1.0;
      for (let tau = minTau; tau < maxTau; tau++) {
        if (cmndf[tau] < bestVal) {
          bestVal = cmndf[tau];
          tauEstimate = tau;
        }
      }
      if (bestVal > 0.34) {
        return { frequency: 0, confidence: 0, rmsDb };
      }
    }

    // Step 4: Parabolic interpolation around tauEstimate for sub-cent precision
    let betterTau = tauEstimate;
    if (tauEstimate > 1 && tauEstimate < maxTau) {
      const s0 = cmndf[tauEstimate - 1];
      const s1 = cmndf[tauEstimate];
      const s2 = cmndf[tauEstimate + 1];
      const denom = 2.0 * (2.0 * s1 - s2 - s0);
      if (Math.abs(denom) > 1e-12) {
        const shift = (s2 - s0) / denom;
        if (Math.abs(shift) < 1.0) {
          betterTau = tauEstimate + shift;
        }
      }
    }

    const frequency = sampleRate / betterTau;
    const confidence = Math.max(0.0, Math.min(1.0, 1.0 - cmndf[tauEstimate]));

    if (!Number.isFinite(frequency) || frequency < 48 || frequency > 1400) {
      return { frequency: 0, confidence: 0, rmsDb };
    }

    return { frequency, confidence, rmsDb };
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;

    const ch = input[0];
    const N = this.bufSize;
    let w = this.writeIdx;
    for (let i = 0; i < ch.length; i++) {
      this.ring[w] = ch[i];
      w = (w + 1) % N;
    }
    this.writeIdx = w;

    if (!this.active) return true;

    this.samplesSinceRun += ch.length;
    if (this.samplesSinceRun >= this.hopSize) {
      this.samplesSinceRun = 0;
      const result = this.detectYin();
      this.port.postMessage(result);
    }

    return true;
  }
}

registerProcessor('yin-tuner-processor', YinTunerProcessor);
