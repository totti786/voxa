import type { VoiceApp } from '../app.js';

interface NetworkInformation extends EventTarget {
  type?: string;
}

/** Tell a call what a phone does to the page it is on. Returns the way to stop. */
export function watchPage(app: VoiceApp): () => void {
  const listening = new AbortController();
  const { signal } = listening;

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void app.handleForegroundResume();
  }, { signal });
  // Android froze the page and has thawed it, without it being in front yet.
  document.addEventListener('resume', () => void app.handleForegroundResume(), { signal });
  // Closing or reloading, as opposed to going to the background.
  window.addEventListener('pagehide', (e) => {
    if (!e.persisted) app.handlePageClosing();
  }, { signal });
  window.addEventListener('online', () => app.handleNetworkChange(), { signal });

  const network = (navigator as Navigator & { connection?: NetworkInformation }).connection;
  let networkType = network?.type;
  network?.addEventListener?.('change', () => {
    // It also reports every change in speed; only another network matters.
    if (network.type === networkType) return;
    networkType = network.type;
    if (networkType !== 'none') app.handleNetworkChange();
  }, { signal });

  // Any tap may start sound the browser was holding back.
  document.addEventListener('pointerdown', () => {
    const { phase, inVoice } = app.store.getState();
    if (phase === 'room' && inVoice) app.wakeAudio();
  }, { passive: true, signal });

  return () => listening.abort();
}
