/**
 * Zero-Math Real-Time Audio Capture Tap for YIN Chromatic Tuner
 *
 * CRITICAL FOR MOBILE LATENCY:
 * Never run heavy O(N^2) pitch detection inside the real-time AudioWorklet
 * render quantum! Doing so causes Android AAudio/Oboe deadline misses and
 * forces the OS to inflate buffer bursts (adding +40..100 ms latency).
 *
 * Instead:
 *  - When `active === false` (Tuner modal closed): immediate no-op (0 CPU!)
 *  - When `active === true`  (Tuner modal open):   copies PCM into a tiny
 *    ring buffer and posts a 2048-sample frame off-thread (~16 Hz) so YIN
 *    runs safely outside the audio render thread.
 */

class YinTunerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufSize = 2048;
    this.ring = new Float32Array(this.bufSize);
    this.writeIdx = 0;
    this.samplesSincePost = 0;
    this.hopSize = Math.max(2048, Math.round(sampleRate / 16)); // ~16 Hz when open
    this.active = false; // Idle by default -> 0% audio-thread CPU while playing!

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;
      if (typeof msg.active === 'boolean') {
        this.active = msg.active;
        this.samplesSincePost = 0;
      }
    };
  }

  process(inputs) {
    if (!this.active) return true;

    const input = inputs[0];
    if (!input || !input[0]) return true;

    const ch = input[0];
    const N = this.bufSize;
    let w = this.writeIdx;
    for (let i = 0; i < ch.length; i++) {
      this.ring[w] = ch[i];
      w++;
      if (w >= N) w = 0;
    }
    this.writeIdx = w;

    this.samplesSincePost += ch.length;
    if (this.samplesSincePost >= this.hopSize) {
      this.samplesSincePost = 0;
      // Linearize into transferable buffer (zero-copy transfer off audio thread!)
      const frame = new Float32Array(N);
      const firstLen = N - w;
      frame.set(this.ring.subarray(w), 0);
      if (w > 0) frame.set(this.ring.subarray(0, w), firstLen);
      this.port.postMessage({ frame, sampleRate }, [frame.buffer]);
    }

    return true;
  }
}

registerProcessor('yin-tuner-processor', YinTunerProcessor);
