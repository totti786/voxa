/**
 * The call this tab is in, so it can get back in when a phone throws the page
 * away in the background or a pull on the screen reloads it. It is kept for this
 * tab only and gone once you leave.
 */
export interface SavedCall {
  roomId: string;
  /** Lets the server drop the place still held for the page that is gone. */
  sessionId: string;
  password?: string;
  muted: boolean;
  /** When the tab was last known to be in the call. */
  at: number;
}

const KEY = 'voxa-call';
/** After this long you'd be surprised to find yourself on the air again. */
const STILL_CURRENT_MS = 10 * 60_000;

export function saveCall(call: Omit<SavedCall, 'at'>, now = Date.now()): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ ...call, at: now }));
  } catch {
    // Then a reload simply leads to the lobby.
  }
}

export function forgetCall(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was kept either.
  }
}

/** The call to go back to, once: it is forgotten as it is read. */
export function takeSavedCall(now = Date.now()): SavedCall | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as SavedCall | null;
    forgetCall();
    if (!saved || typeof saved.roomId !== 'string' || !(now - saved.at < STILL_CURRENT_MS)) return null;
    return saved;
  } catch {
    return null;
  }
}

/** A duplicated tab gets a copy of the note above, but only one tab can hold this. */
export async function isOnlyTabInCall(): Promise<boolean> {
  if (!navigator.locks) return true;
  return navigator.locks.request(LOCK, { ifAvailable: true }, (lock) => lock !== null).catch(() => true);
}

const LOCK = 'voxa-in-call';

/** Mark this tab as the one in a call. Returns the way to stop. */
export function markInCall(): () => void {
  let release = () => {};
  const done = new Promise<void>((resolve) => (release = resolve));
  void navigator.locks?.request(LOCK, { mode: 'shared' }, () => done).catch(() => {});
  return release;
}
