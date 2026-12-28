/**
 * A hidden room is one the server never lists. Its id is the name people see and
 * a code nobody can guess, so having its link is the only way in.
 * server/src/room/access.ts knows these ids by the same pattern.
 */
const CODE_PATTERN = /~[a-z2-7]{12}$/;
const LETTERS = 'abcdefghijklmnopqrstuvwxyz234567';
/** Leaves space for the code within the 64 characters of a room id. */
export const MAX_ROOM_NAME = 50;

export function isHiddenRoom(roomId: string): boolean {
  return CODE_PATTERN.test(roomId);
}

export function hiddenRoomId(name: string): string {
  const code = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => LETTERS[byte % LETTERS.length]);
  return `${name}~${code.join('')}`;
}

/** What to call a room on screen. */
export function roomName(roomId: string): string {
  return roomId.replace(CODE_PATTERN, '');
}
