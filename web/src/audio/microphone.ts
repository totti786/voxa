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

/** Whether the microphone can be opened without asking anyone. */
export async function microphoneAllowed(): Promise<boolean> {
  try {
    return (await navigator.permissions.query({ name: 'microphone' as PermissionName })).state === 'granted';
  } catch {
    return false;
  }
}

const SILENCE_DB = -100;
/** Browsers report short gaps too; only a longer one means the system took the microphone. */
const INTERRUPTED_AFTER_MS = 1200;
const PROCESSING_WAIT_MS = 800;
const CUT_OFF_AFTER_MS = 2000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One microphone: capture, processing, loudness and speech detection. */
export class Microphone {
  /** Called when the system takes the microphone away (unplugged, or a phone in the background). */
  onLost: (() => void) | null = null;
  /** The track to send is another one now, see `track`. */
  onTrackChange: (() => void) | null = null;
  /** The system is holding the microphone back (a phone call, a locked iPhone), or gave it back. */
  onInterrupted: ((interrupted: boolean) => void) | null = null;

  private stream: MediaStream | null = null;
  private graph: AudioGraph | null = null;
  private vad: VADAnalyzer | null = null;
  private starts = 0;
  /** The microphone without processing, for when the phone has stopped web audio. */
  private plain: MediaStreamTrack | null = null;
  private interruptedTimer: ReturnType<typeof setTimeout> | undefined;
  private interrupted = false;
  private trackMuted = false;
  private cutOffMs = 0;
  private samples = new Float32Array(0);
  private gain = 1;

  get active(): boolean {
    return this.stream?.getAudioTracks()[0]?.readyState === 'live';
  }

  /**
   * The track to send: with your volume and noise gate applied, or straight from
   * the microphone while processing is unavailable. Phones stop web audio when
   * the screen locks, and a call has to go on without it.
   */
  get track(): MediaStreamTrack | null {
    const input = this.stream?.getAudioTracks()[0] ?? null;
    if (!this.graph) return input;
    if (this.graph.context.state === 'running') return this.graph.outputStream.getAudioTracks()[0] ?? input;
    // A copy, so muting it doesn't also silence the processing and the voice meter.
    this.plain ??= input?.clone() ?? null;
    return this.plain;
  }

  /** The system is holding the microphone back right now. */
  get heldBack(): boolean {
    return this.interrupted || this.stream?.getAudioTracks()[0]?.muted === true;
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
    if (input) {
      input.onended = () => { if (this.stream === stream) this.onLost?.(); };
      input.onmute = () => {
        clearTimeout(this.interruptedTimer);
        this.interruptedTimer = setTimeout(() => {
          this.trackMuted = true;
          this.reportInterruption();
        }, INTERRUPTED_AFTER_MS);
      };
      input.onunmute = () => {
        clearTimeout(this.interruptedTimer);
        this.trackMuted = false;
        this.reportInterruption();
      };
    }

    const graph = createAudioGraph(stream);
    try {
      // Without a tap a browser may leave this waiting. Start plain and switch over later.
      if (graph.context.state !== 'running') await Promise.race([graph.context.resume(), pause(PROCESSING_WAIT_MS)]);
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
    graph.context.onstatechange = () => {
      if (this.graph !== graph) return;
      this.onTrackChange?.();
      if (graph.context.state === 'running') this.dropPlain();
      else void graph.context.resume().catch(() => {});
    };
    this.vad = new VADAnalyzer(graph.analyzer, { smoothingFrames: 2, releaseFrames: 9 });
    this.tune(settings);
    return true;
  }

  /** Apply the settings that don't need the microphone to be reopened. */
  tune(settings: MicrophoneSettings): void {
    this.gain = settings.gain;
    if (!this.graph) return;
    setInputGain(this.graph, settings.gain);
    this.vad?.setThreshold(settings.thresholdDb);
    setNoiseGate(this.graph, settings.gate, settings.thresholdDb).catch((err) =>
      console.warn('[AUDIO] Noise gate unavailable:', err)
    );
  }

  async resume(): Promise<void> {
    const context = this.graph?.context;
    if (context && context.state !== 'running' && context.state !== 'closed') await context.resume();
  }

  /** The phone has taken the microphone away without saying so. */
  get cutOff(): boolean {
    return this.cutOffMs >= CUT_OFF_AFTER_MS;
  }

  /**
   * Android gives a browser the microphone only while it is on screen. It doesn't
   * tell the page when it takes it away: the track stays live and carries zeros,
   * which no real microphone does. To be asked regularly while the page is hidden.
   */
  watchForCutOff(elapsedMs: number): void {
    if (!this.graph || !this.processing || this.gain === 0) return;
    const { analyzer } = this.graph;
    if (this.samples.length !== analyzer.fftSize) this.samples = new Float32Array(analyzer.fftSize);
    analyzer.getFloatTimeDomainData(this.samples as Float32Array<ArrayBuffer>);
    this.cutOffMs = this.samples.every((sample) => sample === 0) ? this.cutOffMs + Math.min(elapsedMs, CUT_OFF_AFTER_MS / 2) : 0;
    this.reportInterruption();
  }

  private reportInterruption(): void {
    const interrupted = this.trackMuted || this.cutOff;
    if (interrupted === this.interrupted) return;
    this.interrupted = interrupted;
    this.onInterrupted?.(interrupted);
  }

  private dropPlain(): void {
    this.plain?.stop();
    this.plain = null;
  }

  loudnessDb(): number {
    return this.vad?.getVolumeDb() ?? SILENCE_DB;
  }

  level(): number {
    return openness(this.loudnessDb());
  }

  /** Whether someone is talking right now, given the time since the last question in units of 50 ms. */
  detectSpeech(frames = 1): boolean {
    return this.vad?.analyze(frames) ?? false;
  }

  /** False while the phone has stopped web audio, when the meter can't be trusted. */
  get processing(): boolean {
    return this.graph?.context.state === 'running';
  }

  stop(): void {
    this.starts += 1;
    this.release();
  }

  private release(): void {
    clearTimeout(this.interruptedTimer);
    this.interrupted = false;
    this.trackMuted = false;
    this.cutOffMs = 0;
    this.dropPlain();
    if (this.graph) this.graph.context.onstatechange = null;
    if (this.graph) closeAudioGraph(this.graph);
    if (this.stream) stopCapture(this.stream);
    this.graph = null;
    this.stream = null;
    this.vad = null;
  }
}
