import { opennessFromLinear } from './level.js';

const STALE_AFTER_MS = 400;
const RESUME_AFTER_MS = 600;

let boostContext: AudioContext | null = null;

interface Boost {
  context: AudioContext;
  output: MediaStream;
  gain: GainNode;
  source: MediaStreamAudioSourceNode;
  /** Chrome only feeds a received track into web audio while an element is also playing it. */
  pump: HTMLAudioElement;
}

function createPlayer(stream: MediaStream): HTMLAudioElement {
  const el = document.createElement('audio');
  el.autoplay = true;
  el.setAttribute('playsinline', 'true');
  el.hidden = true;
  el.srcObject = stream;
  document.body.appendChild(el);
  return el;
}

/**
 * One person's incoming voice. It plays through a plain media element, which
 * survives phones suspending web audio. An element can't go past 100%, so only
 * a boosted voice takes the web audio route.
 */
export class RemoteVoice {
  /** Called when the browser refuses to play sound until the page is tapped. */
  onBlocked: (() => void) | null = null;

  private readonly stream: MediaStream;
  private readonly player: HTMLAudioElement;
  private boost: Boost | null = null;
  private volume = 1;
  private lastPacketAt = 0;
  private lastSeenAt = 0;
  private closed = false;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(
    track: MediaStreamTrack,
    private readonly receiver: RTCRtpReceiver | undefined
  ) {
    this.stream = new MediaStream([track]);
    this.player = createPlayer(this.stream);
    // A phone pauses every player for an incoming call, a voice message, an alarm…
    this.player.addEventListener('pause', () => {
      clearTimeout(this.retry);
      if (!this.closed) this.retry = setTimeout(() => void this.play(), RESUME_AFTER_MS);
    });
  }

  /** Back from the background, or after a tap: make sure this voice can be heard. */
  wake(): void {
    if (boostContext && boostContext.state !== 'running') void boostContext.resume().catch(() => {});
    void this.play();
  }

  async play(): Promise<void> {
    try {
      await this.player.play();
    } catch (err) {
      if (err instanceof Error && err.name === 'NotAllowedError') this.onBlocked?.();
    }
  }

  /** 1 is the voice as sent, 2 is twice as loud. */
  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(2, volume));
    if (this.volume > 1) this.startBoost();
    if (this.boost) this.boost.gain.gain.value = this.volume;
    this.player.volume = this.boost ? 1 : Math.min(1, this.volume);
  }

  setMuted(muted: boolean): void {
    this.player.muted = muted;
  }

  async setSpeaker(deviceId: string | null): Promise<void> {
    if (typeof this.player.setSinkId === 'function') await this.player.setSinkId(deviceId ?? '');
  }

  /** How open this voice is, or null when the browser doesn't report levels. */
  level(now = performance.now()): number | null {
    const source = this.receiver?.getSynchronizationSources?.()[0];
    if (!source || source.audioLevel === undefined) return this.lastPacketAt ? 0 : null;
    if (source.timestamp !== this.lastPacketAt) {
      this.lastPacketAt = source.timestamp;
      this.lastSeenAt = now;
    }
    // The last level stays readable after someone mutes, so an old one is silence.
    return now - this.lastSeenAt > STALE_AFTER_MS ? 0 : opennessFromLinear(source.audioLevel);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    this.boost?.context.removeEventListener('statechange', this.route);
    this.boost?.source.disconnect();
    this.boost?.gain.disconnect();
    this.boost?.pump.remove();
    this.boost = null;
    this.player.srcObject = null;
    this.player.remove();
  }

  private startBoost(): void {
    if (this.boost || typeof AudioContext === 'undefined') return;
    boostContext ??= new AudioContext();
    void boostContext.resume();
    const source = boostContext.createMediaStreamSource(this.stream);
    const gain = boostContext.createGain();
    const destination = boostContext.createMediaStreamDestination();
    source.connect(gain).connect(destination);
    const pump = createPlayer(this.stream);
    pump.muted = true;
    this.boost = { context: boostContext, output: destination.stream, gain, source, pump };
    boostContext.addEventListener('statechange', this.route);
    this.route();
  }

  /** A locked iPhone stops web audio. Better the voice at normal volume than none. */
  private readonly route = (): void => {
    if (!this.boost || this.closed) return;
    const stream = this.boost.context.state === 'running' ? this.boost.output : this.stream;
    if (this.player.srcObject === stream) return;
    this.player.srcObject = stream;
    void this.play();
  };
}
