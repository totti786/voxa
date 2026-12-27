/**
 * Noise gate, on the audio thread so it keeps working while the tab is hidden.
 * Opens as soon as the signal passes the threshold and holds through the short
 * gaps inside a sentence. A 10 ms look-ahead keeps the first consonant intact.
 */
const HOLD_SECONDS = 0.35;
const ATTACK_SECONDS = 0.004;
const RELEASE_SECONDS = 0.12;
const LOOKAHEAD_SECONDS = 0.01;
const HYSTERESIS_DB = 6;

class VoxaGate extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.threshold = options?.processorOptions?.thresholdDb ?? -45;
    this.gain = 0;
    this.hold = 0;
    this.delay = new Float32Array(Math.max(1, Math.round(sampleRate * LOOKAHEAD_SECONDS)));
    this.cursor = 0;
    this.port.onmessage = (event) => {
      if (typeof event.data?.thresholdDb === 'number') this.threshold = event.data.thresholdDb;
    };
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    const output = outputs[0];
    if (!input) return true;

    let sum = 0;
    for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
    const db = 10 * Math.log10(Math.max(sum / input.length, 1e-12));
    const limit = this.gain > 0.5 ? this.threshold - HYSTERESIS_DB : this.threshold;
    if (db > limit) this.hold = HOLD_SECONDS;
    else this.hold = Math.max(0, this.hold - input.length / sampleRate);

    const target = this.hold > 0 ? 1 : 0;
    const step = 1 / (sampleRate * (target ? ATTACK_SECONDS : RELEASE_SECONDS));
    for (let i = 0; i < input.length; i++) {
      this.gain = target ? Math.min(1, this.gain + step) : Math.max(0, this.gain - step);
      const delayed = this.delay[this.cursor];
      this.delay[this.cursor] = input[i];
      this.cursor = (this.cursor + 1) % this.delay.length;
      for (const channel of output) channel[i] = delayed * this.gain;
    }
    return true;
  }
}

registerProcessor('voxa-gate', VoxaGate);
