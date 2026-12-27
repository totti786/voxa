import { Capacitor } from '@capacitor/core';

const DEPLOYMENT = 'https://voxa.deshli.site';

let isNative = false;
try {
  isNative = Capacitor.isNativePlatform();
} catch (_) {}
export const isNativeApp = isNative;

/** Native builds talk to a named deployment; the web build to whatever served it. */
export const SERVER_BASE = isNative ? DEPLOYMENT : '';

export function signalingUrl(): string {
  const base = new URL(SERVER_BASE || window.location.origin);
  return `${base.protocol === 'https:' ? 'wss:' : 'ws:'}//${base.host}/ws`;
}

const ROOM_PATH = '/r/';

export function roomLink(roomId: string): string {
  return `${SERVER_BASE || window.location.origin}${ROOM_PATH}${encodeURIComponent(roomId)}`;
}

/** The room named by the address bar, when the page was opened from an invite. */
export function invitedRoom(path = window.location.pathname): string | null {
  if (!path.startsWith(ROOM_PATH)) return null;
  try {
    const room = decodeURIComponent(path.slice(ROOM_PATH.length)).trim();
    return room && room.length <= 64 ? room : null;
  } catch {
    return null;
  }
}

/** Keep the address bar on the room, so a reload or a copied address leads back to it. */
export function showRoomInAddress(roomId: string | null): void {
  if (isNative) return;
  window.history.replaceState(window.history.state, '', roomId ? `${ROOM_PATH}${encodeURIComponent(roomId)}` : '/');
}
