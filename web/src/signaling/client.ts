import type { Access, ClientMessage, ServerMessage } from '../types.js';

export const PROTOCOL_VERSION = 1;

export type MessageHandler = (msg: ServerMessage) => void | Promise<void>;
export type ConnectHandler = () => void;
export type DisconnectHandler = () => void;
export type ReconnectingHandler = () => void;
export type VersionMismatchHandler = (serverVersion: number) => void;

interface QueuedMessage {
  data: string;
  resolve: () => void;
}

const PING_INTERVAL_MS = 15000;
const PONG_TIMEOUT_MS = 30000;
/** A last question before giving up on a quiet connection: a sleeping phone may just be behind. */
const PROBE_MS = 2500;
const DIAL_TIMEOUT_MS = 8000;
const FIRST_RETRY_MS = 250;

export class SignalingClient {
  private ws: WebSocket | null = null;
  private url: string;
  private reconnectDelay = FIRST_RETRY_MS;
  private maxReconnectDelay = 8000;
  private shouldReconnect = true;
  private messageHandlers: MessageHandler[] = [];
  private connectHandlers: ConnectHandler[] = [];
  private disconnectHandlers: DisconnectHandler[] = [];
  private reconnectingHandlers: ReconnectingHandler[] = [];
  private versionMismatchHandlers: VersionMismatchHandler[] = [];
  private messageQueue: QueuedMessage[] = [];
  private processingQueue = false;
  private sendQueue: ClientMessage[] = [];
  private firstMessage = true;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private dialTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  readonly clientId: string;
  /** New for every page load, so the server can tell a reconnect from a second tab. */
  sessionId = randomId();

  constructor(url: string, clientId = getClientId()) {
    this.url = url;
    this.clientId = clientId;
  }

  connect(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.shouldReconnect = true;
    this.sendQueue = [];
    this.firstMessage = true;
    const socket = new WebSocket(this.url);
    this.ws = socket;
    // On a dead network a connection attempt can hang for minutes.
    this.dialTimer = setTimeout(() => this.drop(socket), DIAL_TIMEOUT_MS);

    socket.onopen = () => {
      if (this.ws !== socket) return;
      if (this.dialTimer) clearTimeout(this.dialTimer);
      this.reconnectDelay = FIRST_RETRY_MS;
      this.startKeepAlive(socket);
      // Joining or coming back goes first: the rest means nothing outside a room.
      this.connectHandlers.forEach((h) => h());
      this.flushSendQueue();
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket) return;
      this.resetPongTimeout(socket);
      let data: string;
      if (typeof event.data === 'string') {
        data = event.data;
      } else if (event.data instanceof Blob) {
        console.error('[WS] Received binary Blob, skipping');
        return;
      } else {
        data = String(event.data);
      }
      this.enqueueMessage(data);
    };

    socket.onclose = () => this.drop(socket);

    socket.onerror = (err) => {
      if (this.ws !== socket) return;
      console.error('WebSocket error:', err);
    };
  }

  /** Let go of a connection now, without waiting for a goodbye that may never come. */
  private drop(socket: WebSocket): void {
    if (this.ws !== socket) return;
    this.stopKeepAlive();
    this.ws = null;
    if (socket.readyState !== WebSocket.CLOSED) socket.close();
    this.disconnectHandlers.forEach((h) => h());
    if (this.shouldReconnect) {
      this.reconnectingHandlers.forEach((h) => h());
      this.scheduleReconnect();
    }
  }

  /** On another network the old connection is dead, whatever it says, so dial again now. */
  redial(): void {
    if (!this.shouldReconnect || (!this.ws && !this.reconnectTimer)) return;
    if (this.ws) this.drop(this.ws);
    this.clearReconnectTimer();
    this.reconnectDelay = FIRST_RETRY_MS;
    this.connect();
  }

  /** Find out quickly whether the connection still works, and dial again if it doesn't. */
  probe(): void {
    if (!this.shouldReconnect) return;
    const socket = this.ws;
    if (!socket) {
      this.redial();
      return;
    }
    if (socket.readyState !== WebSocket.OPEN || this.probeTimer) return;
    socket.send(JSON.stringify({ type: 'ping' }));
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      console.warn('[WS] No answer, connecting again');
      this.drop(socket);
    }, PROBE_MS);
  }

  private enqueueMessage(data: string): void {
    const promise = new Promise<void>((resolve) => {
      this.messageQueue.push({ data, resolve });
    });
    if (!this.processingQueue) {
      this.processQueue();
    }
    return void promise;
  }

  private async processQueue(): Promise<void> {
    this.processingQueue = true;
    while (this.messageQueue.length > 0) {
      const item = this.messageQueue.shift()!;
      try {
        const msg = JSON.parse(item.data) as ServerMessage;

        // Check protocol version on first message
        if (this.firstMessage) {
          this.firstMessage = false;
          if (msg.type === 'welcome') {
            if (msg.version !== PROTOCOL_VERSION) {
              console.error(`[WS] Protocol version mismatch: server=${msg.version}, client=${PROTOCOL_VERSION}`);
              this.versionMismatchHandlers.forEach((h) => h(msg.version));
              this.shouldReconnect = false;
              this.ws?.close();
              this.messageQueue = [];
              break;
            }
            // Welcome acknowledged — don't pass to regular handlers
            item.resolve();
            continue;
          }
        }
        for (const h of this.messageHandlers) {
          await h(msg);
        }
      } catch (err) {
        console.error('[WS] Error handling message:', err, item.data.slice(0, 200));
      }
      item.resolve();
    }
    this.processingQueue = false;
  }

  private flushSendQueue(): void {
    while (this.sendQueue.length > 0) {
      const msg = this.sendQueue.shift()!;
      this.ws?.send(JSON.stringify(msg));
    }
  }

  /** The page is closing for good, so nobody should wait for it to come back. */
  sayGoodbye(): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.leave();
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.stopKeepAlive();
    this.clearReconnectTimer();
    this.flushSendQueue();
    this.ws?.close();
    this.ws = null;
  }

  flushAndDisconnect(): void {
    this.shouldReconnect = false;
    this.stopKeepAlive();
    this.clearReconnectTimer();
    this.flushSendQueue();
    // Let go of the socket now, so joining another room straight away opens a
    // fresh one, but give the last messages a moment to get out.
    const ws = this.ws;
    this.ws = null;
    setTimeout(() => ws?.close(), 100);
  }

  /** Drop the connection and dial again, for when the call itself has failed. */
  reconnect(): void {
    this.shouldReconnect = true;
    if (this.ws) this.drop(this.ws);
  }

  /** Also while the page is hidden: a call goes on in a pocket. */
  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldReconnect) this.connect();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startKeepAlive(socket: WebSocket): void {
    this.pingTimer = setInterval(() => {
      if (this.ws === socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'ping' }));
      }
    }, PING_INTERVAL_MS);

    this.resetPongTimeout(socket);
  }

  /** Something arrived, so the connection works. */
  private resetPongTimeout(socket: WebSocket): void {
    if (this.pongTimer) clearTimeout(this.pongTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
    this.pongTimer = setTimeout(() => {
      if (this.ws === socket) this.probe();
    }, PONG_TIMEOUT_MS);
  }

  private stopKeepAlive(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
    if (this.probeTimer) clearTimeout(this.probeTimer);
    if (this.dialTimer) clearTimeout(this.dialTimer);
    this.probeTimer = null;
    this.dialTimer = null;
  }

  send(msg: ClientMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    } else {
      this.sendQueue.push(msg);
    }
  }

  onMessage(handler: MessageHandler): void {
    this.messageHandlers.push(handler);
  }

  onConnect(handler: ConnectHandler): void {
    this.connectHandlers.push(handler);
  }

  onDisconnect(handler: DisconnectHandler): void {
    this.disconnectHandlers.push(handler);
  }

  onReconnecting(handler: ReconnectingHandler): void {
    this.reconnectingHandlers.push(handler);
  }

  onVersionMismatch(handler: VersionMismatchHandler): void {
    this.versionMismatchHandlers.push(handler);
  }

  join(room: string, displayName: string, options: { password?: string; color?: number; muted?: boolean; audio?: boolean; access?: Access } = {}): void {
    this.send({ type: 'join', room, display_name: displayName, client_id: this.clientId, session_id: this.sessionId, resumable: true, ...options });
  }

  /** Ask for our place back, with the call that is still running in it. */
  resume(room: string, chatAfter?: number): void {
    this.send({ type: 'resume', room, session_id: this.sessionId, ...(chatAfter ? { chat_after: chatAfter } : {}) });
  }

  restartIce(direction: 'send' | 'recv'): void {
    this.send({ type: 'restart_ice', direction });
    // Whatever broke the audio may have broken this connection too.
    this.probe();
  }

  leave(): void {
    this.send({ type: 'leave' });
  }

  setMute(muted: boolean): void {
    this.send({ type: 'mute', muted });
  }

  setSpeaking(speaking: boolean): void {
    this.send({ type: 'speaking', speaking });
  }

  connectTransport(direction: 'send' | 'recv', dtlsParameters: unknown): void {
    this.send({ type: 'connect_transport', direction, dtlsParameters });
  }

  produce(kind: 'audio', rtpParameters: unknown): void {
    this.send({ type: 'produce', kind, rtpParameters });
  }

  sendRtpCapabilities(rtpCapabilities: unknown): void {
    this.send({ type: 'client_rtp_capabilities', rtpCapabilities });
  }

  resumeConsumer(consumerId: string): void {
    this.send({ type: 'resume_consumer', consumerId });
  }

  startAudio(): void {
    this.send({ type: 'start_audio' });
  }

  stopAudio(): void {
    this.send({ type: 'stop_audio' });
  }

  sendChat(text: string, as?: string): void {
    this.send({ type: 'chat', text, ...(as === undefined ? {} : { as }) });
  }

  muteUser(user: string, muted: boolean): void {
    this.send({ type: 'mute_user', user, muted });
  }

  removeUser(user: string): void {
    this.send({ type: 'remove_user', user });
  }

  sendReaction(emoji: string): void {
    this.send({ type: 'reaction', emoji });
  }

  kickPeer(peerId: string): void {
    this.send({ type: 'kick_peer', peer_id: peerId });
  }

  forceMute(peerId: string, muted: boolean): void {
    this.send({ type: 'force_mute', peer_id: peerId, muted });
  }
}

function getClientId(): string {
  const key = 'voxa-client-id';
  let storage: Storage | undefined;
  try {
    storage = typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    // Private browsing and non-browser test environments may deny storage.
  }
  const existing = storage?.getItem(key);
  if (existing && /^[a-zA-Z0-9_-]{16,128}$/.test(existing)) return existing;
  const value = randomId();
  storage?.setItem(key, value);
  return value;
}

export function randomId(): string {
  return globalThis.crypto?.randomUUID?.().replace(/-/g, '') ?? `${Date.now()}${Math.random().toString(36).slice(2)}`;
}
