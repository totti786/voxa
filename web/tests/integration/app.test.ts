import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { VoiceApp } from '../../src/app.js';
import { renderApp } from '../../src/ui/app.js';
import { takeSavedCall } from '../../src/state/session.js';
import type { PeerInfo } from '../../src/types.js';

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** Deliver messages from the server, in order. */
  async receive(...messages: Array<Record<string, unknown>>) {
    for (const message of messages) this.onmessage?.({ data: JSON.stringify(message) });
    await vi.advanceTimersByTimeAsync(0);
  }
  last(type: string) {
    return this.sent.filter((m) => m.type === type).at(-1);
  }
  static get current() {
    return FakeSocket.all.at(-1)!;
  }
}

const peer = (id: string, display_name: string, extra: Partial<PeerInfo> = {}): PeerInfo => ({
  id,
  display_name,
  muted: false,
  speaking: false,
  is_owner: false,
  ...extra,
});

let app: VoiceApp;
let unmount: (() => void) | null = null;
let micWorks: boolean;

function createApp(name = 'Tarek'): VoiceApp {
  app = new VoiceApp('ws://test/ws');
  let active = false;
  vi.spyOn(app.microphone, 'start').mockImplementation(async () => {
    if (!micWorks) throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    active = true;
    return true;
  });
  vi.spyOn(app.microphone, 'stop').mockImplementation(() => void (active = false));
  vi.spyOn(app.microphone, 'active', 'get').mockImplementation(() => active);
  vi.spyOn(app.microphone, 'processing', 'get').mockImplementation(() => active);
  app.setPrefs({ name, color: 3 });
  return app;
}

async function enterRoom(peers: PeerInfo[] = [], { owner = false, room = 'test-room' } = {}): Promise<FakeSocket> {
  app.join(room);
  const socket = FakeSocket.current;
  socket.open();
  await socket.receive({ type: 'welcome', version: 1 }, { type: 'joined', peers, self_peer_id: 'me', is_owner: owner });
  return socket;
}

const state = () => app.store.getState();
const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const byLabel = (label: string) => $<HTMLButtonElement>(`[aria-label="${label}"]`);
const press = (key: string, init: KeyboardEventInit = {}) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
const release = (key: string) => document.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
const panelOf = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('.slot:not(.leaving) .panel')].find((p) => p.querySelector('.panel-name')?.textContent === name);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  FakeSocket.all = [];
  micWorks = true;
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => [] })));
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  document.body.innerHTML = '<div id="app"></div>';
});

afterEach(() => {
  unmount?.();
  unmount = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mount = () => (unmount = renderApp($('#app'), app));

describe('joining', () => {
  it('starts in the lobby with nothing going on', () => {
    createApp();
    expect(state()).toMatchObject({ phase: 'lobby', peers: [], localMuted: false, deafened: false, mic: 'off' });
  });

  it('introduces itself with name, colour and mute state', async () => {
    createApp();
    app.setPrefs({ joinMuted: true });
    const socket = await enterRoom([peer('p1', 'Mira')]);
    expect(socket.last('join')).toMatchObject({ room: 'test-room', display_name: 'Tarek', color: 3, muted: true });
    expect(state()).toMatchObject({ phase: 'room', roomId: 'test-room', localMuted: true });
    expect(state().peers).toHaveLength(1);
  });

  it.each([
    ['wrong_password', /password is not right/],
    ['room_full', /full/],
    ['banned', /removed from/],
  ])('goes back to the lobby and explains when refused with %s', async (code, text) => {
    createApp();
    app.join('Private', 'nope');
    const socket = FakeSocket.current;
    socket.open();
    await socket.receive({ type: 'welcome', version: 1 }, { type: 'error', message: code });
    expect(state().phase).toBe('lobby');
    expect(state().joinError).toMatchObject({ roomId: 'Private', code });
    expect(state().joinError?.text).toMatch(text);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('gives up with an explanation when the server never answers', async () => {
    createApp();
    app.join('test-room');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state().phase).toBe('lobby');
    expect(state().joinError?.code).toBe('unreachable');
  });

  it('lets you listen when the microphone is blocked, and shows others you are muted', async () => {
    micWorks = false;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    createApp();
    const socket = await enterRoom();
    expect(state()).toMatchObject({ phase: 'room', mic: 'denied', localMuted: true });
    expect(socket.last('mute') ?? socket.last('join')).toMatchObject({ muted: true });
  });
});

describe('during a call', () => {
  /** A call whose audio is up, so it can outlive the connection to the server. */
  async function talkingRoom(peers: PeerInfo[] = []): Promise<FakeSocket> {
    const socket = await enterRoom(peers);
    vi.spyOn(app.media, 'settled', 'get').mockReturnValue(true);
    return socket;
  }
  const resumed = (extra: Record<string, unknown> = {}) => ({
    type: 'resumed', peers: [], self_peer_id: 'me', is_owner: false, muted: false, force_muted: false, consumers: [], ...extra,
  });

  it('takes its place back after a short drop without anyone noticing, screen on or off', async () => {
    createApp();
    const first = await talkingRoom([peer('p1', 'Mira')]);
    const close = vi.spyOn(app.media, 'close');
    const relink = vi.spyOn(app.media, 'relink');
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    first.close();
    await vi.advanceTimersByTimeAsync(300);
    const second = FakeSocket.current;
    expect(second).not.toBe(first);
    second.open();
    expect(second.last('resume')).toMatchObject({ room: 'test-room', session_id: first.last('join')?.session_id });
    expect(second.last('join')).toBeUndefined();
    await second.receive({ type: 'welcome', version: 1 }, resumed({ peers: [peer('p1', 'Mira', { muted: true })] }));
    expect(state()).toMatchObject({ phase: 'room', reconnecting: false });
    expect(state().peers).toMatchObject([{ id: 'p1', muted: true }]);
    expect(state().messages).toEqual([]);
    expect(relink).toHaveBeenCalledWith([]);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(state().reconnecting).toBe(false);
  });

  it('moves to another network straight away and repairs the audio once back', async () => {
    createApp();
    const first = await talkingRoom();
    const changed = vi.spyOn(app.media, 'networkChanged');
    app.handleNetworkChange();
    expect(first.readyState).toBe(3);
    expect(FakeSocket.current).not.toBe(first);
    expect(changed).toHaveBeenCalled();
    FakeSocket.current.open();
    expect(FakeSocket.current.last('resume')).toBeDefined();
  });

  it('keeps what you did meanwhile: your mute and your messages', async () => {
    createApp();
    const first = await talkingRoom();
    first.close();
    app.setMute(true);
    app.sendChat('still here');
    await vi.advanceTimersByTimeAsync(300);
    const second = FakeSocket.current;
    second.open();
    expect(second.last('chat')).toBeUndefined();
    await second.receive({ type: 'welcome', version: 1 }, resumed());
    expect(second.last('mute')).toMatchObject({ muted: true });
    expect(second.sent.filter((m) => m.type === 'chat')).toEqual([{ type: 'chat', text: 'still here' }]);
    expect(state().localMuted).toBe(true);
  });

  it('joins from the start when its place is gone, and when the audio itself broke', async () => {
    createApp();
    const first = await talkingRoom([peer('p1', 'Mira')]);
    first.close();
    await vi.advanceTimersByTimeAsync(300);
    const second = FakeSocket.current;
    second.open();
    await second.receive({ type: 'welcome', version: 1 }, { type: 'error', message: 'resume_failed' });
    expect(second.last('join')).toMatchObject({ room: 'test-room', display_name: 'Tarek' });
    await second.receive({ type: 'joined', peers: [], self_peer_id: 'me2', is_owner: false });
    expect(state()).toMatchObject({ phase: 'room', selfPeerId: 'me2' });

    (app.media as unknown as { hooks: { onFailed(): void } }).hooks.onFailed();
    await vi.advanceTimersByTimeAsync(300);
    FakeSocket.current.open();
    expect(FakeSocket.current).not.toBe(second);
    expect(FakeSocket.current.last('join')).toBeDefined();
    expect(FakeSocket.current.last('resume')).toBeUndefined();
  });

  it('shows who is expected back', async () => {
    createApp();
    mount();
    const socket = await enterRoom([peer('p1', 'Mira', { speaking: true })]);
    await socket.receive({ type: 'peer_away', peer_id: 'p1', away: true });
    expect(state().peers[0]).toMatchObject({ away: true, speaking: false });
    expect(panelOf('Mira')!.textContent).toContain('Reconnecting');
    await socket.receive({ type: 'peer_away', peer_id: 'p1', away: false });
    expect(panelOf('Mira')!.textContent).not.toContain('Reconnecting');
  });

  it('tells others when the phone takes the microphone, and when it is back', async () => {
    createApp();
    const socket = await enterRoom();
    app.microphone.onInterrupted!(true);
    expect(state()).toMatchObject({ mic: 'held', localMuted: false });
    expect(socket.last('mute')).toMatchObject({ muted: true });
    app.microphone.onInterrupted!(false);
    expect(state().mic).toBe('live');
    expect(socket.last('mute')).toMatchObject({ muted: false });
  });

  it('shows others you are silent when the phone cuts the microphone off, and tells you once you are back', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 10; K) Chrome/159.0.0.0 Mobile');
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    createApp();
    mount();
    const socket = await enterRoom();
    const watch = vi.spyOn(app.microphone, 'watchForCutOff').mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(1000);
    expect(watch).not.toHaveBeenCalled();

    hidden.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(watch).toHaveBeenCalled();
    const cutOff = vi.spyOn(app.microphone, 'cutOff', 'get').mockReturnValue(true);
    app.microphone.onInterrupted!(true);
    expect(state().mic).toBe('held');
    expect(document.body.textContent).not.toContain('for something else');
    expect(socket.last('mute')).toMatchObject({ muted: true });

    hidden.mockReturnValue(false);
    void app.handleForegroundResume();
    expect(state().notice?.text).toMatch(/turned your microphone off/);
    cutOff.mockReturnValue(false);
    app.microphone.onInterrupted!(false);
    expect(socket.last('mute')).toMatchObject({ muted: false });
  });

  it('goes back into the call after the phone threw the page away, but not after leaving', async () => {
    createApp();
    const first = await enterRoom();
    app.setMute(true);
    app.handlePageClosing();
    expect(first.last('leave')).toBeDefined();
    const call = takeSavedCall()!;
    expect(call).toMatchObject({ roomId: 'test-room', muted: true, sessionId: first.last('join')?.session_id });

    createApp().rejoin(call);
    const second = FakeSocket.current;
    second.open();
    expect(second.last('join')).toMatchObject({ room: 'test-room', muted: true, session_id: call.sessionId });
    await second.receive({ type: 'welcome', version: 1 }, { type: 'joined', peers: [], self_peer_id: 'me', is_owner: false });
    app.leave();
    expect(takeSavedCall()).toBeNull();
  });

  it('comes back after a dropped connection with the same mute state and start time', async () => {
    createApp();
    const first = await enterRoom([peer('p1', 'Mira')]);
    app.setMute(true);
    const { joinedAt } = state();
    first.close();
    await vi.advanceTimersByTimeAsync(1600);
    expect(state()).toMatchObject({ phase: 'room', reconnecting: true });

    const second = FakeSocket.current;
    expect(second).not.toBe(first);
    second.open();
    expect(second.last('join')).toMatchObject({ room: 'test-room', muted: true, session_id: first.last('join')?.session_id });
    await second.receive(
      { type: 'welcome', version: 1 },
      { type: 'joined', peers: [peer('p9', 'Mira')], self_peer_id: 'me2', is_owner: false }
    );
    expect(state()).toMatchObject({ reconnecting: false, localMuted: true, joinedAt });
    expect(state().peers.map((p) => p.id)).toEqual(['p9']);
  });

  it('keeps two people with the same name apart', async () => {
    createApp();
    const socket = await enterRoom([peer('p1', 'Sam')]);
    await socket.receive({ type: 'peer_joined', peer: peer('p2', 'Sam') });
    expect(state().peers.map((p) => p.id)).toEqual(['p1', 'p2']);
    await socket.receive({ type: 'peer_left', peer_id: 'p1' });
    expect(state().peers.map((p) => p.id)).toEqual(['p2']);
  });

  it('names people in the log, also when they are removed', async () => {
    createApp();
    const socket = await enterRoom();
    await socket.receive(
      { type: 'peer_joined', peer: peer('p1', 'Bob') },
      { type: 'peer_left', peer_id: 'p1' },
      { type: 'peer_joined', peer: peer('p2', 'Ada') },
      { type: 'peer_left', peer_id: 'p2', reason: 'kicked' }
    );
    expect(state().messages.map((m) => m.text)).toEqual(['Bob joined', 'Bob left', 'Ada joined', 'Ada was removed']);
  });

  it('never opens the microphone by itself when the owner lifts a mute', async () => {
    createApp();
    const socket = await enterRoom();
    await socket.receive({ type: 'peer_force_muted', peer_id: 'me', muted: true });
    expect(state()).toMatchObject({ localForceMuted: true, localMuted: true });
    app.setMute(false);
    expect(state().localMuted).toBe(true);

    await socket.receive({ type: 'peer_force_muted', peer_id: 'me', muted: false });
    expect(state()).toMatchObject({ localForceMuted: false, localMuted: true });
    app.setMute(false);
    expect(state().localMuted).toBe(false);
  });

  it('returns to the lobby with a reason when removed, and stays out', async () => {
    createApp();
    const socket = await enterRoom();
    await socket.receive({ type: 'kicked' });
    expect(state().phase).toBe('lobby');
    expect(state().joinError?.code).toBe('kicked');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('passes ownership on', async () => {
    createApp();
    const socket = await enterRoom([peer('p1', 'Mira', { is_owner: true })]);
    await socket.receive({ type: 'ownership_changed', peer_id: 'me' });
    expect(state().localIsOwner).toBe(true);
    expect(state().peers[0].is_owner).toBe(false);
  });

  it('remembers how loud each person is for you', async () => {
    createApp();
    await enterRoom([peer('p1', 'Mira')]);
    app.setPersonVolume('p1', 1.6);
    expect(app.personVolume('Mira')).toBe(1.6);
    expect(createApp().personVolume('Mira')).toBe(1.6);
  });

  it('marks a message that was not delivered', async () => {
    createApp();
    const socket = await enterRoom();
    app.sendChat('  hello ');
    expect(socket.last('chat')).toEqual({ type: 'chat', text: 'hello' });
    await socket.receive({ type: 'error', message: 'chat_rate_limited' });
    expect(state().messages.at(-1)).toMatchObject({ text: 'hello', failed: true });
  });

  it('stops refreshing the room list while in a call', async () => {
    createApp();
    app.startRoomPolling();
    await enterRoom();
    const calls = vi.mocked(fetch).mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetch).toHaveBeenCalledTimes(calls);
  });
});

describe('talking', () => {
  it('stops sending while muted and starts again after', async () => {
    createApp();
    await enterRoom();
    const setSending = vi.spyOn(app.media, 'setSending');
    app.setMute(true);
    expect(state().localMuted).toBe(true);
    expect(setSending).toHaveBeenLastCalledWith(false);
    app.setMute(false);
    expect(state().localMuted).toBe(false);
    expect(setSending).toHaveBeenLastCalledWith(true);
  });

  it('sends only while push to talk is held', async () => {
    createApp();
    await enterRoom();
    const setSending = vi.spyOn(app.media, 'setSending');
    app.setPrefs({ pushToTalk: true });
    expect(setSending).toHaveBeenLastCalledWith(false);
    app.setPttActive(true);
    expect(setSending).toHaveBeenLastCalledWith(true);
    app.setPttActive(false);
    // The end of the last word still gets through.
    expect(setSending).toHaveBeenLastCalledWith(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(setSending).toHaveBeenLastCalledWith(false);
  });

  it('tells others you are talking, and takes it back on mute or release', async () => {
    createApp();
    const socket = await enterRoom();
    vi.spyOn(app.microphone, 'detectSpeech').mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(60);
    expect(state().localSpeaking).toBe(true);
    expect(socket.last('speaking')).toMatchObject({ speaking: true });
    app.setMute(true);
    expect(state().localSpeaking).toBe(false);
    expect(socket.last('speaking')).toMatchObject({ speaking: false });

    app.setMute(false);
    app.setPrefs({ pushToTalk: true });
    app.setPttActive(true);
    await vi.advanceTimersByTimeAsync(60);
    expect(state().localSpeaking).toBe(true);
    app.setPttActive(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(state().localSpeaking).toBe(false);
  });

  it('points out when you talk into a muted microphone', async () => {
    createApp();
    await enterRoom();
    app.setMute(true);
    vi.spyOn(app.microphone, 'detectSpeech').mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(state().talkingWhileMuted).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    expect(state()).toMatchObject({ talkingWhileMuted: true, localSpeaking: false });
  });

  it("clears a remote peer's speaking flag when they mute", async () => {
    createApp();
    const socket = await enterRoom([peer('p1', 'Bob', { speaking: true })]);
    await socket.receive({ type: 'peer_mute', peer_id: 'p1', muted: true });
    expect(state().peers[0]).toMatchObject({ muted: true, speaking: false });
  });
});

describe('lobby screen', () => {
  const rooms = [
    { id: 'General', peerCount: 2, hasPassword: false, maxUsers: 10, colors: [1, 2] },
    { id: 'Private', peerCount: 0, hasPassword: true, maxUsers: 4, colors: [] },
  ];
  const row = (id: string) => [...document.querySelectorAll<HTMLButtonElement>('.room-join')].find((r) => r.textContent?.includes(id))!;

  it('lists rooms and joins one with a tap', () => {
    createApp();
    mount();
    app.store.setState({ rooms, roomsLoaded: true });
    expect(row('General').textContent).toContain('2 people');
    expect(row('Private').textContent).toContain('Empty');
    row('General').click();
    expect(state()).toMatchObject({ phase: 'joining', roomId: 'General' });
  });

  it('asks for a name first when there is none', () => {
    createApp('');
    mount();
    app.store.setState({ rooms, roomsLoaded: true });
    row('General').click();
    expect(state().phase).toBe('lobby');
    expect($('#name-hint').textContent).toMatch(/name/);
    expect(document.activeElement).toBe($('.me-name'));
  });

  it('asks for the password and keeps asking until it is right', async () => {
    createApp();
    mount();
    app.store.setState({ rooms, roomsLoaded: true });
    row('Private').click();
    const input = $<HTMLInputElement>('dialog input');
    const submit = () => $('dialog form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    submit();
    expect(state().phase).toBe('lobby');
    input.value = 'wrong';
    submit();
    const socket = FakeSocket.current;
    socket.open();
    expect(socket.last('join')).toMatchObject({ password: 'wrong' });
    await socket.receive({ type: 'welcome', version: 1 }, { type: 'error', message: 'wrong_password' });
    expect($('dialog .field-error').textContent).toMatch(/not right/);
    expect($('dialog input')).toBe(input);
  });

  it('makes a hidden room under an id nobody can guess, and shows only its name', async () => {
    createApp();
    mount();
    $('.rooms-head button').click();
    $<HTMLInputElement>('dialog input').value = 'Quiet corner';
    $<HTMLInputElement>('dialog input[role="switch"]').click();
    $('dialog form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    const id = state().roomId!;
    expect(id).toMatch(/^Quiet corner~[a-z2-7]{12}$/);

    const socket = FakeSocket.current;
    socket.open();
    await socket.receive({ type: 'welcome', version: 1 }, { type: 'joined', peers: [], self_peer_id: 'me', is_owner: true });
    expect($('.room h1').textContent).toBe('Quiet corner');
    expect($('.room-title').textContent).toContain('hidden room');
    expect(document.title).not.toContain('~');
    expect(decodeURIComponent(window.location.pathname)).toBe(`/r/${id}`);
    expect(state().prefs.hiddenRooms).toEqual([id]);
  });

  it('keeps hidden rooms you have been in on your own list, until you take them off', async () => {
    const id = 'Quiet corner~abcdefgh2345';
    const asked: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/find')) asked.push(JSON.parse(init!.body as string));
      return { ok: true, json: async () => (url.endsWith('/find') ? [{ id, peerCount: 1, hasPassword: false, maxUsers: 10, colors: [4] }] : rooms) };
    }));
    createApp();
    app.setPrefs({ hiddenRooms: [id] });
    mount();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked[0]).toEqual({ ids: [id] });
    expect(row('Quiet corner').textContent).toContain('1 person');
    expect(document.body.textContent).not.toContain('~');

    byLabel('Take Quiet corner off my list').click();
    expect(row('Quiet corner')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5000);
    expect(row('Quiet corner')).toBeUndefined();
    expect(asked).toHaveLength(1);
  });

  it('leads straight to the room named in an invite', async () => {
    window.history.replaceState(null, '', '/r/General');
    createApp();
    mount();
    app.store.setState({ rooms, roomsLoaded: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(window.location.pathname).toBe('/r/General');
    expect(document.body.textContent).toContain('General');
  });
});

describe('room screen', () => {
  it('shows a panel for everyone, you included, and removes it when they leave', async () => {
    createApp();
    mount();
    const socket = await enterRoom([peer('p1', 'Mira', { color: 1 }), peer('p2', 'Ada', { muted: true })]);
    expect(panelOf('Mira')?.dataset.voice).toBe('quiet');
    expect(panelOf('Ada')?.dataset.voice).toBe('mute');
    expect(panelOf('Tarek')).toBeTruthy();
    await socket.receive({ type: 'peer_speaking', peer_id: 'p1', speaking: true });
    expect(panelOf('Mira')?.dataset.voice).toBe('talk');
    await socket.receive({ type: 'peer_left', peer_id: 'p1' });
    expect(panelOf('Mira')).toBeUndefined();
  });

  it('has a dock with mute, sound, reactions, chat and leave', async () => {
    createApp();
    mount();
    const socket = await enterRoom();
    byLabel('Mute').click();
    expect(state().localMuted).toBe(true);
    byLabel('Turn sound off').click();
    expect(state().deafened).toBe(true);
    byLabel('React').click();
    $<HTMLButtonElement>('.reaction-tray button').click();
    expect(socket.last('reaction')).toMatchObject({ emoji: '👍' });
    byLabel('Leave room').click();
    expect(socket.last('leave')).toBeTruthy();
    expect(state().phase).toBe('lobby');
    expect($('.lobby')).toBeTruthy();
  });

  it('counts messages that arrive while chat is closed, and shows them when it opens', async () => {
    createApp();
    mount();
    const socket = await enterRoom([peer('p1', 'Mira')]);
    expect($('.chat').hidden).toBe(true);
    await socket.receive({ type: 'chat', peer_id: 'p1', text: 'over here', timestamp: 1 });
    expect($('.badge').textContent).toBe('1');
    expect(panelOf('Mira')?.querySelector('.panel-speech')?.textContent).toBe('over here');
    $<HTMLButtonElement>('[aria-label^="Open chat"]').click();
    expect($('.chat').hidden).toBe(false);
    expect($('.badge').hidden).toBe(true);
    expect($('.chat-list').textContent).toContain('over here');
    $<HTMLButtonElement>('.chat header button').click();
    expect($('.chat').hidden).toBe(true);
  });

  it('applies each shortcut exactly once', async () => {
    createApp();
    mount();
    await enterRoom();
    press('m');
    expect(state().localMuted).toBe(true);
    press('m');
    expect(state().localMuted).toBe(false);
    press('d');
    expect(state().deafened).toBe(true);
    press('d');
    expect(state().deafened).toBe(false);
  });

  it('leaves browser shortcuts, held keys and typing alone', async () => {
    createApp();
    mount();
    await enterRoom();
    press('d', { ctrlKey: true });
    press('m', { metaKey: true });
    press('m', { repeat: true });
    expect(state()).toMatchObject({ deafened: false, localMuted: false });
    press('c');
    $('.chat textarea').focus();
    press('m');
    expect(state().localMuted).toBe(false);
  });

  it.each(['p', ' '])('talks while the key "%s" is held, and lets go when the window loses focus', async (key) => {
    createApp();
    app.setPrefs({ pushToTalk: true });
    mount();
    await enterRoom();
    press(key);
    expect(state().pttActive).toBe(true);
    release(key);
    expect(state().pttActive).toBe(false);
    press(key);
    window.dispatchEvent(new Event('blur'));
    expect(state().pttActive).toBe(false);
  });

  it('lets a muted person say one thing by holding P, and mutes them again', async () => {
    createApp();
    mount();
    await enterRoom();
    app.setMute(true);
    press('p');
    expect(state().localMuted).toBe(false);
    release('p');
    expect(state().localMuted).toBe(true);
    expect(state().prefs.pushToTalk).toBe(false);
  });

  it('answers the back button itself: closes the chat, then asks before leaving', async () => {
    createApp();
    mount();
    await enterRoom();
    const goBack = async () => {
      window.history.replaceState(null, '');
      window.dispatchEvent(new PopStateEvent('popstate'));
      await vi.advanceTimersByTimeAsync(0);
    };
    byLabel('Open chat').click();
    await goBack();
    expect($('.chat').hidden).toBe(true);
    expect(document.querySelector('dialog')).toBeNull();
    await goBack();
    expect($('dialog').textContent).toContain('Leave test-room?');
    await goBack();
    expect(document.querySelector('dialog')).toBeNull();
    expect(state().phase).toBe('room');
    expect(window.location.pathname).toBe('/r/test-room');
    await goBack();
    [...document.querySelectorAll<HTMLElement>('dialog button')].find((b) => b.textContent === 'Leave')!.click();
    expect(state().phase).toBe('lobby');
  });

  it('can be muted from your own panel, which is a real button', async () => {
    createApp();
    mount();
    await enterRoom();
    const own = panelOf('Tarek') as HTMLButtonElement;
    expect(own.tagName).toBe('BUTTON');
    own.click();
    expect(state().localMuted).toBe(true);
    own.click();
    expect(state().localMuted).toBe(false);
  });

  it('offers removing and muting people only to the owner', async () => {
    createApp();
    mount();
    const socket = await enterRoom([peer('p1', 'Mira')]);
    const buttons = () => [...document.querySelectorAll<HTMLElement>('dialog button')].filter((b) => !b.closest('[hidden]')).map((b) => b.textContent);
    panelOf('Mira')!.click();
    expect(buttons()).not.toContain('Remove from room');
    await socket.receive({ type: 'ownership_changed', peer_id: 'me' });
    expect(buttons()).toContain('Remove from room');
    [...document.querySelectorAll<HTMLElement>('dialog button')].find((b) => b.textContent === 'Remove from room')!.click();
    expect(socket.last('kick_peer')).toBeUndefined();
    [...document.querySelectorAll<HTMLElement>('dialog button')].find((b) => b.textContent === 'Remove')!.click();
    expect(socket.last('kick_peer')).toMatchObject({ peer_id: 'p1' });
  });

  it('says when the connection dropped', async () => {
    createApp();
    mount();
    const socket = await enterRoom();
    expect($('.room-strip').hidden).toBe(true);
    socket.close();
    // Most drops are over before anyone would notice.
    expect($('.room-strip').hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(1600);
    expect($('.room-strip').hidden).toBe(false);
    expect($('.room-strip').textContent).toMatch(/Connection lost/);
  });

  it('shows names as text, never as markup', async () => {
    createApp();
    mount();
    await enterRoom([peer('p1', '<img src=x onerror=alert(1)>')]);
    expect(document.querySelector('.panel img')).toBeNull();
    expect(panelOf('<img src=x onerror=alert(1)>')).toBeTruthy();
  });
});
