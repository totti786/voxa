import http from 'http';
import type { AddressInfo } from 'net';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequestHandler } from '../../src/http/rooms.js';
import { joinRoom, leaveRoom } from '../../src/room/manager.js';
import { roomState } from '../../src/room/state.js';

const CREATOR = 'creator-client-0001';
const STRANGER = 'stranger-client-0001';

describe('rooms api', () => {
  let server: http.Server;
  let base: string;

  beforeAll(async () => {
    server = http.createServer(createRequestHandler());
    server.keepAliveTimeout = 0; // On a busy machine a test can outwait the default and reuse a closed connection.
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/rooms`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const send = (method: string, url: string, body: unknown) =>
    fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  it('creates a room and says why a second one with the same name fails', async () => {
    expect((await send('POST', base, { roomId: 'api-room', maxUsers: 4, client_id: CREATOR })).status).toBe(201);
    const again = await send('POST', base, { roomId: 'api-room', client_id: STRANGER });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'room_exists' });
  });

  it('lists occupancy and colours but never names', async () => {
    joinRoom('listed-room', 'listed-p1', 'Alice', 'ws', undefined, CREATOR, { color: 3 });
    const rooms = (await (await fetch(base)).json()) as Array<Record<string, unknown>>;
    const room = rooms.find((r) => r.id === 'listed-room');
    expect(room).toMatchObject({ peerCount: 1, colors: [3], unclaimed: false });
    expect(JSON.stringify(rooms)).not.toContain('Alice');
    expect(JSON.stringify(rooms)).not.toContain(CREATOR);
  });

  it('never lists a hidden room, and finds it only for someone who has its id', async () => {
    const id = 'quiet corner~abcdefgh2345';
    expect((await send('POST', base, { roomId: id, client_id: CREATOR })).status).toBe(201);
    joinRoom(id, 'hidden-p1', 'Alice', 'ws', undefined, CREATOR, { color: 2 });
    expect(await (await fetch(base)).text()).not.toContain('quiet corner');

    const find = async (ids: unknown) => (await send('POST', `${base}/find`, { ids })).json();
    expect(await find([id, id, 'gone~abcdefgh2345'])).toEqual([expect.objectContaining({ id, peerCount: 1, colors: [2] })]);
    expect(await find(['quiet corner', 'quiet corner~aaaaaaaaaaaa'])).toEqual([]);
    expect(await find(['listed-room'])).toEqual([]);
    for (const wrong of ['x', [1], Array(21).fill(id)]) expect((await send('POST', `${base}/find`, { ids: wrong })).status).toBe(400);
  });

  it('keeps a room hidden when its link opens it again after it was removed', () => {
    joinRoom('back again~abcdefgh2345', 'p9', 'Alice', 'ws');
    expect(roomState.getRooms().some((room) => room.id.startsWith('back again'))).toBe(false);
  });

  it('lets only the creator remove a room, and only when it is empty', async () => {
    const url = `${base}/${encodeURIComponent('my room')}`;
    roomState.createRoom('my room', undefined, 10, CREATOR);
    joinRoom('my room', 'p1', 'Alice', 'ws', undefined, CREATOR);

    expect((await send('DELETE', url, { client_id: STRANGER })).status).toBe(403);
    expect((await send('DELETE', url, { client_id: CREATOR })).status).toBe(409);
    leaveRoom('my room', 'p1');
    expect((await send('DELETE', url, { client_id: CREATOR })).status).toBe(200);
    expect(roomState.getRoom('my room')).toBeUndefined();
    expect((await send('DELETE', url, { client_id: CREATOR })).status).toBe(404);
  });

  it('lets anyone clear an old open room with no creator, but not a locked one', async () => {
    roomState.createRoom('old-open');
    roomState.createRoom('old-locked', 'secret');
    expect((await send('DELETE', `${base}/old-open`, { client_id: STRANGER })).status).toBe(200);
    expect((await send('DELETE', `${base}/old-locked`, { client_id: STRANGER })).status).toBe(403);
  });
});
