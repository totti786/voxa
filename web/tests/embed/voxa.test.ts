import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash, createHmac, webcrypto } from 'node:crypto';

const audio = vi.hoisted(() => ({ asked: 0, refuse: false, sent: 0 }));
vi.mock('../../src/audio/capture.js', () => ({
  captureAudio: async () => {
    audio.asked += 1;
    if (audio.refuse) throw Object.assign(new Error('no'), { name: 'NotAllowedError' });
    return { getAudioTracks: () => [{ readyState: 'live', muted: false, enabled: true, stop() {}, clone() { return this; } }] };
  },
  stopCapture: () => {},
  enumerateAudioDevices: async () => [],
}));
vi.mock('../../src/audio/processing.js', () => ({
  createAudioGraph: () => ({ context: { state: 'running', resume: async () => {} }, outputStream: { getAudioTracks: () => [{ readyState: 'live', enabled: true }] }, analyzer: { fftSize: 32, getByteTimeDomainData: () => {} } }),
  closeAudioGraph: () => {},
  setInputGain: () => {},
  setNoiseGate: async () => {},
}));
vi.mock('mediasoup-client', () => ({ Device: class { rtpCapabilities = {}; async load() {} createSendTransport() { return transport(); } createRecvTransport() { return transport(); } } }));
const transport = () => ({ on() {}, close() {}, connectionState: 'new', produce: () => { audio.sent += 1; return new Promise(() => {}); }, getStats: async () => new Map() });

class FakeSocket {
  static OPEN = 1; static CONNECTING = 0; static CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: any[] = [];
  onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: () => void;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); this.tell({ type: 'welcome', version: 1 }); }
  tell(msg: object) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  types = () => this.sent.map((m) => m.type).filter((t) => t !== 'ping');
}
const socket = () => FakeSocket.all[FakeSocket.all.length - 1];
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const SECRET = 'a-secret-nobody-could-guess';

let Voxa: typeof import('../../src/embed/voxa.js');
const open: Array<{ leave(): void }> = [];

async function guest(joined: object = {}) {
  const v = Voxa.connect({ room: 'app:room', ticket: 't'.repeat(43), user: 3, name: 'ليلى' });
  open.push(v);
  await settle();
  socket().open();
  await settle();
  socket().tell({ type: 'joined', self_peer_id: 'me', is_owner: false, peers: [{ id: 'p0', user: '0', display_name: 'Host', muted: false, speaking: false, is_owner: true, audio: false }], ...joined });
  await settle();
  return v;
}

beforeEach(async () => {
  FakeSocket.all = [];
  Object.assign(audio, { asked: 0, refuse: false, sent: 0 });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('crypto', webcrypto);
  localStorage.clear();
  sessionStorage.clear();
  Voxa = await import('../../src/embed/voxa.js');
});
afterEach(() => {
  open.splice(0).forEach((v) => v.leave());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the script for other apps', () => {
  it('makes the same rooms and tickets the server checks', async () => {
    expect(await Voxa.roomFor(SECRET)).toBe('app:' + createHash('sha256').update(`voxa-room:${SECRET}`).digest('base64url'));
    expect(await Voxa.ticket(SECRET, 3)).toBe(createHmac('sha256', SECRET).update('3').digest('base64url'));
    expect(Voxa.newSecret()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Voxa.newSecret()).not.toBe(Voxa.newSecret());
  });

  it('connects without asking for a microphone, making a sound or storing anything', async () => {
    const v = await guest();
    expect(socket().sent[0]).toMatchObject({ type: 'join', room: 'app:room', audio: false, access: { user: '3' } });
    expect(v.state).toMatchObject({ status: 'connected', error: null, inVoice: false, mic: 'off' });
    expect(v.state.people).toMatchObject([{ user: '3', me: true, inVoice: false }, { user: '0', name: 'Host', inVoice: false }]);
    expect(audio.asked).toBe(0);
    expect(document.querySelectorAll('audio')).toHaveLength(0);
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
  });

  it('joins and leaves the voices one step at a time, however fast it is asked', async () => {
    const v = await guest();
    v.startVoice();
    v.stopVoice();
    v.startVoice();
    await settle();
    const steps = () => socket().types().filter((t) => t.endsWith('_audio'));
    expect(steps()).toEqual(['start_audio']);
    socket().tell({ type: 'audio_started' });
    await settle();
    // What was made for the first try is of no use to the second.
    expect(steps()).toEqual(['start_audio', 'stop_audio']);
    socket().tell({ type: 'audio_stopped' });
    await settle();
    socket().tell({ type: 'audio_started' });
    await settle();
    expect(steps()).toEqual(['start_audio', 'stop_audio', 'start_audio']);
    expect(v.state).toMatchObject({ inVoice: true, mic: 'live', muted: false });
  });

  it('sends a voice that joins after the line dropped and came back', async () => {
    const v = await guest();
    socket().close();
    await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(2), { timeout: 4000 });
    socket().open();
    await settle();
    expect(socket().types()).toEqual(['resume']);
    socket().tell({ type: 'resumed', self_peer_id: 'me', is_owner: false, peers: [], muted: false, force_muted: false, audio: false, consumers: [] });
    await settle();
    v.startVoice();
    await settle();
    expect(socket().types()).toContain('start_audio');
    socket().tell({ type: 'router_capabilities', rtpCapabilities: {} });
    for (const direction of ['send', 'recv']) socket().tell({ type: 'transport_params', direction, id: direction });
    await settle();
    expect(audio.sent).toBe(1);
  });

  it('lets you listen when the microphone is refused, and does not ask again by itself', async () => {
    audio.refuse = true;
    const v = await guest();
    v.startVoice();
    await settle();
    expect(v.state).toMatchObject({ inVoice: true, mic: 'denied', muted: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(audio.asked).toBe(1);
  });

  it('comes in with a working voice once the microphone is allowed', async () => {
    audio.refuse = true;
    const v = await guest();
    v.startVoice();
    await settle();
    audio.refuse = false;
    v.stopVoice();
    v.startVoice();
    await settle();
    expect(v.state).toMatchObject({ mic: 'live', muted: false });
  });

  it('takes startVoice() and setMuted() right after connect(), before there is a connection', async () => {
    const early = Voxa.connect({ room: 'app:room', ticket: 't'.repeat(43), user: 3, name: 'Lina' });
    open.push(early);
    early.setMuted(true);
    early.startVoice();
    await settle();
    expect(early.state).toMatchObject({ status: 'connecting', inVoice: true, mic: 'live', muted: true });
    socket().open();
    await settle();
    expect(socket().sent[0]).toMatchObject({ type: 'join', audio: false, muted: true });
    socket().tell({ type: 'joined', self_peer_id: 'me', is_owner: false, peers: [] });
    await settle();
    expect(socket().types()).toContain('start_audio');

    const host = Voxa.connect({ secret: SECRET, user: 0, name: 'Host' });
    open.push(host);
    host.startVoice();
    await vi.waitFor(() => expect(host.state).toMatchObject({ inVoice: true, mic: 'live', muted: false }));
  });

  it('tells a host mute from my own', async () => {
    const v = await guest({ force_muted: true });
    expect(v.state).toMatchObject({ muted: true, mutedByHost: true });
    v.startVoice();
    await settle();
    v.setMuted(false);
    expect(v.state.muted).toBe(true);
    socket().tell({ type: 'peer_force_muted', peer_id: 'me', muted: false });
    await settle();
    expect(v.state).toMatchObject({ muted: true, mutedByHost: false });
    v.setMuted(false);
    await settle();
    expect(v.state.muted).toBe(false);
  });

  it('keeps asking while the host is away, then says the room is gone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const v = Voxa.connect({ room: 'app:room', ticket: 't'.repeat(43), user: 3, name: 'Lina' });
    open.push(v);
    await settle();
    socket().open();
    for (let s = 0; s < 58; s += 2) {
      await settle();
      socket().tell({ type: 'error', message: 'no_room' });
      await settle();
      expect(v.state.status).toBe('connecting');
      vi.advanceTimersByTime(2000);
    }
    vi.advanceTimersByTime(4000);
    await settle();
    socket().tell({ type: 'error', message: 'no_room' });
    await settle();
    expect(v.state).toMatchObject({ status: 'closed', error: 'gone', people: [] });
  });

  it.each([['room_full', 'full'], ['banned', 'removed'], ['bad_ticket', 'refused'], ['app_refused', 'refused']])('explains %s', async (code, error) => {
    const v = Voxa.connect({ room: 'app:room', ticket: 't'.repeat(43), user: 3, name: 'Lina' });
    open.push(v);
    await settle();
    socket().open();
    await settle();
    socket().tell({ type: 'error', message: code });
    await settle();
    expect(v.state).toMatchObject({ status: 'closed', error });
  });

  it('closes for good when the same person takes over elsewhere', async () => {
    const v = await guest();
    const before = FakeSocket.all.length;
    socket().tell({ type: 'kicked', reason: 'replaced' });
    await settle();
    expect(v.state).toMatchObject({ status: 'closed', error: 'replaced' });
    expect(FakeSocket.all).toHaveLength(before);
  });

  it('passes on chat, old and new, with who said it', async () => {
    const v = Voxa.connect({ secret: SECRET, user: 0, name: 'Host', hostChat: true });
    open.push(v);
    const heard: unknown[] = [];
    v.on('message', (m) => heard.push([m.user, m.name, m.text, m.past]));
    await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(1));
    socket().open();
    await settle();
    expect(socket().sent[0].access).toMatchObject({ user: '0', secret: SECRET, host_chat: true });
    socket().tell({ type: 'joined', self_peer_id: 'me', is_owner: true, peers: [{ id: 'p1', user: '1', display_name: 'Lina', muted: false, speaking: false }], chat: [{ peer_id: 'x', user: '9', name: 'Gone', text: 'earlier', timestamp: 5 }] });
    await settle();
    expect(v.state.host).toBe(true);
    v.say('for Lina', { as: 1 });
    expect(socket().sent[socket().sent.length - 1]).toEqual({ type: 'chat', text: 'for Lina', as: '1' });
    expect(heard).toEqual([['9', 'Gone', 'earlier', true], ['1', 'Lina', 'for Lina', false]]);
  });

  it('is done after leaving, and another room can follow on the same page', async () => {
    const v = await guest();
    v.startVoice();
    await settle();
    v.leave();
    await settle();
    expect(v.state).toMatchObject({ status: 'closed', error: null, inVoice: false, mic: 'off' });
    const next = await guest();
    expect(next.state.status).toBe('connected');
  });

  it('puts up the mark, linking to Voxa in a new tab', () => {
    document.body.innerHTML = '<voxa-badge></voxa-badge>';
    const link = document.querySelector('voxa-badge')!.shadowRoot!.querySelector('a')!;
    expect(link.textContent).toBe('Powered by Voxa');
    expect([link.target, link.rel]).toEqual(['_blank', 'noopener']);
  });
});
