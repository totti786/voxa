import http from 'http';
import crypto from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { validateClientMessage, encodeServerMessage, PROTOCOL_VERSION } from './protocol.js';
import type { Router } from 'mediasoup/types';
import { joinRoom, refuseEntry, leaveRoom, setMute, transferOwnership, kickPeer, forceMutePeer } from '../room/manager.js';
import { roomState } from '../room/state.js';
import type { Peer, Room } from '../room/state.js';
import { isPrivateId, privateRoomId, ticketFits } from '../room/access.js';
import { closeRouter, createRouter, getRouter } from '../sfu/router.js';
import { createPeerTransports } from '../sfu/peer.js';
import { connectTransport, produce, createConsumer } from '../sfu/integration.js';
import { loadConfig, buildIceServers } from '../config.js';
import { clientIp } from './clientIp.js';
import { RateLimiter } from './rateLimit.js';
import type { JoinMessage, ServerMessage } from '../types.js';

interface ClientContext {
  peerId: string;
  roomId: string | null;
  ws: WebSocket;
  ip: string;
  origin: string;
  lastActivityAt: number;
  timedOut?: boolean;
}

/** What a browser sends when its page is closed or left. */
const GOING_AWAY = 1001;

const clients = new Map<WebSocket, ClientContext>();
const routerLocks = new Map<string, Promise<Router>>();

// Joining a full room and talking normally stays far below these. The address
// limit is generous because one address can be a whole household or office.
const peerLimiter = new RateLimiter(60, 10_000);
/** The host of a private room may post chat for everyone in it. */
const hostLimiter = new RateLimiter(300, 10_000);
const ipLimiter = new RateLimiter(1200, 60_000);
const chatLimiter = new RateLimiter(8, 10_000);
const reactionLimiter = new RateLimiter(12, 10_000);

/** How long someone's place, and the call in it, is held after their connection drops. */
let holdMs = 60_000;
/** Most drops are over within this time, so nobody needs to hear about them. */
let awayAfterMs = 4_000;
/** A page that is still open answers well within this time, even on a phone in a pocket. */
let answerMs = 3_000;
let siteOrigins: string[] = [];
let appOrigins: string[] = [];

export function createSignalingServer(options: {
  port?: number;
  server?: http.Server;
  idleTimeoutMs?: number;
  idleCheckIntervalMs?: number;
  allowedOrigins?: string[];
  appOrigins?: string[];
  heartbeatMs?: number;
  holdMs?: number;
  awayAfterMs?: number;
  answerMs?: number;
}): WebSocketServer {
  holdMs = options.holdMs ?? holdMs;
  awayAfterMs = options.awayAfterMs ?? awayAfterMs;
  answerMs = options.answerMs ?? answerMs;
  siteOrigins = options.allowedOrigins ?? [];
  appOrigins = options.appOrigins ?? [];
  const wss = new WebSocketServer({ ...options, maxPayload: 65536 });
  const idleTimeoutMs = options.idleTimeoutMs ?? 60000;
  const idleCheckIntervalMs = options.idleCheckIntervalMs ?? 5000;

  const idleCheckTimer = setInterval(() => {
    const now = Date.now();
    for (const ctx of clients.values()) {
      if (now - ctx.lastActivityAt > idleTimeoutMs) {
        console.warn(`[WS] Idle timeout for peer ${ctx.peerId}`);
        ctx.timedOut = true;
        ctx.ws.close(GOING_AWAY, 'idle_timeout');
        // A connection that has gone quiet won't answer the goodbye either.
        setTimeout(() => ctx.ws.terminate(), 2000).unref();
      }
    }
    ipLimiter.prune(now);
  }, idleCheckIntervalMs);

  // Browsers answer these by themselves, even when a phone in a pocket has slowed
  // the page's own timers right down.
  const heartbeat = setInterval(() => {
    for (const { ws } of clients.values()) if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, options.heartbeatMs ?? 15_000);

  wss.on('close', () => {
    clearInterval(idleCheckTimer);
    clearInterval(heartbeat);
  });

  wss.on('connection', (ws, req) => {
    const origin = req.headers.origin ?? '';
    if (siteOrigins.length && !siteOrigins.includes(origin) && !appOrigins.includes(origin)) {
      ws.close(1008, 'origin_not_allowed');
      return;
    }
    const peerId = generatePeerId();
    const ip = clientIp(
      req.socket.remoteAddress,
      req.headers['x-forwarded-for'],
      req.headers['cf-connecting-ip']
    );
    const now = Date.now();
    clients.set(ws, { peerId, roomId: null, ws, ip, origin, lastActivityAt: now });

    // Send protocol version handshake immediately
    send(ws, { type: 'welcome', version: PROTOCOL_VERSION });

    ws.on('pong', () => {
      const ctx = clients.get(ws);
      if (ctx) ctx.lastActivityAt = Date.now();
    });

    ws.on('message', (raw) => {
      const now = Date.now();
      const ctx = clients.get(ws);
      if (!ctx) return;
      ctx.lastActivityAt = now;

      if (!ipLimiter.allow(ctx.ip, now)) {
        send(ws, { type: 'error', message: 'ip_rate_limited' });
        ws.close(1008, 'ip_rate_limited');
        return;
      }
      if (!(runsAppRoom(ctx) ? hostLimiter : peerLimiter).allow(peerId, now)) {
        send(ws, { type: 'error', message: 'rate_limited' });
        ws.close(1008, 'rate_limited');
        return;
      }

      let data: unknown;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        send(ws, { type: 'error', message: 'invalid_json' });
        return;
      }

      // Handle keepalive ping — reply with pong so client resets its timeout
      if (data && typeof data === 'object' && (data as Record<string, unknown>).type === 'ping') {
        send(ws, { type: 'pong' });
        return;
      }

      const msg = validateClientMessage(data);
      if (!msg) {
        send(ws, { type: 'error', message: 'invalid_message' });
        return;
      }

      handleMessage(ws, msg).catch((err) => {
        console.error('Message handler error:', err);
        send(ws, { type: 'error', message: 'Internal error' });
      });
    });

    ws.on('close', (code) => {
      const ctx = clients.get(ws);
      clients.delete(ws);
      peerLimiter.forget(peerId);
      hostLimiter.forget(peerId);
      if (ctx?.roomId) {
        const closedPage = code === GOING_AWAY && !ctx.timedOut;
        if (!closedPage && roomState.getPeer(ctx.roomId, ctx.peerId)?.resumable) holdPlace(ctx.roomId, ctx.peerId);
        else handlePeerLeave(ctx.roomId, ctx.peerId);
      }
    });
  });

  return wss;
}

async function handleMessage(ws: WebSocket, msg: ReturnType<typeof validateClientMessage>): Promise<void> {
  if (!msg) return;
  const ctx = clients.get(ws);
  if (!ctx) return;

  switch (msg.type) {
    case 'join': {
      if (ctx.roomId) {
        send(ws, { type: 'error', message: 'already_in_room' });
        return;
      }
      const refusal = msg.access || isPrivateId(msg.room) ? admitToAppRoom(ctx, msg) : null;
      if (refusal || (!msg.access && siteOrigins.length && !siteOrigins.includes(ctx.origin))) {
        send(ws, { type: 'error', message: refusal ?? 'app_refused' });
        return;
      }
      const previousOwner = msg.access ? null : roomState.getRoom(msg.room)?.ownerPeerId;
      const denied = refuseEntry(msg.room, msg.password, msg.client_id);
      if (denied) {
        send(ws, { type: 'error', message: denied });
        return;
      }
      const forceMuted = clearPlacesOf(msg);
      if (msg.access) replaceUser(msg.room, msg.access.user);
      const result = joinRoom(msg.room, ctx.peerId, msg.display_name, ctx.peerId, msg.password, msg.client_id, {
        sessionId: msg.session_id,
        color: msg.color,
        muted: msg.muted,
        forceMuted,
        resumable: msg.resumable && !!msg.session_id,
        audio: msg.audio,
        user: msg.access?.user,
        host: !!msg.access?.secret,
      });
      if (!result.success) {
        send(ws, { type: 'error', message: result.error || 'join_failed' });
        return;
      }
      ctx.roomId = msg.room;

      const peer = roomState.getPeer(msg.room, ctx.peerId);
      if (!peer) return;
      try {
        if (msg.audio && !(await openAudio(ws, msg.room, peer))) return;
      } catch (err) {
        console.error('[SERVER] No room for another voice:', err);
        ctx.roomId = null;
        handlePeerLeave(msg.room, peer.id);
        send(ws, { type: 'error', message: 'join_failed' });
        return;
      }

      const room = roomState.getRoom(msg.room);
      send(ws, {
        type: 'joined',
        peers: result.peers || [],
        self_peer_id: ctx.peerId,
        is_owner: room ? room.ownerPeerId === ctx.peerId : false,
        ...(peer.forceMuted ? { force_muted: true } : {}),
        ...(room?.app ? { chat: (room.recentChat ?? []).map(({ peerId, ...said }) => ({ peer_id: peerId, ...said })) } : {}),
      });

      broadcast(msg.room, { type: 'peer_joined', peer: roomState.toPeerInfo(peer, room) }, ctx.peerId);
      if (previousOwner && previousOwner !== ctx.peerId && room?.ownerPeerId === ctx.peerId) {
        broadcast(msg.room, { type: 'ownership_changed', peer_id: ctx.peerId }, ctx.peerId);
      }
      if (!msg.access) questionOtherTabs(msg.room, peer);
      break;
    }
    case 'resume': {
      const peer = ctx.roomId ? undefined : roomState.findPeerBySession(msg.room, msg.session_id);
      if (!peer?.resumable) {
        send(ws, { type: 'error', message: 'resume_failed' });
        return;
      }
      takePlace(ctx, msg.room, peer);
      const room = roomState.getRoom(msg.room);
      send(ws, {
        type: 'resumed',
        peers: roomState.getPeers(msg.room).filter((p) => p !== peer).map((p) => roomState.toPeerInfo(p, room)),
        self_peer_id: peer.id,
        is_owner: room?.ownerPeerId === peer.id,
        muted: peer.muted,
        force_muted: peer.forceMuted ?? false,
        audio: peer.audio !== false,
        consumers: Array.from(peer.consumers.values(), (consumer) => ({
          consumerId: consumer.id,
          producerId: consumer.producerId,
          peerId: (consumer.appData as { producerPeerId: string }).producerPeerId,
          kind: consumer.kind,
          rtpParameters: consumer.rtpParameters,
        })),
      });
      const missed = msg.chat_after === undefined ? [] : (room?.recentChat ?? []).filter((c) => c.timestamp > msg.chat_after!);
      for (const { peerId, ...said } of missed) {
        if (peerId !== peer.id) send(ws, { type: 'chat', peer_id: peerId, ...said });
      }
      // Someone may have started sending while there was nobody to tell.
      await createConsumersForPeer(msg.room, peer.id);
      break;
    }
    case 'start_audio': {
      const peer = ctx.roomId ? roomState.getPeer(ctx.roomId, ctx.peerId) : undefined;
      // A page asks one thing at a time and waits for the answer.
      if (!ctx.roomId || !peer || peer.audioStarting) return;
      const { roomId } = ctx;
      if (peer.audio === false) {
        peer.audio = true;
        try {
          if (!(await openAudio(ws, roomId, peer))) return;
        } catch (err) {
          console.error('[SERVER] No room for another voice:', err);
          peer.audio = false;
          send(ws, { type: 'error', message: 'audio_unavailable' });
          return;
        }
        broadcast(roomId, { type: 'peer_audio', peer_id: peer.id, audio: true }, peer.id);
      }
      send(ws, { type: 'audio_started' });
      break;
    }
    case 'stop_audio': {
      const peer = ctx.roomId ? roomState.getPeer(ctx.roomId, ctx.peerId) : undefined;
      if (!ctx.roomId || !peer || peer.audioStarting) return;
      if (peer.audio !== false) {
        peer.audio = false;
        closeAudio(ctx.roomId, peer);
        broadcast(ctx.roomId, { type: 'peer_audio', peer_id: peer.id, audio: false }, peer.id);
      }
      send(ws, { type: 'audio_stopped' });
      break;
    }
    case 'mute_user': {
      const app = runsAppRoom(ctx);
      if (!app || !ctx.roomId) { send(ws, { type: 'error', message: 'not_owner' }); return; }
      if (msg.muted) app.muted.add(msg.user);
      else app.muted.delete(msg.user);
      const peer = roomState.findPeerByUser(ctx.roomId, msg.user);
      if (peer && peer.id !== ctx.peerId && !!peer.forceMuted !== msg.muted) await muteForAll(ctx.roomId, peer.id, msg.muted);
      break;
    }
    case 'remove_user': {
      const app = runsAppRoom(ctx);
      if (!app || !ctx.roomId) { send(ws, { type: 'error', message: 'not_owner' }); return; }
      const peer = roomState.findPeerByUser(ctx.roomId, msg.user);
      if (peer?.id === ctx.peerId) return;
      app.removed.add(msg.user);
      if (peer) sendAway(ctx.roomId, peer.id, 'kicked_by_owner');
      break;
    }
    case 'restart_ice': {
      const peer = ctx.roomId ? roomState.getPeer(ctx.roomId, ctx.peerId) : undefined;
      const transport = msg.direction === 'send' ? peer?.sendTransport : peer?.recvTransport;
      if (!transport || transport.closed) {
        send(ws, { type: 'transport_failed', direction: msg.direction, message: 'restart_ice_failed' });
        return;
      }
      send(ws, { type: 'ice_restarted', direction: msg.direction, iceParameters: await transport.restartIce() });
      break;
    }
    case 'leave': {
      if (ctx.roomId) {
        handlePeerLeave(ctx.roomId, ctx.peerId);
        ctx.roomId = null;
      }
      break;
    }
    case 'mute': {
      if (!ctx.roomId) break;
      const peer = roomState.getPeer(ctx.roomId, ctx.peerId);
      if (peer && peer.forceMuted && !msg.muted) {
        send(ws, { type: 'error', message: 'force_muted' });
        return;
      }
      setMute(ctx.roomId, ctx.peerId, msg.muted);
      broadcast(ctx.roomId, { type: 'peer_mute', peer_id: ctx.peerId, muted: msg.muted });
      break;
    }
    case 'speaking': {
      if (ctx.roomId) {
        broadcast(ctx.roomId, { type: 'peer_speaking', peer_id: ctx.peerId, speaking: msg.speaking });
      }
      break;
    }
    case 'kick_peer': {
      if (!ctx.roomId) { send(ws, { type: 'error', message: 'not_in_room' }); return; }
      const room = roomState.getRoom(ctx.roomId);
      if (!room || room.ownerPeerId !== ctx.peerId) { send(ws, { type: 'error', message: 'not_owner' }); return; }
      if (msg.peer_id === ctx.peerId || !roomState.getPeer(ctx.roomId, msg.peer_id)) return;
      // Ban first: once the peer has left, the room no longer knows who to ban.
      kickPeer(ctx.roomId, msg.peer_id);
      sendAway(ctx.roomId, msg.peer_id, 'kicked_by_owner');
      break;
    }
    case 'force_mute': {
      if (!ctx.roomId) { send(ws, { type: 'error', message: 'not_in_room' }); return; }
      const room = roomState.getRoom(ctx.roomId);
      if (!room || room.ownerPeerId !== ctx.peerId) { send(ws, { type: 'error', message: 'not_owner' }); return; }
      await muteForAll(ctx.roomId, msg.peer_id, msg.muted);
      break;
    }
    case 'chat': {
      if (!ctx.roomId) {
        send(ws, { type: 'error', message: 'not_in_room' });
        return;
      }
      const app = roomState.getRoom(ctx.roomId)?.app;
      const isHost = !!runsAppRoom(ctx);
      if (app && !isHost && (app.hostChat || msg.as !== undefined)) {
        send(ws, { type: 'error', message: 'host_only' });
        return;
      }
      const author = app && msg.as !== undefined ? roomState.findPeerByUser(ctx.roomId, msg.as) : roomState.getPeer(ctx.roomId, ctx.peerId);
      if (!author) {
        send(ws, { type: 'error', message: 'peer_not_found' });
        return;
      }
      if (!chatLimiter.allow(author.id, Date.now())) {
        send(ws, { type: 'error', message: 'chat_rate_limited' });
        return;
      }
      const timestamp = Date.now();
      const said = { text: msg.text, timestamp, ...(app ? { user: author.user, name: author.displayName } : {}) };
      roomState.rememberChat(ctx.roomId, { peerId: ctx.peerId, ...said });
      broadcast(ctx.roomId, { type: 'chat', peer_id: ctx.peerId, ...said }, ctx.peerId);
      break;
    }
    case 'reaction': {
      if (!ctx.roomId || !reactionLimiter.allow(ctx.peerId, Date.now())) return;
      broadcast(ctx.roomId, { type: 'reaction', peer_id: ctx.peerId, emoji: msg.emoji }, ctx.peerId);
      break;
    }
    case 'connect_transport': {
      if (!ctx.roomId) {
        send(ws, { type: 'error', message: 'not_in_room' });
        return;
      }
      const pair = roomState.getPeer(ctx.roomId, ctx.peerId);
      const transport = msg.direction === 'send' ? pair?.sendTransport : pair?.recvTransport;
      try {
        const dtlsParams = (msg.dtlsParameters || {}) as Parameters<import('mediasoup/types').WebRtcTransport['connect']>[0]['dtlsParameters'];
        const ok = await connectTransport(ctx.roomId, ctx.peerId, msg.direction, dtlsParams);
        if (transport?.closed) return;
        if (!ok) {
          send(ws, { type: 'transport_failed', direction: msg.direction, message: 'connect_transport_failed' });
          return;
        }
        send(ws, { type: 'transport_connected', direction: msg.direction });
        if (msg.direction === 'recv') {
          await createConsumersForPeer(ctx.roomId, ctx.peerId);
        }
      } catch (err) {
        // Closed by them leaving the voices: not a failure, and the next try is none of its business.
        if (transport?.closed) return;
        console.error('[SERVER] connect_transport error:', err);
        send(ws, { type: 'transport_failed', direction: msg.direction, message: 'connect_transport_error' });
      }
      break;
    }
    case 'produce': {
      if (!ctx.roomId) {
        send(ws, { type: 'error', message: 'not_in_room' });
        return;
      }
      const producerId = await produce(ctx.roomId, ctx.peerId, msg.kind, msg.rtpParameters as Parameters<import('mediasoup/types').WebRtcTransport['produce']>[0]['rtpParameters']);
      if (!producerId) {
        send(ws, { type: 'error', message: 'produce_failed' });
        return;
      }
      send(ws, { type: 'producer_created', producerId });

      const producerPeer = roomState.getPeer(ctx.roomId, ctx.peerId);
      if (producerPeer && producerPeer.producer) {
        // A reconnect must not be a way around the owner's mute.
        if (producerPeer.forceMuted) await producerPeer.producer.pause();
        // Kept apart from ctx: a call can move to a new connection.
        const { roomId, peerId } = ctx;
        producerPeer.producer.on('@close', () => {
          const stillHere = roomState.getPeer(roomId, peerId);
          if (!stillHere) return;
          broadcast(roomId, { type: 'producer_closed', producerId, peerId: peerId }, peerId);
          const otherPeers = roomState.getPeers(roomId).filter((p) => p.id !== peerId);
          for (const otherPeer of otherPeers) {
            if (otherPeer.consumers) {
              for (const [consumerId, consumer] of otherPeer.consumers) {
                if (consumer.appData && (consumer.appData as Record<string, unknown>).producerPeerId === peerId) {
                  consumer.close();
                  otherPeer.consumers.delete(consumerId);
                }
              }
            }
          }
        });
      }

      const peers = roomState.getPeers(ctx.roomId).filter((p) => p.id !== ctx.peerId);
      for (const otherPeer of peers) {
        await createConsumersForPeer(ctx.roomId, otherPeer.id);
      }
      break;
    }
    case 'client_rtp_capabilities': {
      if (!ctx.roomId) {
        send(ws, { type: 'error', message: 'not_in_room' });
        return;
      }
      const peer = roomState.getPeer(ctx.roomId, ctx.peerId);
      if (peer) {
        peer.rtpCapabilities = msg.rtpCapabilities as import('mediasoup/types').RtpCapabilities;
      }
      await createConsumersForPeer(ctx.roomId, ctx.peerId);
      break;
    }
    case 'resume_consumer': {
      if (!ctx.roomId) {
        send(ws, { type: 'error', message: 'not_in_room' });
        return;
      }
      const peer = roomState.getPeer(ctx.roomId, ctx.peerId);
      if (!peer || !peer.consumers) {
        send(ws, { type: 'error', message: 'peer_not_found' });
        return;
      }
      const consumer = peer.consumers.get(msg.consumerId);
      if (!consumer) {
        send(ws, { type: 'error', message: 'consumer_not_found' });
        return;
      }
      await consumer.resume();
      break;
    }
    case 'offer': {
      send(ws, { type: 'error', message: 'use_transport_flow' });
      break;
    }
  }
}

/** Whether this may join a private room. Answers null, or why not. */
function admitToAppRoom(ctx: ClientContext, msg: JoinMessage): string | null {
  const { access } = msg;
  if (!appOrigins.includes(ctx.origin)) return 'app_refused';
  if (!access) return 'bad_ticket';
  if (access.secret) {
    if (privateRoomId(access.secret) !== msg.room) return 'bad_ticket';
    roomState.openAppRoom(msg.room, access.secret, !!access.hostChat);
    return null;
  }
  const app = roomState.getRoom(msg.room)?.app;
  // Not opened by its host yet, or gone in a restart: worth asking again.
  if (!app) return 'no_room';
  if (!access.ticket || !ticketFits(app.secret, access.user, access.ticket)) return 'bad_ticket';
  return app.removed.has(access.user) ? 'banned' : null;
}

/** The private room this connection is the host of, if any. */
function runsAppRoom(ctx: ClientContext): Room['app'] {
  const room = ctx.roomId ? roomState.getRoom(ctx.roomId) : undefined;
  return room?.app && room.ownerPeerId === ctx.peerId ? room.app : undefined;
}

/** The same person from another page takes over, rather than being there twice. */
function replaceUser(roomId: string, user: string): void {
  const before = roomState.findPeerByUser(roomId, user);
  if (before) sendAway(roomId, before.id, 'replaced');
}

/** Take someone out of a room and tell them why, if there is still anyone to tell. */
function sendAway(roomId: string, peerId: string, reason: 'kicked_by_owner' | 'replaced'): void {
  const target = findClientByPeerId(peerId);
  if (target) {
    send(target.ws, { type: 'kicked', reason });
    target.roomId = null;
    setTimeout(() => {
      if (target.ws.readyState === WebSocket.OPEN) target.ws.close(1008, 'kicked');
    }, 2000);
  }
  handlePeerLeave(roomId, peerId, reason === 'replaced' ? {} : { reason: 'kicked' });
}

async function muteForAll(roomId: string, peerId: string, muted: boolean): Promise<void> {
  if (!forceMutePeer(roomId, peerId, muted)) return;
  const producer = roomState.getPeer(roomId, peerId)?.producer;
  if (muted) await producer?.pause();
  else await producer?.resume();
  broadcast(roomId, { type: 'peer_force_muted', peer_id: peerId, muted });
  broadcast(roomId, { type: 'peer_mute', peer_id: peerId, muted });
}

/** Set up both directions of someone's audio. False if they left in the meantime. */
async function openAudio(ws: WebSocket, roomId: string, peer: Peer): Promise<boolean> {
  peer.audioStarting = true;
  try {
    let router = getRouter(roomId);
    if (!router) {
      let lock = routerLocks.get(roomId);
      if (!lock) {
        lock = createRouter(roomId).finally(() => routerLocks.delete(roomId));
        routerLocks.set(roomId, lock);
      }
      router = await lock;
    }
    send(ws, { type: 'router_capabilities', rtpCapabilities: router.rtpCapabilities });

    const { sendTransport, recvTransport } = await createPeerTransports(router, peer.id);
    if (roomState.getPeer(roomId, peer.id) !== peer) {
      sendTransport.close();
      recvTransport.close();
      return false;
    }
    peer.sendTransport = sendTransport;
    peer.recvTransport = recvTransport;

    const iceServers = buildIceServers(loadConfig());
    for (const [direction, transport] of [['send', sendTransport], ['recv', recvTransport]] as const) {
      send(ws, {
        type: 'transport_params',
        direction,
        id: transport.id,
        iceParameters: transport.iceParameters,
        iceCandidates: transport.iceCandidates,
        dtlsParameters: transport.dtlsParameters,
        iceServers,
      });
    }
    return true;
  } finally {
    peer.audioStarting = false;
  }
}

/** Take someone's audio down, whether they leave the room or only the voices. */
function closeAudio(roomId: string, peer: Peer): void {
  peer.producer?.close();
  peer.consumers.forEach((consumer) => consumer.close());
  peer.consumers.clear();
  peer.sendTransport?.close();
  peer.recvTransport?.close();
  peer.producer = undefined;
  peer.sendTransport = undefined;
  peer.recvTransport = undefined;
  peer.rtpCapabilities = undefined;

  for (const other of roomState.getPeers(roomId)) {
    if (other === peer) continue;
    for (const [consumerId, consumer] of other.consumers ?? []) {
      if ((consumer.appData as Record<string, unknown> | undefined)?.producerPeerId !== peer.id) continue;
      consumer.close();
      other.consumers.delete(consumerId);
    }
  }
}

/**
 * Free the places left behind by whoever is joining: by the same page, or by the same
 * browser since it was closed, whatever name they had. Running the room falls to the
 * next to join, so to them. Returns whether the owner had muted them.
 */
function clearPlacesOf({ room, client_id, session_id, access }: JoinMessage): boolean {
  let forceMuted = false;
  for (const peer of roomState.getPeers(room)) {
    const connection = findClientByPeerId(peer.id);
    const samePage = !!session_id && peer.sessionId === session_id;
    // Another tab of theirs may really be open. In an app's room, the app says who is who.
    const sameBrowser = !access && peer.banKey === client_id && !connection;
    if (!samePage && !sameBrowser) continue;
    if (!access && peer.forceMuted) forceMuted = true;
    if (connection) connection.roomId = null;
    handlePeerLeave(room, peer.id, { comingBack: true });
    connection?.ws.close(1000, 'replaced');
  }
  return forceMuted;
}

/** A closed browser's connection can look open for minutes. See if anyone is there. */
function questionOtherTabs(roomId: string, newcomer: Peer): void {
  const others = roomState.getPeers(roomId).filter((peer) => peer !== newcomer && peer.banKey === newcomer.banKey);
  const asked = Date.now();
  for (const peer of others) {
    findClientByPeerId(peer.id)?.ws.ping();
    setTimeout(() => {
      if (roomState.getPeer(roomId, peer.id) !== peer || roomState.getPeer(roomId, newcomer.id) !== newcomer) return;
      const connection = findClientByPeerId(peer.id);
      if (connection && connection.lastActivityAt >= asked) return;
      const owned = roomState.getRoom(roomId)?.ownerPeerId === peer.id;
      if (peer.forceMuted) void muteForAll(roomId, newcomer.id, true);
      if (connection) connection.roomId = null;
      handlePeerLeave(roomId, peer.id, { comingBack: true });
      connection?.ws.terminate();
      if (!owned) return;
      transferOwnership(roomId, newcomer.id);
      broadcast(roomId, { type: 'ownership_changed', peer_id: newcomer.id });
    }, answerMs).unref();
  }
}

/** Keep someone in the room, audio included, while their page finds its way back. */
function holdPlace(roomId: string, peerId: string): void {
  const peer = roomState.getPeer(roomId, peerId);
  if (!peer) return;
  releaseHold(peer);
  peer.awayTimer = setTimeout(() => {
    peer.away = true;
    broadcast(roomId, { type: 'peer_away', peer_id: peerId, away: true });
  }, awayAfterMs);
  peer.holdTimer = setTimeout(() => handlePeerLeave(roomId, peerId), holdMs);
}

function releaseHold(peer: Peer): void {
  clearTimeout(peer.awayTimer);
  clearTimeout(peer.holdTimer);
  peer.awayTimer = undefined;
  peer.holdTimer = undefined;
}

/** Put a new connection in the place of the one that dropped, which may still look open. */
function takePlace(ctx: ClientContext, roomId: string, peer: Peer): void {
  const before = findClientByPeerId(peer.id);
  if (before && before !== ctx) {
    before.roomId = null;
    before.ws.terminate();
  }
  releaseHold(peer);
  ctx.peerId = peer.id;
  ctx.roomId = roomId;
  if (peer.away) {
    peer.away = false;
    broadcast(roomId, { type: 'peer_away', peer_id: peer.id, away: false }, peer.id);
  }
}

function handlePeerLeave(roomId: string, peerId: string, { reason, comingBack }: { reason?: 'kicked'; comingBack?: boolean } = {}): void {
  chatLimiter.forget(peerId);
  reactionLimiter.forget(peerId);
  const peer = roomState.getPeer(roomId, peerId);
  if (peer) {
    releaseHold(peer);
    closeAudio(roomId, peer);
  }

  const room = roomState.getRoom(roomId);
  const wasOwner = room?.ownerPeerId === peerId;

  const isLastPeer = room ? room.peers.size === 1 && room.peers.has(peerId) : false;

  leaveRoom(roomId, peerId);
  broadcast(roomId, { type: 'peer_left', peer_id: peerId, ...(reason ? { reason } : {}) });

  // The host of a private room comes back to it; until then nobody runs it.
  if (wasOwner) {
    const nextOwner = room?.app || comingBack ? undefined : roomState.getLongestTenurePeer(roomId);
    if (nextOwner) {
      for (const liftedId of roomState.clearForceMutedFlags(roomId)) {
        void roomState.getPeer(roomId, liftedId)?.producer?.resume();
        broadcast(roomId, { type: 'peer_force_muted', peer_id: liftedId, muted: false });
      }
      transferOwnership(roomId, nextOwner.id);
      broadcast(roomId, { type: 'ownership_changed', peer_id: nextOwner.id });
    } else {
      transferOwnership(roomId, '');
    }
  }

  if (isLastPeer) closeRouter(roomId);
}

async function createConsumersForPeer(roomId: string, peerId: string): Promise<void> {
  const peer = roomState.getPeer(roomId, peerId);
  if (!peer || !peer.rtpCapabilities || !peer.recvTransport) return;

  const existingPeers = roomState.getPeers(roomId).filter((p) => p.id !== peerId && p.producer);
  for (const existingPeer of existingPeers) {
    const { producer } = existingPeer;
    if (!producer || producer.closed) continue;
    const hasConsumer = Array.from(peer.consumers.values()).some((c) => c.producerId === producer.id);
    if (hasConsumer) continue;

    const consumerInfo = await createConsumer(roomId, peerId, producer);
    if (!consumerInfo) continue;
    const ctx = findClientByPeerId(peerId);
    if (!ctx) continue; // Told about it when they resume.
    send(ctx.ws, {
      type: 'consumer_created',
      consumerId: consumerInfo.consumerId,
      producerId: consumerInfo.producerId,
      peerId: existingPeer.id,
      kind: consumerInfo.kind,
      rtpParameters: consumerInfo.rtpParameters,
    });
  }
}

function broadcast(roomId: string, msg: ServerMessage, excludePeerId?: string): void {
  for (const ctx of clients.values()) {
    if (ctx.roomId === roomId && ctx.peerId !== excludePeerId) {
      send(ctx.ws, msg);
    }
  }
}

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(encodeServerMessage(msg));
  }
}

function generatePeerId(): string {
  return `peer_${crypto.randomUUID()}`;
}

function findClientByPeerId(peerId: string): ClientContext | undefined {
  for (const ctx of clients.values()) {
    if (ctx.peerId === peerId) return ctx;
  }
  return undefined;
}
