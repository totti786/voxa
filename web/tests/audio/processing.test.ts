import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createAudioGraph, setInputGain, setNoiseGate, closeAudioGraph } from '../../src/audio/processing.js';

function createMockNode(stream?: MediaStream) {
  const connections: any[] = [];
  const node = {
    connect: (target: any) => { connections.push(target); return target; },
    disconnect: () => { connections.length = 0; },
    gain: { value: 1.0 },
    threshold: { value: 0 },
    knee: { value: 0 },
    ratio: { value: 0 },
    attack: { value: 0 },
    release: { value: 0 },
    fftSize: 0,
    smoothingTimeConstant: 0,
    stream: stream ?? { getAudioTracks: () => [{ id: 'dest-track' }] },
  };
  return node;
}

class MockAudioContext {
  sampleRate: number;
  destination: any;
  constructor(opts?: { sampleRate?: number }) {
    this.sampleRate = opts?.sampleRate ?? 48000;
    this.destination = { };
  }
  createMediaStreamSource = () => createMockNode();
  createGain = () => createMockNode();
  createDynamicsCompressor = () => createMockNode();
  createAnalyser = () => createMockNode();
  createMediaStreamDestination = () => createMockNode();
  createOscillator = () => ({ ...createMockNode(), type: 'sine' as const, frequency: { value: 0 }, start: () => {}, stop: () => {} });
  close = () => Promise.resolve();
}

beforeEach(() => {
  (globalThis as any).AudioContext = MockAudioContext;
});

describe('audio processing', () => {
  it('creates an audio graph', () => {
    const mockStream = { getAudioTracks: () => [{ id: 't1' }] } as unknown as MediaStream;
    const graph = createAudioGraph(mockStream);
    expect(graph.context).toBeDefined();
    expect(graph.source).toBeDefined();
    expect(graph.inputGain).toBeDefined();
    expect(graph.gate).toBeNull();
    expect(graph.compressor).toBeDefined();
    expect(graph.analyzer).toBeDefined();
    expect(graph.outputStream).toBeDefined();
    expect(graph.keepalive).toBeDefined();
    expect(graph.keepaliveGain).toBeDefined();
    closeAudioGraph(graph);
  });

  it('sets input gain within bounds', () => {
    const mockStream = { getAudioTracks: () => [{ id: 't1' }] } as unknown as MediaStream;
    const graph = createAudioGraph(mockStream);
    setInputGain(graph, 1.5);
    expect(graph.inputGain.gain.value).toBe(1.5);
    setInputGain(graph, 3.0);
    expect(graph.inputGain.gain.value).toBe(2.0);
    setInputGain(graph, -1.0);
    expect(graph.inputGain.gain.value).toBe(0);
    closeAudioGraph(graph);
  });

  describe('noise gate', () => {
    const stream = { getAudioTracks: () => [{ id: 't1' }] } as unknown as MediaStream;
    const postMessage = vi.fn();
    let addModule: ReturnType<typeof vi.fn>;

    function graphWithWorklet() {
      const graph = createAudioGraph(stream);
      addModule = vi.fn().mockResolvedValue(undefined);
      (graph.context as any).audioWorklet = { addModule };
      (globalThis as any).AudioWorkletNode = vi.fn(() => ({ ...createMockNode(), port: { postMessage } }));
      return graph;
    }

    it('sits between the microphone and what is sent, with the chosen threshold', async () => {
      const graph = graphWithWorklet();
      await setNoiseGate(graph, true, -40);
      expect(addModule).toHaveBeenCalledWith('/gate-worklet.js');
      expect((globalThis as any).AudioWorkletNode).toHaveBeenCalledWith(
        graph.context,
        'voxa-gate',
        expect.objectContaining({ processorOptions: { thresholdDb: -40 } })
      );
      expect(graph.gate).not.toBeNull();
      closeAudioGraph(graph);
    });

    it('moves the threshold without being rebuilt, and can be taken out again', async () => {
      const graph = graphWithWorklet();
      await setNoiseGate(graph, true, -40);
      const gate = graph.gate;
      await setNoiseGate(graph, true, -30);
      expect(graph.gate).toBe(gate);
      expect(postMessage).toHaveBeenCalledWith({ thresholdDb: -30 });
      await setNoiseGate(graph, false, -30);
      expect(graph.gate).toBeNull();
      closeAudioGraph(graph);
    });

    it('stays out when it was switched off while still loading', async () => {
      const graph = graphWithWorklet();
      const loading = setNoiseGate(graph, true, -40);
      await setNoiseGate(graph, false, -40);
      await loading;
      expect(graph.gate).toBeNull();
      closeAudioGraph(graph);
    });
  });
});
