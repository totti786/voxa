import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { createSignalingServer } from '../../src/signaling/server.js';
import { createWorker } from '../../src/sfu/worker.js';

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

  send(msg: Message): void {
    this.ws.send(JSON.stringify(msg));
  }
}

describe('room events', () => {
  const PORT = 19998;
  let wss: ReturnType<typeof createSignalingServer>;

  beforeAll(async () => {
    process.env.RTC_MIN_PORT = '25400';
    process.env.RTC_MAX_PORT = '25500';
    await createWorker();
    wss = createSignalingServer({ port: PORT });
  });
  afterAll(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });

  function connect(headers: Record<string, string> = {}): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${PORT}`, { headers });
      const client = new Client(ws);
      ws.on('open', () => resolve(client));
      ws.on('error', reject);
    });
  }

  async function join(room: string, name: string, extra: Message = {}): Promise<Client & { id: string; joined: Message }> {
    const client = await connect();
    client.send({ type: 'join', room, display_name: name, client_id: `${name.toLowerCase()}-client-000001`, ...extra });
    const joined = await client.next('joined');
    return Object.assign(client, { id: joined.self_peer_id as string, joined });
  }

  it('shares colour and mute state from the moment someone joins', async () => {
    const alice = await join('colours', 'Alice', { color: 2, muted: true });
    const bob = await join('colours', 'Bob', { color: 5 });
    expect(bob.joined.peers[0]).toMatchObject({ display_name: 'Alice', color: 2, muted: true });
    expect((await alice.next('peer_joined')).peer).toMatchObject({ display_name: 'Bob', color: 5, muted: false });
  });

  it('keeps a removed person out', async () => {
    const owner = await join('bans', 'Alice');
    const guest = await join('bans', 'Bob');
    owner.send({ type: 'kick_peer', peer_id: guest.id });
    await guest.next('kicked');
    expect(await owner.next('peer_left')).toMatchObject({ peer_id: guest.id, reason: 'kicked' });

    const back = await connect();
    back.send({ type: 'join', room: 'bans', display_name: 'Bob', client_id: 'bob-client-000001' });
    expect((await back.next('error')).message).toBe('banned');
  });

  it('relays known reactions and refuses anything else', async () => {
    const alice = await join('reactions', 'Alice');
    const bob = await join('reactions', 'Bob');
    alice.send({ type: 'reaction', emoji: '👏' });
    expect(await bob.next('reaction')).toMatchObject({ peer_id: alice.id, emoji: '👏' });
    alice.send({ type: 'reaction', emoji: '<b>hi</b>' });
    expect((await alice.next('error')).message).toBe('invalid_message');
  });

  it('replaces the ghost of a page that reconnects, and keeps two people with one name apart', async () => {
    const session = { session_id: 'same-page-session-0001' };
    const before = await join('ghosts', 'Sam', session);
    const other = await join('ghosts', 'Alice');
    const after = await join('ghosts', 'Sam', session);
    expect(await other.next('peer_left')).toMatchObject({ peer_id: before.id });
    expect(after.joined.peers.map((p: Message) => p.id)).toEqual([other.id]);

    const namesake = await join('ghosts', 'Sam', { client_id: 'another-sam-000001' });
    expect(namesake.joined.peers).toHaveLength(2);
  });

  it('hands the room back to its creator when they return', async () => {
    const creator = await join('mine', 'Alice');
    const guest = await join('mine', 'Bob');
    creator.ws.close();
    expect((await guest.next('ownership_changed')).peer_id).toBe(guest.id);
    const returned = await join('mine', 'Alice');
    expect(returned.joined.is_owner).toBe(true);
    expect((await guest.next('ownership_changed')).peer_id).toBe(returned.id);
  });

  it('gives each person behind the proxy their own allowance', async () => {
    // The old shared limit of 60 a minute cut everyone off at this point.
    const people = await Promise.all(
      ['203.0.113.1', '203.0.113.2', '203.0.113.3'].map((ip) => connect({ 'x-forwarded-for': ip }))
    );
    for (const person of people) for (let i = 0; i < 40; i++) person.send({ type: 'ping' });
    for (const person of people) for (let i = 0; i < 40; i++) await person.next('pong');
    expect(people.every((p) => p.ws.readyState === WebSocket.OPEN)).toBe(true);
  });
});
