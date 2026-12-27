import http from 'http';
import crypto from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { validateClientMessage, encodeServerMessage, PROTOCOL_VERSION } from './protocol.js';
import type { Router } from 'mediasoup/types';
import { joinRoom, leaveRoom, setMute, transferOwnership, kickPeer, forceMutePeer } from '../room/manager.js';
import { roomState } from '../room/state.js';
import { createRouter, getRouter } from '../sfu/router.js';
import { createPeerTransports } from '../sfu/peer.js';
import { connectTransport, produce, createConsumer } from '../sfu/integration.js';
import { loadConfig, buildIceServers } from '../config.js';
import { clientIp } from './clientIp.js';
import { RateLimiter } from './rateLimit.js';
import type { ServerMessage } from '../types.js';

interface ClientContext {
  peerId: string;
  roomId: string | null;
  ws: WebSocket;
  ip: string;
  lastActivityAt: number;
}

const clients = new Map<WebSocket, ClientContext>();
const routerLocks = new Map<string, Promise<Router>>();

// Joining a full room and talking normally stays far below these. The address
// limit is generous because one address can be a whole household or office.
const peerLimiter = new RateLimiter(60, 10_000);
const ipLimiter = new RateLimiter(1200, 60_000);
const chatLimiter = new RateLimiter(8, 10_000);
const reactionLimiter = new RateLimiter(12, 10_000);

export function createSignalingServer(options: {
  port?: number;
  server?: http.Server;
  idleTimeoutMs?: number;
  idleCheckIntervalMs?: number;
  allowedOrigins?: string[];
}): WebSocketServer {
  const wss = new WebSocketServer({ ...options, maxPayload: 65536 });
  const idleTimeoutMs = options.idleTimeoutMs ?? 60000;
  const idleCheckIntervalMs = options.idleCheckIntervalMs ?? 5000;

  const idleCheckTimer = setInterval(() => {
    const now = Date.now();
    for (const ctx of clients.values()) {
      if (now - ctx.lastActivityAt > idleTimeoutMs) {
        console.warn(`[WS] Idle timeout for peer ${ctx.peerId}`);
        ctx.ws.close(1001, 'idle_timeout');
      }
    }
    ipLimiter.prune(now);
  }, idleCheckIntervalMs);

  wss.on('close', () => {
    clearInterval(idleCheckTimer);
  });

  wss.on('connection', (ws, req) => {
    const origin = req.headers.origin;
    if (options.allowedOrigins?.length && (!origin || !options.allowedOrigins.includes(origin))) {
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
    clients.set(ws, { peerId, roomId: null, ws, ip, lastActivityAt: now });

    // Send protocol version handshake immediately
    send(ws, { type: 'welcome', version: PROTOCOL_VERSION });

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
      if (!peerLimiter.allow(peerId, now)) {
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

    ws.on('close', () => {
      const ctx = clients.get(ws);
      if (ctx && ctx.roomId) {
        handlePeerLeave(ctx.roomId, ctx.peerId);
      }
      clients.delete(ws);
      peerLimiter.forget(peerId);
      chatLimiter.forget(peerId);
      reactionLimiter.forget(peerId);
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
      if (msg.session_id) dropGhost(msg.room, msg.session_id);
      const previousOwner = roomState.getRoom(msg.room)?.ownerPeerId ?? null;
      const result = joinRoom(msg.room, ctx.peerId, msg.display_name, ctx.peerId, msg.password, msg.client_id, {
        sessionId: msg.session_id,
        color: msg.color,
        muted: msg.muted,
      });
      if (!result.success) {
        send(ws, { type: 'error', message: result.error || 'join_failed' });
        return;
      }
      ctx.roomId = msg.room;

      let router = getRouter(msg.room);
      if (!router) {
        let lock = routerLocks.get(msg.room);
        if (!lock) {
          lock = createRouter(msg.room).finally(() => {
            routerLocks.delete(msg.room);
          });
          routerLocks.set(msg.room, lock);
        }
        router = await lock;
      }

      send(ws, { type: 'router_capabilities', rtpCapabilities: router.rtpCapabilities });

      const transports = await createPeerTransports(router, ctx.peerId);
      const peer = roomState.getPeer(msg.room, ctx.peerId);
      if (!peer) {
        // They left while the transports were being made.
        transports.sendTransport.close();
        transports.recvTransport.close();
        return;
      }
      const config = loadConfig();
      const iceServers = buildIceServers(config);
      peer.sendTransport = transports.sendTransport;
      peer.recvTransport = transports.recvTransport;

      send(ws, {
        type: 'transport_params',
        direction: 'send',
        id: transports.sendTransport.id,
        iceParameters: transports.sendTransport.iceParameters,
        iceCandidates: transports.sendTransport.iceCandidates,
        dtlsParameters: transports.sendTransport.dtlsParameters,
        iceServers,
      });
      send(ws, {
        type: 'transport_params',
        direction: 'recv',
        id: transports.recvTransport.id,
        iceParameters: transports.recvTransport.iceParameters,
        iceCandidates: transports.recvTransport.iceCandidates,
        dtlsParameters: transports.recvTransport.dtlsParameters,
        iceServers,
      });

      const room = roomState.getRoom(msg.room);
      send(ws, {
        type: 'joined',
        peers: result.peers || [],
        self_peer_id: ctx.peerId,
        is_owner: room ? room.ownerPeerId === ctx.peerId : false,
      });

      broadcast(msg.room, { type: 'peer_joined', peer: roomState.toPeerInfo(peer, room) }, ctx.peerId);
      if (previousOwner && previousOwner !== ctx.peerId && room?.ownerPeerId === ctx.peerId) {
        broadcast(msg.room, { type: 'ownership_changed', peer_id: ctx.peerId }, ctx.peerId);
      }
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
      const targetCtx = findClientByPeerId(msg.peer_id);
      if (!targetCtx || targetCtx.roomId !== ctx.roomId || targetCtx === ctx) return;
      // Ban first: once the peer has left, the room no longer knows who to ban.
      kickPeer(ctx.roomId, msg.peer_id);
      send(targetCtx.ws, { type: 'kicked', reason: 'kicked_by_owner' });
      targetCtx.roomId = null;
      setTimeout(() => {
        if (targetCtx.ws.readyState === WebSocket.OPEN) {
          targetCtx.ws.close(1008, 'kicked');
        }
      }, 2000);
      handlePeerLeave(ctx.roomId, msg.peer_id, 'kicked');
      break;
    }
    case 'force_mute': {
      if (!ctx.roomId) { send(ws, { type: 'error', message: 'not_in_room' }); return; }
      const room = roomState.getRoom(ctx.roomId);
      if (!room || room.ownerPeerId !== ctx.peerId) { send(ws, { type: 'error', message: 'not_owner' }); return; }
      if (forceMutePeer(ctx.roomId, msg.peer_id, msg.muted)) {
        const producer = roomState.getPeer(ctx.roomId, msg.peer_id)?.producer;
        if (msg.muted) await producer?.pause();
        else await producer?.resume();
        broadcast(ctx.roomId, { type: 'peer_force_muted', peer_id: msg.peer_id, muted: msg.muted });
        broadcast(ctx.roomId, { type: 'peer_mute', peer_id: msg.peer_id, muted: msg.muted });
      }
      break;
    }
    case 'chat': {
      if (!ctx.roomId) {
        send(ws, { type: 'error', message: 'not_in_room' });
        return;
      }
      if (!chatLimiter.allow(ctx.peerId, Date.now())) {
        send(ws, { type: 'error', message: 'chat_rate_limited' });
        return;
      }
      broadcast(ctx.roomId, { type: 'chat', peer_id: ctx.peerId, text: msg.text, timestamp: Date.now() }, ctx.peerId);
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
      try {
        const dtlsParams = (msg.dtlsParameters || {}) as Parameters<import('mediasoup/types').WebRtcTransport['connect']>[0]['dtlsParameters'];
        const ok = await connectTransport(ctx.roomId, ctx.peerId, msg.direction, dtlsParams);
        if (!ok) {
          send(ws, { type: 'transport_failed', direction: msg.direction, message: 'connect_transport_failed' });
          return;
        }
        send(ws, { type: 'transport_connected', direction: msg.direction });
        if (msg.direction === 'recv') {
          await createConsumersForPeer(ctx.roomId, ctx.peerId);
        }
      } catch (err) {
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
        producerPeer.producer.on('@close', () => {
          if (!ctx.roomId) return;
          const stillHere = roomState.getPeer(ctx.roomId, ctx.peerId);
          if (!stillHere) return;
          broadcast(ctx.roomId, { type: 'producer_closed', producerId, peerId: ctx.peerId }, ctx.peerId);
          const otherPeers = roomState.getPeers(ctx.roomId).filter((p) => p.id !== ctx.peerId);
          for (const otherPeer of otherPeers) {
            if (otherPeer.consumers) {
              for (const [consumerId, consumer] of otherPeer.consumers) {
                if (consumer.appData && (consumer.appData as Record<string, unknown>).producerPeerId === ctx.peerId) {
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

/** A dropped connection can linger until its timeout; the same page coming back replaces it. */
function dropGhost(roomId: string, sessionId: string): void {
  const ghost = roomState.findPeerBySession(roomId, sessionId);
  if (!ghost) return;
  const ghostCtx = findClientByPeerId(ghost.id);
  if (ghostCtx) ghostCtx.roomId = null;
  handlePeerLeave(roomId, ghost.id);
  ghostCtx?.ws.close(1000, 'replaced');
}

function handlePeerLeave(roomId: string, peerId: string, reason?: 'kicked'): void {
  const peer = roomState.getPeer(roomId, peerId);
  if (peer) {
    if (peer.producer) {
      peer.producer.close();
    }
    peer.consumers.forEach((c) => c.close());
    peer.consumers.clear();
    if (peer.sendTransport) peer.sendTransport.close();
    if (peer.recvTransport) peer.recvTransport.close();
  }

  const peers = roomState.getPeers(roomId).filter((p) => p.id !== peerId);
  for (const otherPeer of peers) {
    if (otherPeer.consumers) {
      for (const [consumerId, consumer] of otherPeer.consumers) {
        if (consumer.appData && (consumer.appData as Record<string, unknown>).producerPeerId === peerId) {
          consumer.close();
          otherPeer.consumers.delete(consumerId);
        }
      }
    }
  }

  const room = roomState.getRoom(roomId);
  const wasOwner = room?.ownerPeerId === peerId;

  const isLastPeer = room ? room.peers.size === 1 && room.peers.has(peerId) : false;

  leaveRoom(roomId, peerId);
  broadcast(roomId, { type: 'peer_left', peer_id: peerId, ...(reason ? { reason } : {}) });

  if (wasOwner) {
    const nextOwner = roomState.getLongestTenurePeer(roomId);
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

  if (isLastPeer) {
    import('../sfu/router.js').then(({ closeRouter }) => closeRouter(roomId));
  }
}

async function createConsumersForPeer(roomId: string, peerId: string): Promise<void> {
  const peer = roomState.getPeer(roomId, peerId);
  if (!peer || !peer.rtpCapabilities || !peer.recvTransport) return;

  const existingPeers = roomState.getPeers(roomId).filter((p) => p.id !== peerId && p.producer);
  for (const existingPeer of existingPeers) {
    const hasConsumer = Array.from(peer.consumers.values()).some(
      (c) => c.producerId === existingPeer.producer!.id
    );
    if (hasConsumer) continue;

    const consumerInfo = await createConsumer(roomId, peerId, existingPeer.producer!);
    if (!consumerInfo) continue;
    const ctx = findClientByPeerId(peerId);
    if (!ctx) continue;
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
