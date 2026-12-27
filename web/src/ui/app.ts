import type { VoiceApp, AppState } from '../app.js';
import { createLobby } from './lobby.js';
import { createRoom } from './room.js';
import { h, motionAllowed, setText } from './dom.js';
import { watchKeyboard } from './sheet.js';

export interface Screen {
  el: HTMLElement;
  update(state: AppState): void;
  /** A font arrived, so names measured with the stand-in need measuring again. */
  refit(): void;
  destroy(): void;
}

function applyTheme(state: AppState): void {
  const { theme } = state.prefs;
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  // The strip around a phone's clock should match the page.
  const page = getComputedStyle(document.documentElement).getPropertyValue('--page').trim();
  if (page) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', page);
}

/** Mount Voxa. Returns the way to take it down again. */
export function renderApp(container: HTMLElement, app: VoiceApp): () => void {
  const notice = h('div', { class: 'notice', role: 'status', hidden: true });
  container.replaceChildren(notice);

  let screen: Screen | null = null;
  let showing: 'lobby' | 'room' | null = null;

  function swap(next: 'lobby' | 'room'): void {
    screen?.destroy();
    screen?.el.remove();
    screen = next === 'room' ? createRoom(app) : createLobby(app);
    container.prepend(screen.el);
    screen.update(app.store.getState());
  }

  function update(state: AppState): void {
    applyTheme(state);
    const next = state.phase === 'room' ? 'room' : 'lobby';
    if (next !== showing) {
      const first = showing === null;
      showing = next;
      // Your own block of colour travels from the lobby to its place in the room.
      if (!first && motionAllowed() && 'startViewTransition' in document && !document.hidden) {
        document.startViewTransition(() => swap(showing!));
      } else {
        swap(next);
      }
    } else {
      screen?.update(state);
    }

    notice.hidden = !state.notice;
    if (state.notice) setText(notice, state.notice.text);
  }

  const unsubscribe = app.store.subscribe(update);
  const lightMode = window.matchMedia?.('(prefers-color-scheme: light)');
  const onScheme = () => applyTheme(app.store.getState());
  lightMode?.addEventListener?.('change', onScheme);
  const onFonts = () => screen?.refit();
  document.fonts?.addEventListener?.('loadingdone', onFonts);
  const stopKeyboard = watchKeyboard();
  update(app.store.getState());

  return () => {
    unsubscribe();
    stopKeyboard();
    document.fonts?.removeEventListener?.('loadingdone', onFonts);
    lightMode?.removeEventListener?.('change', onScheme);
    screen?.destroy();
    container.replaceChildren();
  };
}
