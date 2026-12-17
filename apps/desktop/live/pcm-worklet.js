class LivePcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Uint8Array(1280);
    this.view = new DataView(this.frame.buffer);
    this.offset = 0;
    this.hasCredit = true;
    this.port.onmessage = event => { if (event.data === "more") this.hasCredit = true; };
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || !this.hasCredit) return true;
    for (const sample of channel) {
      const clipped = Math.max(-1, Math.min(1, sample));
      this.view.setInt16(this.offset, Math.round(clipped * (clipped < 0 ? 32768 : 32767)), true);
      this.offset += 2;
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame, [this.frame.buffer]);
        this.frame = new Uint8Array(1280);
        this.view = new DataView(this.frame.buffer);
        this.offset = 0;
        // The renderer returns a credit after transmission or discard. Media
        // is never queued while IPC or the main process is stalled.
        this.hasCredit = false;
        return true;
      }
    }
    return true;
  }
}
registerProcessor("live-pcm", LivePcmCapture);
