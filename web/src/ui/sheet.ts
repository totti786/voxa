import { motionAllowed } from './dom.js';

/** Matches the width in styles.css below which dialogs and chat become sheets. */
const SHEETS = '(max-width: 860px)';
const FAR_PX = 110;
const FLICK_PX = 24;
const FLICK_PX_PER_MS = 0.6;
const SETTLE_MS = 200;
/** Anything smaller is a browser's own bar sliding in or out. */
const KEYBOARD_PX = 120;

export function sheetsInUse(): boolean {
  return window.matchMedia?.(SHEETS).matches ?? false;
}

/** On a phone, let a sheet be pulled down by its head to close it. */
export function pullToClose(sheet: HTMLElement, head: HTMLElement, close: () => void): void {
  let start: { id: number; y: number; at: number } | null = null;
  let pulled = 0;

  function settle(closing: boolean): void {
    start = null;
    const finish = () => {
      sheet.style.transition = '';
      sheet.style.transform = '';
      if (closing) close();
    };
    if (!motionAllowed()) {
      finish();
      return;
    }
    sheet.style.transition = `transform ${SETTLE_MS}ms var(--swift)`;
    sheet.style.transform = closing ? 'translateY(100%)' : 'none';
    setTimeout(finish, SETTLE_MS);
  }

  head.addEventListener('pointerdown', (e) => {
    if (start || e.button !== 0 || !sheetsInUse() || (e.target as Element).closest('button')) return;
    start = { id: e.pointerId, y: e.clientY, at: performance.now() };
    pulled = 0;
    head.setPointerCapture?.(e.pointerId);
  });
  head.addEventListener('pointermove', (e) => {
    if (start?.id !== e.pointerId) return;
    pulled = Math.max(0, e.clientY - start.y);
    sheet.style.transition = 'none';
    sheet.style.transform = `translateY(${pulled}px)`;
  });
  head.addEventListener('pointerup', (e) => {
    if (start?.id !== e.pointerId) return;
    const speed = pulled / Math.max(1, performance.now() - start.at);
    settle(pulled > FAR_PX || (pulled > FLICK_PX && speed > FLICK_PX_PER_MS));
  });
  head.addEventListener('pointercancel', (e) => start?.id === e.pointerId && settle(false));
}

/**
 * iPhones lay the keyboard over the page instead of making room for it, so its
 * height goes to the stylesheet for sheets to stand on. Returns the way to stop.
 */
export function watchKeyboard(): () => void {
  const view = window.visualViewport;
  if (!view) return () => {};
  const root = document.documentElement;
  const measure = () => {
    if (view.scale > 1.05) return; // Zoomed in, which looks the same from here.
    const covered = root.clientHeight - view.height - view.offsetTop;
    root.style.setProperty('--keyboard', `${covered > KEYBOARD_PX ? Math.round(covered) : 0}px`);
  };
  view.addEventListener('resize', measure);
  view.addEventListener('scroll', measure);
  return () => {
    view.removeEventListener('resize', measure);
    view.removeEventListener('scroll', measure);
  };
}
