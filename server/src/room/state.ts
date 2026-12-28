import fs from 'fs';
import path from 'path';
import type { PeerInfo } from '../types.js';
import { isHiddenId } from './access.js';
import type { WebRtcTransport, Producer, Consumer, RtpCapabilities } from 'mediasoup/types';

export interface Peer {
  id: string;
  displayName: string;
  muted: boolean;
  forceMuted?: boolean;
  wsId: string;
  banKey?: string;
  joinedAt: Date;
  sendTransport?: WebRtcTransport;
  recvTransport?: WebRtcTransport;
  producer?: Producer;
  consumers: Map<string, Consumer>;
  rtpCapabilities?: RtpCapabilities;
  sessionId?: string;
  color?: number;
  /** Set for pages that can come back to their place after a dropped connection. */
  resumable?: boolean;
  /** Running while the connection is gone and the place is being held. */
  holdTimer?: ReturnType<typeof setTimeout>;
  awayTimer?: ReturnType<typeof setTimeout>;
  away?: boolean;
  /** Who they are to the app a private room belongs to. */
  user?: string;
  /** False while they are here for chat only. */
  audio?: boolean;
  /** Audio is being set up right now. */
  audioStarting?: boolean;
}

export interface RecentChat {
  peerId: string;
  text: string;
  timestamp: number;
  user?: string;
  name?: string;
}

export interface Room {
  id: string;
  password?: string;
  maxUsers: number;
  peers: Map<string, Peer>;
  createdAt: Date;
  ownerPeerId: string | null;
  /** Client id of whoever made the room; they own it whenever they are in it. */
  creatorId?: string;
  bannedUntil: Map<string, number>;
  /** The last few messages, in memory only, for people whose connection dropped. */
  recentChat?: RecentChat[];
  /** Set for a room another app opened: never listed, never written to disk. */
  app?: AppRoom;
}

export interface AppRoom {
  secret: string;
  hostChat: boolean;
  /** By the app's own names for people, so neither ends with a reload. */
  muted: Set<string>;
  removed: Set<string>;
  /** Running while nobody is here. */
  emptyTimer?: ReturnType<typeof setTimeout>;
}

export interface RoomSummary {
  id: string;
  peerCount: number;
  hasPassword: boolean;
  maxUsers: number;
  /** Colours of the people inside, so the lobby can show the room without naming anyone. */
  colors: number[];
  /** True when no creator is on record, so anyone may clear it once it is empty. */
  unclaimed: boolean;
}

export type RemoveRoomResult = 'removed' | 'not_found' | 'room_in_use' | 'not_owner';

interface PersistedRoom {
  id: string;
  password?: string;
  maxUsers: number;
  createdAt: string;
  ownerPeerId: string | null;
  creatorId?: string;
  bannedUntil: Record<string, number>;
}

interface PersistedState {
  version: number;
  rooms: PersistedRoom[];
}

const STATE_VERSION = 1;
const RECENT_CHAT = 50;
const APP_ROOM_SIZE = 16;
/** A private room outlives its last person this long, for a host who closed the page by accident. */
const APP_ROOM_KEPT_MS = 10 * 60_000;
const STATE_FILE = process.env.STATE_FILE || path.join(process.cwd(), 'voxa-state.json');

class RoomState {
  private rooms = new Map<string, Room>();
  private dirty = false;
  private saveTimer: NodeJS.Timeout | null = null;

  private markDirty(): void {
    this.dirty = true;
    if (!this.saveTimer) {
      this.saveTimer = setTimeout(() => this.saveState(), 500);
    }
  }

  private saveState(): void {
    this.saveTimer = null;
    if (!this.dirty) return;

    const persisted: PersistedState = {
      version: STATE_VERSION,
      rooms: Array.from(this.rooms.values()).filter((room) => !room.app).map((room) => ({
        id: room.id,
        password: room.password,
        maxUsers: room.maxUsers,
        createdAt: room.createdAt.toISOString(),
        ownerPeerId: room.ownerPeerId,
        creatorId: room.creatorId,
        bannedUntil: Object.fromEntries(room.bannedUntil),
      })),
    };

    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(persisted, null, 2), 'utf-8');
      this.dirty = false;
    } catch (err) {
      console.error('[STATE] Failed to save state:', err);
    }
  }

  loadState(): void {
    try {
      if (!fs.existsSync(STATE_FILE)) return;

      const raw = fs.readFileSync(STATE_FILE, 'utf-8');
      const data: PersistedState = JSON.parse(raw);

      if (!data.version || !Array.isArray(data.rooms)) {
        console.warn('[STATE] Invalid state file format, starting fresh');
        return;
      }

      for (const pr of data.rooms) {
        const room: Room = {
          id: pr.id,
          password: pr.password,
          maxUsers: pr.maxUsers || 10,
          peers: new Map(),
          createdAt: new Date(pr.createdAt),
          ownerPeerId: pr.ownerPeerId ?? null,
          creatorId: typeof pr.creatorId === 'string' ? pr.creatorId : undefined,
          bannedUntil: new Map(Object.entries(pr.bannedUntil || {}).map(([k, v]) => [k, Number(v)])),
        };
        // Clean expired bans
        const now = Date.now();
        for (const [peerId, until] of room.bannedUntil) {
          if (now >= until) room.bannedUntil.delete(peerId);
        }
        this.rooms.set(room.id, room);
      }
      console.log(`[STATE] Loaded ${this.rooms.size} rooms from ${STATE_FILE}`);
    } catch (err) {
      console.error('[STATE] Failed to load state:', err);
    }
  }

  getRoom(id: string): Room | undefined {
    return this.rooms.get(id);
  }

  createRoom(id: string, password?: string, maxUsers = 10, creatorId?: string): Room {
    const room: Room = {
      id,
      password,
      maxUsers,
      peers: new Map(),
      createdAt: new Date(),
      ownerPeerId: null,
      creatorId,
      bannedUntil: new Map(),
    };
    this.rooms.set(id, room);
    this.markDirty();
    return room;
  }

  /** The room this secret stands for, opened now if it isn't yet. Only its host has the secret. */
  openAppRoom(id: string, secret: string, hostChat: boolean): Room {
    const existing = this.rooms.get(id);
    if (existing) return existing;
    const room: Room = {
      id,
      maxUsers: APP_ROOM_SIZE,
      peers: new Map(),
      createdAt: new Date(),
      ownerPeerId: null,
      bannedUntil: new Map(),
      app: { secret, hostChat, muted: new Set(), removed: new Set() },
    };
    this.rooms.set(id, room);
    this.watchEmpty(room);
    return room;
  }

  private watchEmpty(room: Room): void {
    if (!room.app) return;
    clearTimeout(room.app.emptyTimer);
    room.app.emptyTimer = undefined;
    if (room.peers.size > 0) return;
    room.app.emptyTimer = setTimeout(() => this.rooms.delete(room.id), APP_ROOM_KEPT_MS);
    room.app.emptyTimer.unref();
  }

  findPeerByUser(roomId: string, user: string): Peer | undefined {
    return this.getPeers(roomId).find((peer) => peer.user === user);
  }

  deleteRoom(id: string): boolean {
    const result = this.rooms.delete(id);
    if (result) this.markDirty();
    return result;
  }

  /** Remove an empty room on behalf of the person who made it. */
  removeRoom(id: string, clientId: string): RemoveRoomResult {
    const room = this.rooms.get(id);
    if (!room || room.app) return 'not_found';
    const allowed = room.creatorId ? room.creatorId === clientId : !room.password;
    if (!allowed) return 'not_owner';
    if (room.peers.size > 0) return 'room_in_use';
    this.deleteRoom(id);
    return 'removed';
  }

  findPeerBySession(roomId: string, sessionId: string): Peer | undefined {
    return this.getPeers(roomId).find((peer) => peer.sessionId === sessionId);
  }

  addPeer(roomId: string, peer: Peer): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    if (room.peers.size >= room.maxUsers) return false;
    if (!peer.consumers) {
      peer.consumers = new Map();
    }
    room.peers.set(peer.id, peer);
    this.watchEmpty(room);
    return true;
  }

  removePeer(roomId: string, peerId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    const removed = room.peers.delete(peerId);
    if (room.peers.size === 0 && !room.app) room.recentChat = undefined;
    this.watchEmpty(room);
    if (removed) this.markDirty();
    return removed;
  }

  getPeers(roomId: string): Peer[] {
    const room = this.rooms.get(roomId);
    return room ? Array.from(room.peers.values()) : [];
  }

  getPeer(roomId: string, peerId: string): Peer | undefined {
    const room = this.rooms.get(roomId);
    return room?.peers.get(peerId);
  }

  setPeerMute(roomId: string, peerId: string, muted: boolean): boolean {
    const peer = this.getPeer(roomId, peerId);
    if (!peer) return false;
    peer.muted = muted;
    return true;
  }

  toPeerInfo(peer: Peer, room?: Room): PeerInfo {
    return {
      id: peer.id,
      display_name: peer.displayName,
      muted: peer.muted,
      speaking: false,
      is_owner: room ? room.ownerPeerId === peer.id : false,
      force_muted: peer.forceMuted || false,
      color: peer.color,
      ...(peer.away ? { away: true } : {}),
      ...(peer.user !== undefined ? { user: peer.user } : {}),
      ...(peer.audio === false ? { audio: false } : {}),
    };
  }

  rememberChat(roomId: string, chat: RecentChat): void {
    const room = this.rooms.get(roomId);
    if (room) room.recentChat = [...(room.recentChat ?? []), chat].slice(-RECENT_CHAT);
  }

  getRoomCount(): number {
    return this.rooms.size;
  }

  getRooms(): RoomSummary[] {
    return Array.from(this.rooms.values()).filter((room) => !room.app && !isHiddenId(room.id)).map((room) => this.summary(room));
  }

  /** Hidden rooms, for someone who already has their ids. */
  findHiddenRooms(ids: string[]): RoomSummary[] {
    return ids.filter(isHiddenId).flatMap((id) => this.rooms.get(id) ?? []).map((room) => this.summary(room));
  }

  private summary(room: Room): RoomSummary {
    return {
      id: room.id,
      peerCount: room.peers.size,
      hasPassword: !!room.password,
      maxUsers: room.maxUsers,
      colors: Array.from(room.peers.values(), (peer) => peer.color ?? 0),
      unclaimed: !room.creatorId && !room.password,
    };
  }

  setOwner(roomId: string, peerId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    room.ownerPeerId = peerId;
    this.markDirty();
    return true;
  }

  getLongestTenurePeer(roomId: string): Peer | undefined {
    const room = this.rooms.get(roomId);
    if (!room) return undefined;
    let oldest: Peer | undefined;
    for (const peer of room.peers.values()) {
      if (!oldest || peer.joinedAt < oldest.joinedAt) {
        oldest = peer;
      }
    }
    return oldest;
  }

  banPeer(roomId: string, peerId: string, durationMs: number): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    room.bannedUntil.set(peerId, Date.now() + durationMs);
    this.markDirty();
  }

  isBanned(roomId: string, peerId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    const until = room.bannedUntil.get(peerId);
    if (!until) return false;
    if (Date.now() >= until) {
      room.bannedUntil.delete(peerId);
      this.markDirty();
      return false;
    }
    return true;
  }

  /** Lift every owner mute in a room. Returns the peers it applied to. */
  clearForceMutedFlags(roomId: string): string[] {
    const lifted: string[] = [];
    for (const peer of this.getPeers(roomId)) {
      if (peer.forceMuted) lifted.push(peer.id);
      peer.forceMuted = false;
    }
    return lifted;
  }

  /** Flush pending saves immediately (call before shutdown) */
  flushSync(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveState();
  }
}

export const roomState = new RoomState();
