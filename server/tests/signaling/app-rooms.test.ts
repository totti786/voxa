import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { createSignalingServer } from '../../src/signaling/server.js';
import { createWorker } from '../../src/sfu/worker.js';
import { roomState } from '../../src/room/state.js';
import { privateRoomId, ticketFor } from '../../src/room/access.js';

type Message = Record<string, any>;

class Client {
  messages: Message[] = [];
  private waiting: Array<{ type: string; resolve: (msg: Message) => void }> = [];
  constructor(readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Message;
      const index = this.waiting.findIndex((w) => w.type === msg.type);
      if (index >= 0) this.waiting.splice(index, 1)[0].resolve(msg);
      else this.messages.push(msg);
    });
  }
  next(type: string): Promise<Message> {
    const index = this.messages.findIndex((m) => m.type === type);
    if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0]);
    return new Promise((resolve) => this.waiting.push({ type, resolve }));
  }
  seen = (type: string) => this.messages.filter((m) => m.type === type);
  send = (msg: Message) => this.ws.send(JSON.stringify(msg));
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const CAFE = 'https://cafe.example';
const HOME = 'https://voxa.example';

describe('private rooms for other apps', () => {
  const PORT = 19996;
  let wss: ReturnType<typeof createSignalingServer>;
  let rooms = 0;
  const newSecret = () => `a-secret-nobody-could-guess-${++rooms}`;

  beforeAll(async () => {
    process.env.RTC_MIN_PORT = '25800';
    process.env.RTC_MAX_PORT = '25900';
    await createWorker();
    wss = createSignalingServer({ port: PORT, allowedOrigins: [HOME], appOrigins: [CAFE], holdMs: 300, awayAfterMs: 100 });
  });
  afterAll(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });

  function open(origin = CAFE): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${PORT}`, { origin });
      const client = new Client(ws);
      ws.on('open', () => resolve(client));
      ws.on('error', reject);
    });
  }
  async function ask(room: string, name: string, extra: Message, origin = CAFE): Promise<Client> {
    const client = await open(origin);
    const page = `page-${Math.random().toString(36).slice(2)}`.padEnd(20, '0');
    client.send({ type: 'join', room, display_name: name, client_id: page, session_id: page, resumable: true, audio: false, ...extra });
    return client;
  }
  async function enter(room: string, name: string, access: Message, extra: Message = {}) {
    const client = await ask(room, name, { access, ...extra });
    const joined = await client.next('joined');
    return Object.assign(client, { id: joined.self_peer_id as string, joined });
  }
  const host = (secret: string, extra: Message = {}) => enter(privateRoomId(secret), 'Host', { user: '0', secret, ...extra });
  const guest = (secret: string, user: string, extra: Message = {}) =>
    enter(privateRoomId(secret), `Guest ${user}`, { user, ticket: ticketFor(secret, user) }, extra);
  const refused = async (room: string, extra: Message, origin = CAFE) => (await (await ask(room, 'Eve', extra, origin)).next('error')).message;

  it('knows people by the names the app gave them', async () => {
    const secret = newSecret();
    const owner = await host(secret);
    const lina = await guest(secret, '3');
    expect(owner.joined.is_owner).toBe(true);
    expect(lina.joined).toMatchObject({ is_owner: false, peers: [{ user: '0', audio: false }] });
    expect((await owner.next('peer_joined')).peer).toMatchObject({ user: '3', audio: false });
  });

  it('lets nobody pass for someone else, or for the host', async () => {
    const secret = newSecret();
    const room = privateRoomId(secret);
    await host(secret);
    expect(await refused(room, { access: { user: '4', ticket: ticketFor(secret, '3') } })).toBe('bad_ticket');
    expect(await refused(room, { access: { user: '0', secret: newSecret() } })).toBe('bad_ticket');
    expect(await refused(room, {})).toBe('bad_ticket');
  });

  it('is only for sites it was told about, and those get nothing else', async () => {
    const secret = newSecret();
    expect(await refused(privateRoomId(secret), { access: { user: '0', secret } }, HOME)).toBe('app_refused');
    expect(await refused('General', {})).toBe('app_refused');
    const stranger = await open('https://elsewhere.example');
    await new Promise((resolve) => stranger.ws.on('close', resolve));
  });

  it('never shows up in the list, and waits for its host to open it', async () => {
    const secret = newSecret();
    const room = privateRoomId(secret);
    expect(await refused(room, { access: { user: '1', ticket: ticketFor(secret, '1') } })).toBe('no_room');
    await host(secret);
    await guest(secret, '1');
    expect(roomState.getRooms().some((r) => r.id === room)).toBe(false);
    expect(roomState.removeRoom(room, 'someone-with-a-long-id')).toBe('not_found');
  });

  it('gives the host their room back, and nobody else meanwhile', async () => {
    const secret = newSecret();
    const first = await host(secret);
    const lina = await guest(secret, '1');
    first.send({ type: 'leave' });
    await lina.next('peer_left');
    await wait(30);
    expect(lina.seen('ownership_changed')).toEqual([]);
    lina.send({ type: 'remove_user', user: '0' });
    expect((await lina.next('error')).message).toBe('not_owner');
    expect((await host(secret)).joined.is_owner).toBe(true);
  });

  it('keeps an empty room for a host who comes right back', async () => {
    const secret = newSecret();
    const first = await host(secret);
    first.send({ type: 'mute_user', user: '1', muted: true });
    first.send({ type: 'chat', text: 'still there' });
    first.send({ type: 'leave' });
    await wait(50);
    const again = await host(secret);
    expect(again.joined.chat).toMatchObject([{ user: '0', name: 'Host', text: 'still there' }]);
    expect((await guest(secret, '1')).joined.force_muted).toBe(true);
  });

  it('replaces someone who connects twice, and tells the first page', async () => {
    const secret = newSecret();
    await host(secret);
    const phone = await guest(secret, '2');
    const laptop = await guest(secret, '2');
    expect((await phone.next('kicked')).reason).toBe('replaced');
    expect(laptop.joined.peers).toHaveLength(1);
    expect(roomState.getPeers(privateRoomId(secret))).toHaveLength(2);
  });

  it('keeps a host mute through a reload, and lifts it when told', async () => {
    const secret = newSecret();
    const owner = await host(secret);
    const before = await guest(secret, '1');
    owner.send({ type: 'mute_user', user: '1', muted: true });
    expect((await before.next('peer_force_muted')).muted).toBe(true);
    const after = await guest(secret, '1');
    expect(after.joined.force_muted).toBe(true);
    after.send({ type: 'mute', muted: false });
    expect((await after.next('error')).message).toBe('force_muted');
    owner.send({ type: 'mute_user', user: '1', muted: false });
    expect((await after.next('peer_force_muted')).muted).toBe(false);
  });

  it('keeps a removed person out for good', async () => {
    const secret = newSecret();
    const owner = await host(secret);
    const lina = await guest(secret, '1');
    owner.send({ type: 'remove_user', user: '1' });
    expect((await lina.next('kicked')).reason).toBe('kicked_by_owner');
    expect(await refused(privateRoomId(secret), { access: { user: '1', ticket: ticketFor(secret, '1') } })).toBe('banned');
  });

  it('opens audio only for those who ask, and closes it again', async () => {
    const secret = newSecret();
    const room = privateRoomId(secret);
    const owner = await host(secret);
    const lina = await guest(secret, '1');
    expect(lina.seen('transport_params')).toEqual([]);
    expect(roomState.getPeer(room, lina.id)!.sendTransport).toBeUndefined();

    lina.send({ type: 'start_audio' });
    await lina.next('audio_started');
    expect(lina.seen('transport_params')).toHaveLength(2);
    expect(await owner.next('peer_audio')).toMatchObject({ peer_id: lina.id, audio: true });
    const { sendTransport, recvTransport } = roomState.getPeer(room, lina.id)!;

    lina.send({ type: 'stop_audio' });
    await lina.next('audio_stopped');
    expect(await owner.next('peer_audio')).toMatchObject({ peer_id: lina.id, audio: false });
    expect([sendTransport!.closed, recvTransport!.closed]).toEqual([true, true]);

    lina.send({ type: 'start_audio' });
    await lina.next('audio_started');
    expect(roomState.getPeer(room, lina.id)!.sendTransport!.closed).toBe(false);
  });

  it('opens one set of audio, however often it is asked', async () => {
    const secret = newSecret();
    await host(secret);
    const eager = await guest(secret, '1');
    for (let i = 0; i < 5; i++) eager.send({ type: 'start_audio' });
    await eager.next('audio_started');
    await wait(100);
    expect(eager.seen('transport_params')).toHaveLength(2);
  });

  it('gives the place back after a drop, without audio too', async () => {
    const secret = newSecret();
    const room = privateRoomId(secret);
    const owner = await host(secret);
    const lina = await guest(secret, '1', { client_id: 'lina-client-0000001', session_id: 'lina-session-000001' });
    lina.ws.terminate();
    const back = await open();
    back.send({ type: 'resume', room, session_id: 'lina-session-000001' });
    expect(await back.next('resumed')).toMatchObject({ self_peer_id: lina.id, audio: false, consumers: [] });
    expect(owner.seen('peer_left')).toEqual([]);
  });

  it('lets only the host post when asked to, for whoever wrote it', async () => {
    const secret = newSecret();
    const owner = await host(secret, { host_chat: true });
    const lina = await guest(secret, '1');
    lina.send({ type: 'chat', text: 'the answer is tea' });
    expect((await lina.next('error')).message).toBe('host_only');
    owner.send({ type: 'chat', text: 'hello', as: '1' });
    expect(await lina.next('chat')).toMatchObject({ user: '1', name: 'Guest 1', text: 'hello' });
  });
});
