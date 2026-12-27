import type { AppState, VoiceApp } from '../app.js';
import { h, setText } from './dom.js';
import { iconSvg } from './icons.js';
import { applyColor } from './palette.js';

/** Anything shorter was a tap, from someone expecting a switch. */
const TAP_MS = 260;
/** Holding the mute button this long, while muted, is meant as "just for a moment". */
const ASIDE_MS = 320;
/** How far to slide up to keep the microphone open. About a thumb's reach. */
const LOCK_PX = 64;
const HINT_MS = 3200;
const HOLD_HINT = 'Hold the button while you talk.';
const MUTED_HINT = 'You’re muted. Nobody can hear you.';

interface Hold {
  /** Null while a key is held rather than a finger. */
  pointer: number | null;
  startedAt: number;
  startY: number;
}

export interface TalkControl {
  /** Where to slide to while holding, and a line of help: both belong in the dock. */
  lock: HTMLElement;
  hint: HTMLElement;
  /** Make an element a place to tap to mute, or to hold to talk. */
  wire(el: HTMLElement): void;
  press(): void;
  release(): void;
  update(state: AppState): void;
  destroy(): void;
}

/**
 * Everything the microphone button does. With hold to talk: hold, slide up to
 * stay on the air, tap to stop. Otherwise it mutes, and holding it while muted
 * lets you say one thing and be muted again.
 */
export function createTalk(app: VoiceApp): TalkControl {
  const lock = h('div', { class: 'talk-lock', 'aria-hidden': 'true', hidden: true }, h('span', { innerHTML: iconSvg('lock', 20) }), h('span', {}, 'Slide up to stay on'), h('span', { innerHTML: iconSvg('up', 20) }));
  const hint = h('p', { class: 'dock-hint', role: 'status', hidden: true });
  const listeners = new AbortController();

  let hold: Hold | null = null;
  let asideTimer: ReturnType<typeof setTimeout> | undefined;
  /** Unmuted only for as long as this is held. */
  let aside = false;
  let wasAside = false;
  let hintTimer: ReturnType<typeof setTimeout> | null = null;

  const state = () => app.store.getState();

  function startAside(): void {
    aside = true;
    app.setMute(false);
  }

  function begin(pointer: number | null, startY = 0): void {
    if (hold) return;
    wasAside = false;
    const { prefs, pttLocked, localMuted, localForceMuted } = state();
    const started: Hold = { pointer, startY, startedAt: performance.now() };
    if (prefs.pushToTalk) {
      if (pttLocked) {
        app.setPttActive(false);
        return;
      }
      hold = started;
      if (!app.startTalking()) hold = null;
      update(state());
    } else if (localMuted && !localForceMuted) {
      hold = started;
      if (pointer === null) startAside();
      else asideTimer = setTimeout(startAside, ASIDE_MS);
    }
  }

  function end(pointer: number | null): void {
    if (!hold || hold.pointer !== pointer) return;
    const heldMs = performance.now() - hold.startedAt;
    hold = null;
    clearTimeout(asideTimer);
    if (aside) {
      aside = false;
      wasAside = true;
      app.setMute(true);
      return;
    }
    if (!state().prefs.pushToTalk) return;
    app.setPttActive(false);
    if (pointer !== null && heldMs < TAP_MS) showHint();
  }

  function slide(e: PointerEvent): void {
    if (!hold || hold.pointer !== e.pointerId || !state().pttActive) return;
    const pull = Math.max(0, Math.min(1, (hold.startY - e.clientY) / LOCK_PX));
    lock.style.setProperty('--pull', pull.toFixed(2));
    if (pull < 1) return;
    hold = null;
    app.lockPtt();
  }

  function showHint(): void {
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = setTimeout(() => {
      hintTimer = null;
      update(state());
    }, HINT_MS);
    update(state());
  }

  /** The finger's "up" never arrives when another app takes over the screen. */
  function letGo(): void {
    if (hold) end(hold.pointer);
  }
  document.addEventListener('visibilitychange', () => document.hidden && letGo(), { signal: listeners.signal });
  // Switching windows swallows the key-up, which would leave you on the air.
  window.addEventListener('blur', () => end(null), { signal: listeners.signal });

  function wire(el: HTMLElement): void {
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      begin(e.pointerId, e.clientY);
      // From here the finger may wander off the button without ending the hold.
      if (hold) el.setPointerCapture?.(e.pointerId);
    });
    el.addEventListener('pointermove', slide);
    for (const over of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      el.addEventListener(over, (e) => end(e.pointerId));
    }
    // A long press would open a menu or select text.
    el.addEventListener('contextmenu', (e) => e.preventDefault());

    const isPress = (e: KeyboardEvent) => state().prefs.pushToTalk && (e.key === ' ' || e.key === 'Enter');
    el.addEventListener('keydown', (e) => {
      if (!isPress(e)) return;
      e.preventDefault();
      if (!e.repeat) begin(null);
    });
    el.addEventListener('keyup', (e) => {
      if (!isPress(e)) return;
      e.preventDefault();
      end(null);
    });
    el.addEventListener('blur', () => end(null));
    el.addEventListener('click', (e) => {
      // Zero clicks: a screen reader, which can press a button but not hold it.
      const pressed = e.detail === 0;
      const { prefs, pttActive, localMuted } = state();
      if (!prefs.pushToTalk) {
        if (pressed || !wasAside) app.setMute(!localMuted);
      } else if (pressed) {
        if (pttActive) app.setPttActive(false);
        else if (app.startTalking()) app.lockPtt();
      }
    });
  }

  function update(now: AppState): void {
    applyColor(lock, now.prefs.color);
    const offered = now.pttActive && !now.pttLocked && !!hold && hold.pointer !== null;
    if (lock.hidden && offered) lock.style.setProperty('--pull', '0');
    lock.hidden = !offered;
    hint.hidden = offered || !(hintTimer || now.talkingWhileMuted);
    if (!hint.hidden) setText(hint, hintTimer ? HOLD_HINT : MUTED_HINT);
  }

  return {
    lock,
    hint,
    wire,
    press: () => begin(null),
    release: () => end(null),
    update,
    destroy() {
      listeners.abort();
      clearTimeout(asideTimer);
      if (hintTimer) clearTimeout(hintTimer);
    },
  };
}
