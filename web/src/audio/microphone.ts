import { captureAudio, stopCapture } from './capture.js';
import { createAudioGraph, closeAudioGraph, setInputGain, setNoiseGate } from './processing.js';
import type { AudioGraph } from './processing.js';
import { VADAnalyzer } from './vad.js';
import { openness } from './level.js';

export interface MicrophoneSettings {
  deviceId: string | null;
  gain: number;
  thresholdDb: number;
  gate: boolean;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
}

export type MicrophoneProblem = 'denied' | 'missing' | 'failed';

export function microphoneProblem(err: unknown): MicrophoneProblem {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'missing';
  return 'failed';
}

const SILENCE_DB = -100;

/** One microphone: capture, processing, loudness and speech detection. */
export class Microphone {
  /** Called when the system takes the microphone away (unplugged, or a phone in the background). */
  onLost: (() => void) | null = null;

  private stream: MediaStream | null = null;
  private graph: AudioGraph | null = null;
  private vad: VADAnalyzer | null = null;
  private starts = 0;

  get active(): boolean {
    return this.stream?.getAudioTracks()[0]?.readyState === 'live';
  }

  /** The track to send. Falls back to the raw microphone if processing is unavailable. */
  get track(): MediaStreamTrack | null {
    return this.graph?.outputStream.getAudioTracks()[0] ?? this.stream?.getAudioTracks()[0] ?? null;
  }

  /**
   * Start, or start again with new settings. A later call or a stop wins over one
   * still in progress, which then answers false and must not be acted on.
   */
  async start(settings: MicrophoneSettings): Promise<boolean> {
    const attempt = ++this.starts;
    let stream: MediaStream;
    try {
      stream = await captureAudio({
        deviceId: settings.deviceId ?? undefined,
        echoCancellation: settings.echoCancellation,
        noiseSuppression: settings.noiseSuppression,
        autoGainControl: settings.autoGainControl,
      });
    } catch (err) {
      if (attempt !== this.starts) return false;
      throw err;
    }
    if (attempt !== this.starts) {
      stopCapture(stream);
      return false;
    }

    this.release();
    this.stream = stream;
    const input = stream.getAudioTracks()[0];
    if (input) input.onended = () => { if (this.stream === stream) this.onLost?.(); };

    const graph = createAudioGraph(stream);
    try {
      if (graph.context.state !== 'running') await graph.context.resume();
    } catch (err) {
      console.warn('[AUDIO] Processing unavailable, sending the raw microphone:', err);
      closeAudioGraph(graph);
      return attempt === this.starts;
    }
    if (attempt !== this.starts) {
      closeAudioGraph(graph);
      return false;
    }
    this.graph = graph;
    this.vad = new VADAnalyzer(graph.analyzer, { smoothingFrames: 2, releaseFrames: 9 });
    this.tune(settings);
    return true;
  }

  /** Apply the settings that don't need the microphone to be reopened. */
  tune(settings: MicrophoneSettings): void {
    if (!this.graph) return;
    setInputGain(this.graph, settings.gain);
    this.vad?.setThreshold(settings.thresholdDb);
    setNoiseGate(this.graph, settings.gate, settings.thresholdDb).catch((err) =>
      console.warn('[AUDIO] Noise gate unavailable:', err)
    );
  }

  async resume(): Promise<void> {
    if (this.graph?.context.state === 'suspended') await this.graph.context.resume();
  }

  loudnessDb(): number {
    return this.vad?.getVolumeDb() ?? SILENCE_DB;
  }

  level(): number {
    return openness(this.loudnessDb());
  }

  /** Whether someone is talking right now. Expects to be asked about every 50 ms. */
  detectSpeech(): boolean {
    return this.vad?.analyze() ?? false;
  }

  stop(): void {
    this.starts += 1;
    this.release();
  }

  private release(): void {
    if (this.graph) closeAudioGraph(this.graph);
    if (this.stream) stopCapture(this.stream);
    this.graph = null;
    this.stream = null;
    this.vad = null;
  }
}
