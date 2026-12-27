import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { createSignalingServer } from '../../src/signaling/server.js';
import { createWorker } from '../../src/sfu/worker.js';
import { roomState } from '../../src/room/state.js';
import { privateRoomId, ticketFor } from '../../src/room/access.js';

type Message = Record<string, any>;
const PORT = 19995;
const CAFE = 'https://cafe.example';
const SECRET = 'a-secret-nobody-could-guess';
const ROOM = privateRoomId(SECRET);

/** With ports for one voice only. */
describe('when there is no room for another voice', () => {
  let wss: ReturnType<typeof createSignalingServer>;
  beforeAll(async () => {
    process.env.RTC_MIN_PORT = '25990';
    process.env.RTC_MAX_PORT = '25991';
    await createWorker();
    wss = createSignalingServer({ port: PORT, appOrigins: [CAFE] });
  });
  afterAll(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });

  async function join(msg: Message) {
    const ws = new WebSocket(`ws://localhost:${PORT}`, { origin: CAFE });
    const queue: Message[] = [];
    let wake = () => {};
    ws.on('message', (raw) => {
      queue.push(JSON.parse(raw.toString()));
      wake();
    });
    await new Promise((resolve) => ws.on('open', resolve));
    const send = (m: Message) => ws.send(JSON.stringify(m));
    const next = async (...types: string[]): Promise<Message> => {
      for (;;) {
        const index = queue.findIndex((m) => types.includes(m.type));
        if (index >= 0) return queue.splice(index, 1)[0];
        await new Promise<void>((resolve) => (wake = resolve));
      }
    };
    send({ type: 'join', display_name: 'Someone', client_id: `client-${msg.room.length}-${Math.random()}`.replace('.', '-').padEnd(20, '0'), ...msg });
    return { send, next, first: await next('joined', 'error') };
  }

  it('keeps people in the room without a voice, and lets them in once one is free', async () => {
    const host = await join({ room: ROOM, audio: false, access: { user: '0', secret: SECRET } });
    const guest = await join({ room: ROOM, audio: false, access: { user: '1', ticket: ticketFor(SECRET, '1') } });
    host.send({ type: 'start_audio' });
    await host.next('audio_started');

    guest.send({ type: 'start_audio' });
    expect((await guest.next('audio_started', 'error')).message).toBe('audio_unavailable');
    expect(roomState.getPeers(ROOM)).toHaveLength(2);

    host.send({ type: 'stop_audio' });
    await host.next('audio_stopped');
    guest.send({ type: 'start_audio' });
    expect((await guest.next('audio_started', 'error')).type).toBe('audio_started');
  });

  it('turns an ordinary visitor away cleanly, leaving nobody behind', async () => {
    const visitor = await join({ room: 'Busy' });
    expect(visitor.first).toMatchObject({ type: 'error', message: 'join_failed' });
    expect(roomState.getPeers('Busy')).toEqual([]);
  });
});
