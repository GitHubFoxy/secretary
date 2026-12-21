class Microphone extends AudioWorkletProcessor {
  constructor({processorOptions}) {
    super();
    this.frame = new Float32Array(processorOptions.size);
    this.offset = 0;
  }

  process([[samples]]) {
    if (!samples) return true;
    for (const sample of samples) {
      this.frame[this.offset++] = sample;
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('microphone', Microphone);
