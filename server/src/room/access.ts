import crypto from 'crypto';

/**
 * Rooms another app opens for its own people. Whoever opens one makes up a
 * secret; the room's id is a fingerprint of that secret, so holding it proves
 * who the host is. Everyone else gets a ticket from the host, good for one
 * person. Voxa never has to know the app's users.
 *
 * web/src/embed/access.ts makes the same ids and tickets in the browser.
 */
export const PRIVATE_PREFIX = 'app:';

const SECRET_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_USER_LENGTH = 64;

export interface Access {
  /** Who this is to the app, for example a player number. */
  user: string;
  secret?: string;
  ticket?: string;
  /** Set by the host: only they may post chat, on behalf of the others. */
  hostChat?: boolean;
}

export function parseAccess(value: unknown): Access | null {
  if (typeof value !== 'object' || value === null) return null;
  const { user, secret, ticket, host_chat } = value as Record<string, unknown>;
  if (!isUser(user)) return null;
  if (typeof secret === 'string' && SECRET_PATTERN.test(secret)) return { user, secret, hostChat: host_chat === true };
  if (typeof ticket === 'string' && TICKET_PATTERN.test(ticket)) return { user, ticket };
  return null;
}

export function isUser(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_USER_LENGTH;
}

export function isPrivateId(roomId: string): boolean {
  return roomId.startsWith(PRIVATE_PREFIX);
}

const HIDDEN_PATTERN = /~[a-z2-7]{12}$/;

/** A room people only reach by its link, see web/src/hidden.ts. Never listed. */
export function isHiddenId(roomId: string): boolean {
  return HIDDEN_PATTERN.test(roomId);
}

export function privateRoomId(secret: string): string {
  return PRIVATE_PREFIX + crypto.createHash('sha256').update(`voxa-room:${secret}`).digest('base64url');
}

export function ticketFor(secret: string, user: string): string {
  return crypto.createHmac('sha256', secret).update(user).digest('base64url');
}

export function ticketFits(secret: string, user: string, ticket: string): boolean {
  const expected = Buffer.from(ticketFor(secret, user));
  const given = Buffer.from(ticket);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}
