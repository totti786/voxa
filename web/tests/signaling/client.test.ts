import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SignalingClient } from '../../src/signaling/client.js';

// Mock WebSocket
global.WebSocket = vi.fn(() => ({
  send: vi.fn(),
  close: vi.fn(),
  readyState: 1, // OPEN
})) as unknown as typeof WebSocket;
(global.WebSocket as any).OPEN = 1;

describe('SignalingClient', () => {
  let client: SignalingClient;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    client = new SignalingClient('ws://localhost:7880/ws');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('connects and stores handlers', () => {
    const onConnect = vi.fn();
    client.onConnect(onConnect);
    client.connect();
    const wsInstance = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[0].value;
    wsInstance.onopen();
    expect(onConnect).toHaveBeenCalled();
  });

  it('sends join message', () => {
    client.connect();
    const wsInstance = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[0].value;
    client.join('test-room', 'Alice');
    expect(wsInstance.send).toHaveBeenCalledWith(
      expect.stringMatching(/"type":"join".*"room":"test-room".*"display_name":"Alice".*"client_id":"[a-z0-9]{32}"/)
    );
  });

  it('parses incoming messages', () => {
    const onMessage = vi.fn();
    client.onMessage(onMessage);
    client.connect();
    const wsInstance = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[0].value;
    wsInstance.onmessage({ data: JSON.stringify({ type: 'joined', peers: [] }) });
    expect(onMessage).toHaveBeenCalledWith({ type: 'joined', peers: [] });
  });

  it('does not open a duplicate socket while a connection is active', () => {
    const onDisconnect = vi.fn();
    client.onDisconnect(onDisconnect);

    client.connect();
    const firstSocket = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[0].value;

    client.connect();
    expect(global.WebSocket).toHaveBeenCalledTimes(1);
    expect(onDisconnect).not.toHaveBeenCalled();
    firstSocket.onclose();
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('sends ping every 15 seconds', () => {
    client.connect();
    const wsInstance = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[0].value;
    wsInstance.onopen();

    expect(wsInstance.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'ping' }));

    vi.advanceTimersByTime(15000);
    expect(wsInstance.send).toHaveBeenCalledWith(JSON.stringify({ type: 'ping' }));

    wsInstance.onmessage({ data: JSON.stringify({ type: 'pong' }) });
    vi.advanceTimersByTime(15000);
    expect(wsInstance.send).toHaveBeenCalledTimes(2);
  });

  it('does not close socket when messages arrive within pong timeout', () => {
    client.connect();
    const wsInstance = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[0].value;
    wsInstance.onopen();

    vi.advanceTimersByTime(29000);
    wsInstance.onmessage({ data: JSON.stringify({ type: 'joined', peers: [] }) });

    vi.advanceTimersByTime(1000);
    expect(wsInstance.close).not.toHaveBeenCalled();
  });

  it('closes socket when no message received for 30 seconds and a last question goes unanswered', () => {
    client.connect();
    const wsInstance = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[0].value;
    wsInstance.onopen();

    vi.advanceTimersByTime(30000);
    expect(wsInstance.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2500);
    expect(wsInstance.close).toHaveBeenCalled();
  });

  it('dials again without waiting for the old socket to finish closing', () => {
    const onDisconnect = vi.fn();
    client.onDisconnect(onDisconnect);
    client.connect();
    const sockets = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock;
    sockets.results[0].value.onopen();
    client.probe();
    vi.advanceTimersByTime(2500);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(250);
    expect(sockets.calls).toHaveLength(2);
    // The goodbye of the old one arrives late, and changes nothing.
    sockets.results[0].value.onclose();
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('leaves a connection alone that answers when asked', () => {
    client.connect();
    const wsInstance = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[0].value;
    wsInstance.onopen();
    client.probe();
    wsInstance.onmessage({ data: JSON.stringify({ type: 'pong' }) });
    vi.advanceTimersByTime(5000);
    expect(wsInstance.close).not.toHaveBeenCalled();
  });

  it('dials again at once on another network, and asks after the connection when repairing audio', () => {
    client.connect();
    const sockets = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock;
    sockets.results[0].value.onopen();
    client.redial();
    expect(sockets.results[0].value.close).toHaveBeenCalled();
    expect(sockets.calls).toHaveLength(2);
    sockets.results[1].value.onopen();
    client.restartIce('recv');
    vi.advanceTimersByTime(2500 + 250);
    expect(sockets.calls).toHaveLength(3);
    client.disconnect();
    client.redial();
    expect(sockets.calls).toHaveLength(3);
  });

  it('dials at once when the network is back, and gives up on a dial that hangs', () => {
    client.connect();
    const sockets = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock;
    for (const wait of [250, 500, 1000]) {
      sockets.results.at(-1)!.value.onclose();
      vi.advanceTimersByTime(wait);
    }
    expect(sockets.calls).toHaveLength(4);
    sockets.results[3].value.onclose();
    client.probe();
    expect(sockets.calls).toHaveLength(5);
    vi.advanceTimersByTime(8000 + 250);
    expect(sockets.calls).toHaveLength(6);
  });

  it('triggers reconnect after pong timeout', () => {
    client.connect();
    const wsInstance = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[0].value;
    wsInstance.onopen();

    vi.advanceTimersByTime(32500);
    expect(wsInstance.close).toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(global.WebSocket).toHaveBeenCalledTimes(2);
  });

  it('keeps handling messages when joining again after a version mismatch', async () => {
    const onMismatch = vi.fn();
    const onMessage = vi.fn();
    client.onVersionMismatch(onMismatch);
    client.onMessage(onMessage);
    client.connect();
    const socket = (i: number) => (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[i].value;
    socket(0).onmessage({ data: JSON.stringify({ type: 'welcome', version: 99 }) });
    expect(onMismatch).toHaveBeenCalledWith(99);

    socket(0).onclose();
    client.connect();
    socket(1).onmessage({ data: JSON.stringify({ type: 'welcome', version: 1 }) });
    socket(1).onmessage({ data: JSON.stringify({ type: 'joined', peers: [] }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(onMessage).toHaveBeenCalledWith({ type: 'joined', peers: [] });
  });

  it('identifies this page load with one session id across reconnects', () => {
    client.connect();
    const socket = (i: number) => (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[i].value;
    client.join('room', 'Alice', { color: 3, muted: true });
    client.join('room', 'Alice');
    const [first, second] = socket(0).send.mock.calls.map(([data]: [string]) => JSON.parse(data));
    expect(first).toMatchObject({ color: 3, muted: true });
    expect(first.session_id).toMatch(/^[a-z0-9]{32}$/);
    expect(second.session_id).toBe(first.session_id);
    expect(first.session_id).not.toBe(first.client_id);
  });

  it('opens a fresh socket when joining again right after leaving', () => {
    client.connect();
    const socket = (i: number) => (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[i].value;
    client.leave();
    client.flushAndDisconnect();
    client.connect();
    expect(global.WebSocket).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(200);
    expect(socket(0).close).toHaveBeenCalled();
    expect(socket(1).close).not.toHaveBeenCalled();
  });

  it('clears timers on disconnect', () => {
    client.connect();
    const wsInstance = (global.WebSocket as unknown as ReturnType<typeof vi.fn>).mock.results[0].value;
    wsInstance.onopen();

    client.disconnect();
    expect(wsInstance.close).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60000);
    expect(wsInstance.close).toHaveBeenCalledTimes(1);
    expect(global.WebSocket).toHaveBeenCalledTimes(1);
  });
});
