/* AudioWorkletProcessor that downmixes tab audio to 24kHz mono PCM16 (40ms = 960 samples). */
const TARGET_RATE = 24000;
const CHUNK_SAMPLES = 960;

class KumoSubPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Int16Array(CHUNK_SAMPLES);
    this._writePos = 0;
    this._ratio = sampleRate / TARGET_RATE;
    this._srcPos = 0;
  }

  process(inputs) {
    const input = inputs && inputs[0];
    if (!input || input.length === 0 || !input[0]) {
      return true;
    }

    const channels = input.length;
    const len = input[0].length;
    if (len === 0) return true;

    const mono = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) {
        sum += input[c][i] || 0;
      }
      mono[i] = sum / channels;
    }

    let pos = this._srcPos;
    while (pos < len) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = mono[idx];
      const s1 = idx + 1 < len ? mono[idx + 1] : s0;
      const sample = s0 + (s1 - s0) * frac;
      const clamped = Math.max(-1, Math.min(1, sample));
      this._buffer[this._writePos++] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);

      if (this._writePos >= CHUNK_SAMPLES) {
        const out = this._buffer.slice(0);
        this.port.postMessage(out.buffer, [out.buffer]);
        this._writePos = 0;
      }
      pos += this._ratio;
    }
    this._srcPos = pos - len;
    return true;
  }
}

registerProcessor("kumosub-pcm-processor", KumoSubPcmProcessor);
