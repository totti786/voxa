import { isNativeApp } from '../config.js';
import { onPhone } from '../native/callAudio.js';
import { layoutMosaic } from './mosaic.js';
import { personColor } from './palette.js';
import type { Voice } from './panel.js';

export interface FloatingPerson {
  id: string;
  name: string;
  color: number;
  voice: Voice;
}

const WIDTH = 640;
const HEIGHT = 360;
const GAP = 8;
const REDRAW_MS = 1000;

/**
 * The room in a small window over other apps. Android lets a browser have the
 * microphone only while some part of it is on screen, and this counts. iPhones
 * have no such rule and computers no need for it.
 */
export function canFloat(): boolean {
  return (
    onPhone() &&
    !isNativeApp &&
    !/iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent) &&
    !!document.pictureInPictureEnabled &&
    'captureStream' in HTMLCanvasElement.prototype
  );
}

export class FloatingRoom {
  private readonly canvas = document.createElement('canvas');
  private readonly video = document.createElement('video');
  private people: FloatingPerson[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly onChange: (open: boolean) => void) {
    this.canvas.width = WIDTH;
    this.canvas.height = HEIGHT;
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.addEventListener('leavepictureinpicture', () => this.rest());
  }

  get isOpen(): boolean {
    return this.timer !== undefined;
  }

  /** Call this from a tap. Rejects when the browser won't have it. */
  async open(): Promise<void> {
    if (this.isOpen) return;
    // Also between changes: a video that gets no new pictures counts as stuck.
    this.timer = setInterval(() => this.draw(), REDRAW_MS);
    try {
      this.draw();
      this.video.srcObject = this.canvas.captureStream();
      this.draw();
      await this.video.play();
      await this.video.requestPictureInPicture();
      this.onChange(true);
    } catch (err) {
      this.rest();
      throw err;
    }
  }

  close(): void {
    if (document.pictureInPictureElement === this.video) void document.exitPictureInPicture().catch(() => {});
    this.rest();
  }

  show(people: FloatingPerson[]): void {
    this.people = people;
    if (this.isOpen) this.draw();
  }

  private rest(): void {
    if (!this.isOpen) return;
    clearInterval(this.timer);
    this.timer = undefined;
    (this.video.srcObject as MediaStream | null)?.getTracks().forEach((track) => track.stop());
    this.video.srcObject = null;
    this.onChange(false);
  }

  private draw(): void {
    const context = this.canvas.getContext('2d');
    if (!context) return;
    context.fillStyle = '#000';
    context.fillRect(0, 0, WIDTH, HEIGHT);
    context.textBaseline = 'alphabetic';
    const tiles = this.people.map(({ id }) => ({ id, weight: 1 }));
    const places = layoutMosaic(tiles, WIDTH / HEIGHT);
    for (const { id, name, color, voice } of this.people) {
      const place = places.get(id)!;
      const [x, y] = [(place.x / 100) * WIDTH + GAP / 2, (place.y / 100) * HEIGHT + GAP / 2];
      const [w, h] = [(place.w / 100) * WIDTH - GAP, (place.h / 100) * HEIGHT - GAP];
      context.fillStyle = personColor(color)[voice];
      context.beginPath();
      context.roundRect(x, y, w, h, Math.min(28, h / 4));
      context.fill();

      const pad = Math.min(24, w / 10);
      const font = (size: number) => `800 ${size}px 'Archivo Variable', 'Alexandria Variable', system-ui, sans-serif`;
      context.font = font(100);
      const size = Math.min(h * 0.42, 110, ((w - 2 * pad) / Math.max(1, context.measureText(name).width)) * 100);
      context.font = font(size);
      context.globalAlpha = voice === 'mute' ? 0.7 : 1;
      context.fillStyle = voice === 'talk' ? '#0a0a0a' : '#fff';
      context.fillText(name, x + pad, y + h - pad - size * 0.12);
      context.globalAlpha = 1;
    }
  }
}
