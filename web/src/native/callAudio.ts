/**
 * Everything that tells a phone "this page is a call": what it plays, and what
 * the lock screen shows for it.
 */

interface AudioSessionApi {
  type: string;
}

/** Safari then treats the page like a call instead of like a video. */
export function setAudioSession(type: 'play-and-record' | 'auto'): void {
  const session = (navigator as Navigator & { audioSession?: AudioSessionApi }).audioSession;
  if (!session) return;
  try {
    session.type = type;
  } catch {
    // An older Safari with fewer types.
  }
}

/**
 * Ten seconds of silence, one step of sixteen bits away from nothing. Phones only
 * show lock screen controls for a player of at least five seconds.
 */
function silence(): Blob {
  const rate = 8000;
  const samples = new Int16Array(rate * 10);
  for (let i = 0; i < samples.length; i += 97) samples[i] = 1;
  const header = new DataView(new ArrayBuffer(44));
  const text = (at: number, value: string) => [...value].forEach((c, i) => header.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  header.setUint32(4, 36 + samples.byteLength, true);
  text(8, 'WAVEfmt ');
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  text(36, 'data');
  header.setUint32(40, samples.byteLength, true);
  return new Blob([header, samples], { type: 'audio/wav' });
}

/**
 * A phone or a tablet. Asking for a page's desktop version hides that in the
 * browser's name, but not that a finger is what points.
 */
export function onPhone(): boolean {
  const { userAgent = '' } = globalThis.navigator ?? {};
  return /Android|iPhone|iPad|iPod/.test(userAgent) || !!globalThis.matchMedia?.('(pointer: coarse)').matches;
}

/**
 * The quiet player that keeps a call going on a phone once its browser is out of
 * sight: Android stops a browser that isn't playing anything, along with every
 * voice in the call. It is also what puts the card on the lock screen. A computer
 * lets a page with a call carry on by itself, so there it would only be a music
 * player that plays nothing.
 */
export class CallPresence {
  private player: HTMLAudioElement | null = null;
  private url: string | null = null;

  /** Call this from a tap: browsers only start players then. */
  start(): void {
    if (this.player || !onPhone()) return;
    const player = document.createElement('audio');
    this.url = URL.createObjectURL?.(silence()) ?? null;
    if (this.url) player.src = this.url;
    player.loop = true;
    player.setAttribute('playsinline', 'true');
    this.player = player;
    this.wake();
  }

  wake(): void {
    if (this.player?.paused) void this.player.play()?.catch(() => {});
  }

  stop(): void {
    this.player?.pause();
    this.player?.removeAttribute('src');
    // Without this the lock screen keeps a paused player.
    this.player?.load();
    if (this.url) URL.revokeObjectURL(this.url);
    this.player = null;
    this.url = null;
  }
}

export interface LockScreenControls {
  setTalking(talking: boolean): void;
  leave(): void;
}

export function showOnLockScreen(controls: LockScreenControls): void {
  if (!('mediaSession' in navigator) || !onPhone()) return;
  // The one button every phone shows there is play or pause: use it for the microphone.
  setAction('play', () => controls.setTalking(true));
  setAction('pause', () => controls.setTalking(false));
  setAction('togglemicrophone', () => controls.setTalking(navigator.mediaSession.playbackState !== 'playing'));
  setAction('hangup', controls.leave);
}

/** What to show there when the call belongs to another app. */
export interface LockScreenLook {
  title: string;
  /** Where to find the icon, when this page isn't Voxa's own. */
  base: string;
}

export function updateLockScreen(roomId: string, micOn: boolean, people: number, look?: LockScreenLook): void {
  if (!('mediaSession' in navigator) || !onPhone()) return;
  const session = navigator.mediaSession as MediaSession & { setMicrophoneActive?(active: boolean): void };
  if (typeof MediaMetadata !== 'undefined') {
    session.metadata = new MediaMetadata({
      title: look?.title ?? roomId,
      artist: look ? 'Powered by Voxa' : `${micOn ? 'Mic on' : 'Muted'}, ${people === 1 ? '1 person' : `${people} people`}`,
      album: look ? '' : 'Voxa',
      artwork: [{ src: `${look?.base ?? ''}/icon-512.png`, sizes: '512x512', type: 'image/png' }],
    });
  }
  session.playbackState = micOn ? 'playing' : 'paused';
  try {
    session.setMicrophoneActive?.(micOn);
  } catch {
    // Only some browsers have a microphone indicator to set.
  }
}

export function clearLockScreen(): void {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.playbackState = 'none';
  navigator.mediaSession.metadata = null;
  for (const action of ['play', 'pause', 'togglemicrophone', 'hangup']) setAction(action, null);
}

function setAction(action: string, handler: (() => void) | null): void {
  try {
    navigator.mediaSession.setActionHandler(action as MediaSessionAction, handler);
  } catch {
    // This browser has no such button.
  }
}

/** A tick you can feel. iPhones don't offer this to web pages. */
export function haptic(pattern: number | number[]): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // Blocked until the first tap.
  }
}
