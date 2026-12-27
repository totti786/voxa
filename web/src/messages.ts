/** Server codes in words that say what happened and what to do about it. */

export function joinErrorText(code: string, roomId: string): string {
  switch (code) {
    case 'wrong_password':
      return 'That password is not right. Check it and try again.';
    case 'room_full':
      return `${roomId} is full. Try again when someone leaves.`;
    case 'banned':
      return `You were removed from ${roomId}. You can go back in a few minutes.`;
    case 'kicked':
      return `The owner of ${roomId} removed you. You can go back in 5 minutes.`;
    case 'version':
      return 'This copy of Voxa is out of date. Reload to get the new one.';
    case 'unreachable':
      return 'The server is not answering. Check your connection and try again.';
    default:
      return `Could not join ${roomId}. Try again.`;
  }
}

export function noticeForServerError(code: string): string | null {
  switch (code) {
    case 'chat_rate_limited':
      return 'That was a lot of messages at once. Wait a few seconds, then send it again.';
    case 'force_muted':
      return 'The room owner muted you. They can lift it.';
    case 'not_owner':
      return 'Only the room owner can do that.';
    case 'produce_failed':
      return 'Others can’t hear you. Leave and join again to fix it.';
    default:
      return null;
  }
}

export function createRoomError(code: string): string {
  switch (code) {
    case 'room_exists':
      return 'There is already a room with this name. Pick another.';
    case 'invalid_room':
      return 'Room names can be up to 64 characters.';
    case 'unreachable':
      return 'The server is not answering. Check your connection and try again.';
    default:
      return 'Could not make the room. Try again.';
  }
}

export function removeRoomError(code: string): string {
  switch (code) {
    case 'room_in_use':
      return 'Someone just joined this room, so it stays.';
    case 'not_owner':
      return 'Only the person who made this room can remove it.';
    case 'not_found':
      return 'This room is already gone.';
    default:
      return 'Could not remove the room. Try again.';
  }
}
