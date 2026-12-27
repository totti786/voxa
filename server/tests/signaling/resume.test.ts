import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { createSignalingServer } from '../../src/signaling/server.js';
import { createWorker } from '../../src/sfu/worker.js';
import { roomState } from '../../src/room/state.js';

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
const session = (name: string) => `${name.toLowerCase()}-open-page-0001`;

describe('coming back after a dropped connection', () => {
  const PORT = 19997;
  let wss: ReturnType<typeof createSignalingServer>;

  beforeAll(async () => {
    process.env.RTC_MIN_PORT = '25600';
    process.env.RTC_MAX_PORT = '25700';
    await createWorker();
    wss = createSignalingServer({ port: PORT, holdMs: 1200, awayAfterMs: 120, answerMs: 150, heartbeatMs: 50, idleTimeoutMs: 900, idleCheckIntervalMs: 40 });
  });
  afterAll(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });

  function connect(options = {}): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${PORT}`, options);
      const client = new Client(ws);
      ws.on('open', () => resolve(client));
      ws.on('error', reject);
    });
  }

  async function join(room: string, name: string, extra: Message = {}) {
    const client = await connect();
    client.send({ type: 'join', room, display_name: name, client_id: `${name.toLowerCase()}-client-000001`, session_id: session(name), resumable: true, ...extra });
    const joined = await client.next('joined');
    return Object.assign(client, { id: joined.self_peer_id as string, joined });
  }

  async function resume(room: string, name: string, extra: Message = {}): Promise<Client> {
    const client = await connect();
    client.send({ type: 'resume', room, session_id: session(name), ...extra });
    return client;
  }

  it('gives the same place back without anyone hearing about it', async () => {
    const alice = await join('quiet', 'Alice');
    const bob = await join('quiet', 'Bob', { muted: true });
    const before = roomState.getPeer('quiet', bob.id)!.sendTransport;
    bob.ws.terminate();
    const back = await resume('quiet', 'Bob');
    expect(await back.next('resumed')).toMatchObject({ self_peer_id: bob.id, is_owner: false, muted: true, force_muted: false, consumers: [] });
    await wait(200);
    expect(roomState.getPeer('quiet', bob.id)!.sendTransport).toBe(before);
    expect(before!.closed).toBe(false);
    expect([...alice.seen('peer_left'), ...alice.seen('peer_away')]).toEqual([]);
  });

  it('takes over from a connection that still looks open', async () => {
    const alice = await join('stale', 'Alice');
    const back = await resume('stale', 'Alice');
    expect((await back.next('resumed')).self_peer_id).toBe(alice.id);
    back.send({ type: 'leave' });
    await vi.waitFor(() => expect(roomState.getPeers('stale')).toHaveLength(0));
  });

  it('says someone is away after a moment, and that they are back', async () => {
    const alice = await join('away', 'Alice');
    const bob = await join('away', 'Bob');
    bob.ws.terminate();
    expect(await alice.next('peer_away')).toMatchObject({ peer_id: bob.id, away: true });
    const late = await join('away', 'Cleo');
    expect(late.joined.peers.find((p: Message) => p.id === bob.id).away).toBe(true);
    await resume('away', 'Bob');
    expect(await alice.next('peer_away')).toMatchObject({ peer_id: bob.id, away: false });
  });

  it('lets go of the place in the end', async () => {
    const alice = await join('gone', 'Alice');
    const bob = await join('gone', 'Bob');
    bob.ws.terminate();
    expect(await alice.next('peer_left')).toMatchObject({ peer_id: bob.id });
    expect((await (await resume('gone', 'Bob')).next('error')).message).toBe('resume_failed');
  });

  it('does not hold a place for a closed page, a guest who left or an older app', async () => {
    const alice = await join('left', 'Alice');
    const closes: Array<[string, Message, (c: Client) => void]> = [
      ['Bob', {}, (c) => c.ws.close(1001)],
      ['Cleo', {}, (c) => c.send({ type: 'leave' })],
      ['Dina', { resumable: undefined }, (c) => c.ws.terminate()],
    ];
    for (const [name, extra, close] of closes) {
      const guest = await join('left', name, extra);
      const started = Date.now();
      close(guest);
      expect(await alice.next('peer_left')).toMatchObject({ peer_id: guest.id });
      expect(Date.now() - started).toBeLessThan(150);
    }
  });

  it('sends the chat that was missed, and only that', async () => {
    const alice = await join('chat', 'Alice');
    const bob = await join('chat', 'Bob');
    alice.send({ type: 'chat', text: 'before' });
    const { timestamp } = await bob.next('chat');
    bob.ws.terminate();
    await wait(20);
    alice.send({ type: 'chat', text: 'while away' });
    await wait(20);
    const back = await resume('chat', 'Bob', { chat_after: timestamp });
    expect(await back.next('chat')).toMatchObject({ peer_id: alice.id, text: 'while away' });
    await wait(30);
    expect(back.seen('chat')).toEqual([]);
  });

  it('cannot be used to get around being removed', async () => {
    const alice = await join('removed', 'Alice');
    const bob = await join('removed', 'Bob');
    bob.ws.terminate();
    await wait(20);
    alice.send({ type: 'kick_peer', peer_id: bob.id });
    expect(await alice.next('peer_left')).toMatchObject({ peer_id: bob.id, reason: 'kicked' });
    const back = await resume('removed', 'Bob');
    expect((await back.next('error')).message).toBe('resume_failed');
    back.send({ type: 'join', room: 'removed', display_name: 'Bob', client_id: 'bob-client-000001' });
    expect((await back.next('error')).message).toBe('banned');
  });

  it('gives a new path for the same audio', async () => {
    const alice = await join('path', 'Alice');
    const before = roomState.getPeer('path', alice.id)!.sendTransport!.iceParameters.usernameFragment;
    alice.send({ type: 'restart_ice', direction: 'send' });
    const answer = await alice.next('ice_restarted');
    expect(answer.direction).toBe('send');
    expect(answer.iceParameters.usernameFragment).not.toBe(before);
  });

  it('keeps a page whose own timers are asleep, and holds the place of one that stopped answering', async () => {
    const alice = await join('asleep', 'Alice');
    await wait(1400);
    expect(alice.ws.readyState).toBe(WebSocket.OPEN);

    const frozen = await connect({ autoPong: false });
    frozen.send({ type: 'join', room: 'asleep', display_name: 'Bob', client_id: 'bob-client-000001', session_id: session('Bob'), resumable: true });
    const { self_peer_id } = await frozen.next('joined');
    expect(await alice.next('peer_away')).toMatchObject({ peer_id: self_peer_id, away: true });
    expect((await (await resume('asleep', 'Bob')).next('resumed')).self_peer_id).toBe(self_peer_id);
  });

  describe('in a browser that was closed and opened again', () => {
    const PHONE = 'one-and-the-same-phone';
    let tabs = 0;
    const open = (room: string, name: string, extra: Message = {}) => join(room, name, { client_id: PHONE, session_id: `a-tab-of-its-own-${++tabs}`, ...extra });
    const names = (room: string) => roomState.getPeers(room).map((peer) => peer.displayName);
    const gone = async (client: Client) => { client.ws.terminate(); await wait(40); };

    it('gives the place to whoever comes back, under any name', async () => {
      const friend = await join('again', 'Friend');
      const sami = await open('again', 'Sami');
      await gone(sami);
      expect(names('again')).toEqual(['Friend', 'Sami']);
      const omar = await open('again', 'Omar');
      expect(names('again')).toEqual(['Friend', 'Omar']);
      expect(omar.joined.peers.map((peer: Message) => peer.display_name)).toEqual(['Friend']);
      expect(await friend.next('peer_left')).toMatchObject({ peer_id: sami.id });
    });

    it('lets them back into a full room', async () => {
      roomState.createRoom('again-full', undefined, 2);
      await join('again-full', 'Friend');
      await gone(await open('again-full', 'Sami'));
      await open('again-full', 'Omar');
      expect(names('again-full')).toEqual(['Friend', 'Omar']);
    });

    it('leaves them in charge of the room, and the mutes as they were', async () => {
      const sami = await open('again-owner', 'Sami');
      const friend = await join('again-owner', 'Friend');
      sami.send({ type: 'force_mute', peer_id: friend.id, muted: true });
      await friend.next('peer_force_muted');
      await gone(sami);
      const omar = await open('again-owner', 'Omar');
      expect(omar.joined.is_owner).toBe(true);
      expect(await friend.next('ownership_changed')).toMatchObject({ peer_id: omar.id });
      expect(friend.seen('ownership_changed')).toEqual([]);
      expect(roomState.getPeer('again-owner', friend.id)!.forceMuted).toBe(true);
    });

    it('is no way around being muted by the owner', async () => {
      const owner = await join('again-muted', 'Owner');
      const sami = await open('again-muted', 'Sami');
      owner.send({ type: 'force_mute', peer_id: sami.id, muted: true });
      await sami.next('peer_force_muted');
      await gone(sami);
      const omar = await open('again-muted', 'Omar');
      expect(omar.joined.force_muted).toBe(true);
      expect(roomState.getPeer('again-muted', omar.id)).toMatchObject({ forceMuted: true, muted: true });
    });

    it('keeps both of two tabs that are really open', async () => {
      await open('again-tabs', 'Sami');
      await open('again-tabs', 'Omar');
      await wait(300);
      expect(names('again-tabs')).toEqual(['Sami', 'Omar']);
    });

    it('soon lets go of a connection that only looks open, with all that came with it', async () => {
      const dead = await connect({ autoPong: false });
      dead.send({ type: 'join', room: 'again-dead', display_name: 'Sami', client_id: PHONE, session_id: 'a-tab-with-no-network', resumable: true });
      await dead.next('joined');
      const friend = await join('again-dead', 'Friend');
      const omar = await open('again-dead', 'Omar');
      await wait(300);
      expect(names('again-dead')).toEqual(['Friend', 'Omar']);
      expect(roomState.getRoom('again-dead')!.ownerPeerId).toBe(omar.id);
      expect(friend.seen('ownership_changed')).toMatchObject([{ peer_id: omar.id }]);
    });

    it('costs nobody their place when the password is wrong or the browser another one', async () => {
      roomState.createRoom('again-locked', 'open sesame');
      await gone(await open('again-locked', 'Sami', { password: 'open sesame' }));
      const wrong = await connect();
      wrong.send({ type: 'join', room: 'again-locked', display_name: 'Omar', client_id: PHONE, session_id: 'a-tab-with-a-typo-01', password: 'open' });
      expect(await wrong.next('error')).toMatchObject({ message: 'wrong_password' });
      await join('again-locked', 'Sami', { password: 'open sesame', client_id: 'somebody-elses-phone' });
      expect(names('again-locked')).toEqual(['Sami', 'Sami']);
    });
  });
});
