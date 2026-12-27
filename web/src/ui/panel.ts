import { VoiceFan } from './fan.js';
import { applyColor } from './palette.js';
import { h, setText } from './dom.js';
import { iconSvg } from './icons.js';

export type Voice = 'talk' | 'quiet' | 'mute';

export interface PanelView {
  name: string;
  color: number;
  voice: Voice;
  self: boolean;
  owner: boolean;
  forceMuted: boolean;
  /** Their connection dropped and they are expected back. */
  away: boolean;
  label: string;
}

const SAY_MS = 6000;
const REACTION_MS = 2600;

let ruler: HTMLElement | null = null;

/**
 * How wide a name is, in ems, at the display weight. CSS divides the panel's
 * width by this, so every name fills its own panel whatever its length.
 */
function nameWidth(name: string, stretch: string): number {
  if (!ruler?.isConnected) {
    ruler = h('span', { class: 'panel-name name-ruler', 'aria-hidden': 'true' });
    document.body.append(ruler);
  }
  ruler.style.fontStretch = stretch;
  ruler.textContent = name;
  return ruler.offsetWidth / 100 || name.length * 0.62;
}

/** Short names are set wide and long ones narrow, the way a poster would. */
export function nameStretch(name: string): string {
  const length = [...name].length;
  if (length <= 6) return '125%';
  if (length <= 11) return '105%';
  return length <= 18 ? '82%' : '66%';
}

export function fitName(el: HTMLElement, name: string): void {
  const stretch = nameStretch(name);
  el.style.fontStretch = stretch;
  el.style.setProperty('--name-em', nameWidth(name, stretch).toFixed(3));
}

/** One person, as a block of their colour. */
export class VoicePanel {
  readonly el: HTMLButtonElement;
  readonly fan = new VoiceFan();
  private readonly name = h('span', { class: 'panel-name', dir: 'auto' });
  private readonly marks = h('span', { class: 'panel-marks' });
  private readonly speech = h('span', { class: 'panel-speech', dir: 'auto', hidden: true });
  private sayTimer: ReturnType<typeof setTimeout> | null = null;
  private marksKey = '';
  private fitted = '';
  private color = -1;

  constructor() {
    this.el = h('button', { class: 'panel', type: 'button' }, this.marks, this.speech, this.name);
    this.el.prepend(this.fan.el);
  }

  update(view: PanelView): void {
    if (view.color !== this.color) {
      this.color = view.color;
      applyColor(this.el, view.color);
    }
    this.el.dataset.voice = view.voice;
    this.el.classList.toggle('away', view.away);
    this.el.setAttribute('aria-label', view.label);
    this.fan.setFolded(view.voice === 'mute');
    setText(this.name, view.name);
    if (this.fitted !== view.name) {
      this.fitted = view.name;
      fitName(this.name, view.name);
    }

    const key = `${view.self}${view.owner}${view.voice === 'mute'}${view.forceMuted}${view.away}`;
    if (key === this.marksKey) return;
    this.marksKey = key;
    this.marks.innerHTML =
      (view.away ? '<span>Reconnecting</span>' : '') +
      (view.voice === 'mute' ? iconSvg(view.forceMuted ? 'lock' : 'micOff', 20) : '') +
      (view.owner ? iconSvg('owner', 20) : '') +
      (view.self ? '<span>You</span>' : '');
  }

  /** Measure the name again, once the real typeface has arrived. */
  refit(): void {
    if (this.fitted) fitName(this.name, this.fitted);
  }

  say(text: string): void {
    this.speech.textContent = text;
    this.speech.hidden = false;
    if (this.sayTimer) clearTimeout(this.sayTimer);
    this.sayTimer = setTimeout(() => (this.speech.hidden = true), SAY_MS);
  }

  react(emoji: string): void {
    const el = h('span', { class: 'panel-reaction', 'aria-hidden': 'true' }, emoji);
    el.style.left = `${35 + Math.random() * 30}%`;
    this.el.append(el);
    setTimeout(() => el.remove(), REACTION_MS);
  }

  destroy(): void {
    if (this.sayTimer) clearTimeout(this.sayTimer);
    this.el.remove();
  }
}
