/**
 * How another app opens a room of its own. The host makes up a secret; the room
 * is a fingerprint of it, and everyone else gets a ticket the host made from it.
 * The server checks the same sums in server/src/room/access.ts.
 */
const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A new secret for a new room. Keep it on the host's device: whoever has it is the host. */
export function newSecret(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function roomFor(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`voxa-room:${secret}`));
  return `app:${base64url(new Uint8Array(digest))}`;
}

/** What one person needs to get in as `user`, and as nobody else. */
export async function ticketFor(secret: string, user: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(user))));
}


