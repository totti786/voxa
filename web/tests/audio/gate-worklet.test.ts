import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, beforeEach } from 'vitest';

const RATE = 48000;
const BLOCK = 128;

type Gate = { process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean; port: { onmessage(e: unknown): void } };
let GateClass: new (options: unknown) => Gate;

/** Run a steady tone through the gate and return how loud the last block came out. */
function run(gate: Gate, amplitude: number, seconds: number): number {
  let peak = 0;
  for (let n = 0; n < Math.ceil((seconds * RATE) / BLOCK); n++) {
    const input = Float32Array.from({ length: BLOCK }, (_, i) => amplitude * Math.sin(((n * BLOCK + i) * 2 * Math.PI * 440) / RATE));
    const output = new Float32Array(BLOCK);
    gate.process([[input]], [[output]]);
    peak = Math.max(...output.map(Math.abs));
  }
  return peak;
}

describe('noise gate worklet', () => {
  beforeEach(() => {
    const source = readFileSync(resolve(__dirname, '../../public/gate-worklet.js'), 'utf8');
    class Processor {
      port = {};
    }
    new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', source)(
      Processor,
      (_: string, processor: typeof GateClass) => (GateClass = processor),
      RATE
    );
  });

  const create = () => new GateClass({ processorOptions: { thresholdDb: -40 } });

  it('sends nothing while the room is quiet', () => {
    expect(run(create(), 0.001, 0.5)).toBe(0);
  });

  it('lets a voice through untouched', () => {
    expect(run(create(), 0.3, 0.5)).toBeCloseTo(0.3, 2);
  });

  it('stays open through the short gaps in a sentence, then closes', () => {
    const gate = create();
    run(gate, 0.3, 0.3);
    expect(run(gate, 0.001, 0.2)).toBeGreaterThan(0.0005);
    expect(run(gate, 0.001, 0.6)).toBe(0);
  });

  it('follows the threshold when it is moved', () => {
    const gate = create();
    expect(run(gate, 0.05, 0.3)).toBeGreaterThan(0.04);
    gate.port.onmessage({ data: { thresholdDb: -20 } });
    expect(run(gate, 0.05, 1)).toBe(0);
  });
});
