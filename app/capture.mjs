class MicrophoneCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(2048);
    this.used = 0;
    this.firstFrame = 0;
  }

  send() {
    if (!this.used) return;
    const samples = this.used === this.samples.length ? this.samples : this.samples.slice(0, this.used);
    this.port.postMessage({ firstFrame: this.firstFrame, samples }, [samples.buffer]);
    this.samples = new Float32Array(2048);
    this.used = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input || (this.used && currentFrame !== this.firstFrame + this.used)) this.send();
    if (!input) return true;
    let offset = 0;
    while (offset < input.length) {
      if (!this.used) this.firstFrame = currentFrame + offset;
      const count = Math.min(this.samples.length - this.used, input.length - offset);
      this.samples.set(input.subarray(offset, offset + count), this.used);
      this.used += count;
      offset += count;
      if (this.used === this.samples.length) this.send();
    }
    // The output remains silent. Only the analysis receives microphone samples.
    return true;
  }
}

registerProcessor('microphone-capture', MicrophoneCapture);
