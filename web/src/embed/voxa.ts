/**
 * Voxa's voices for other apps. Built into one script, /embed/v1/voxa.js, that
 * adds `Voxa` to the page and nothing else: no styles, no key handlers, and no
 * sound or microphone until startVoice(). The app draws everything itself.
 *
 * Anything here is used by pages we don't control. Add to it freely, but a
 * change that breaks one of them belongs in a v2. Described in docs/embedding.md.
 */
import { VoiceApp } from '../app.js';
import type { AppState, MicState } from '../app.js';
import { watchPage } from '../native/page.js';
import { newSecret, roomFor, ticketFor } from './access.js';
import { defineBadge } from './badge.js';

export type ConnectionError =
  /** Voxa can't be reached. */
  | 'unreachable'
  /** The host hasn't opened the room, or closed it. */
  | 'gone'
  | 'full'
  /** The host removed this person. */
  | 'removed'
  /** The same person connected from another page, which has taken over. */
  | 'replaced'
  /** A wrong secret or ticket, or a site Voxa hasn't been told about. */
  | 'refused'
  /** This script is too old for the server. */
  | 'outdated';

/** Something didn't work, but the connection goes on. */
export type Problem = 'voice_full' | 'chat_too_fast' | 'host_only';

export interface Person {
  user: string;
  name: string;
  me: boolean;
  /** Among the voices, as opposed to only connected. */
  inVoice: boolean;
  /** Nothing comes from them, whatever the reason. */
  muted: boolean;
  /** The host muted them, and only the host can undo it. */
  mutedByHost: boolean;
  speaking: boolean;
  /** Their connection dropped and their place is being kept for a minute. */
  away: boolean;
}

export interface State {
  status: 'connecting' | 'connected' | 'reconnecting' | 'closed';
  /** Why it is closed. Null while it isn't, and after leave(). */
  error: ConnectionError | null;
  host: boolean;
  inVoice: boolean;
  /** With 'denied', 'missing' or 'failed' you can still listen. */
  mic: MicState;
  muted: boolean;
  mutedByHost: boolean;
  deafened: boolean;
  /** The browser holds sound back until the next tap anywhere on the page. */
  soundBlocked: boolean;
  /** Everyone connected, me included. */
  people: Person[];
}

export interface Message {
  user: string;
  name: string;
  text: string;
  /** Milliseconds since 1970. */
  at: number;
  /** Said before this page connected. */
  past: boolean;
}

export interface Events {
  change: State;
  message: Message;
  problem: Problem;
}

interface Who {
  /** Who this is to your app, for example a player number. */
  user: string | number;
  name: string;
  /** What the lock screen calls this during a call. The page's title otherwise. */
  title?: string;
}

export interface HostOptions extends Who {
  secret: string;
  /** Only the host may post chat, on behalf of the others. */
  hostChat?: boolean;
}

export interface GuestOptions extends Who {
  room: string;
  ticket: string;
}

const HERE = (() => {
  const script = typeof document === 'undefined' ? null : (document.currentScript as HTMLScriptElement | null);
  return new URL(script?.src || location.href).origin;
})();
const SELF = 'self';
const MAX_NAME = 32;
const MAX_TEXT = 500;

const ERRORS: Record<string, ConnectionError> = {
  unreachable: 'unreachable',
  no_room: 'gone',
  room_full: 'full',
  banned: 'removed',
  kicked: 'removed',
  replaced: 'replaced',
  version: 'outdated',
};
const PROBLEMS: Record<string, Problem> = {
  audio_unavailable: 'voice_full',
  chat_rate_limited: 'chat_too_fast',
  host_only: 'host_only',
};

export class Connection {
  private readonly app: VoiceApp;
  private readonly me: Person;
  private readonly stopWatching: () => void;
  private readonly listeners: { [K in keyof Events]: Set<(event: Events[K]) => void> } = { change: new Set(), message: new Set(), problem: new Set() };
  private left = false;
  private started = false;
  /** Asked for, perhaps before the room was even known. */
  private voiceWanted = false;
  private now: State;
  private shown = '';
  private queued = false;

  /** Use Voxa.connect(). */
  constructor(room: string | Promise<string>, options: HostOptions | GuestOptions) {
    const user = String(options.user);
    const name = options.name.trim().slice(0, MAX_NAME) || user;
    this.me = { user, name, me: true, inVoice: false, muted: false, mutedByHost: false, speaking: false, away: false };
    this.app = new VoiceApp(`${HERE.replace(/^http/, 'ws')}/ws`, {
      name,
      access: 'secret' in options ? { user, secret: options.secret, host_chat: options.hostChat } : { user, ticket: options.ticket },
      look: { title: options.title ?? document.title, base: HERE },
    });
    this.now = this.read(this.app.store.getState());
    this.app.store.subscribe(() => this.announce());
    this.app.onEvent((event) => {
      if (event.type === 'said') this.emit('message', { user: event.user ?? '', name: event.name ?? '', text: event.text, at: event.at ?? Date.now(), past: !!event.past });
      if (event.type === 'problem' && PROBLEMS[event.code]) this.emit('problem', PROBLEMS[event.code]);
    });
    this.stopWatching = watchPage(this.app);
    if (typeof room === 'string') this.join(room);
    else {
      room.then(
        (id) => this.join(id),
        (err) => {
          // Browsers only do these sums, and only allow a microphone, on https or localhost.
          console.error('[VOXA] This page is not secure:', err);
          this.started = true;
          this.announce();
        }
      );
    }
  }

  private join(room: string): void {
    if (this.left) return;
    this.started = true;
    this.app.join(room, undefined, undefined, this.voiceWanted);
  }

  get state(): State {
    return this.now;
  }

  on<K extends keyof Events>(event: K, listener: (event: Events[K]) => void): () => void {
    this.listeners[event].add(listener);
    return () => this.listeners[event].delete(listener);
  }

  /** Join the voices. Call it from a tap: this is what asks for the microphone. */
  startVoice(): void {
    this.voiceWanted = true;
    this.app.startVoice();
  }

  /** Leave the voices and let go of the microphone. The connection stays. */
  stopVoice(): void {
    this.voiceWanted = false;
    this.app.stopVoice();
  }

  /** My own microphone. Muting first means joining the voices muted. */
  setMuted(muted: boolean): void {
    this.app.setMute(muted);
  }

  /** Stop hearing the others. They still hear you. */
  setDeafened(deafened: boolean): void {
    this.app.setDeafen(deafened);
  }

  /** How loud someone is for me: 0 is silent, 1 as they are, 2 twice as loud. Kept until I leave. */
  setVolume(user: string | number, volume: number): void {
    this.app.setUserVolume(String(user), volume);
  }

  /** How loud someone's voice is right now, 0 to 1. Cheap enough to read on every frame. */
  level(user: string | number): number {
    if (String(user) === this.me.user) return this.app.voiceLevel(SELF);
    const peer = this.app.store.getState().peers.find((p) => p.user === String(user));
    return peer ? this.app.voiceLevel(peer.id) : 0;
  }

  /** Send a chat message. With hostChat only the host can, and says whose it is with `as`. */
  say(text: string, options: { as?: string | number } = {}): void {
    this.app.sendChat(text.trim().slice(0, MAX_TEXT), options.as === undefined ? undefined : String(options.as));
  }

  /** Host only: mute someone for everybody, also if they reload or aren't here yet. */
  muteFor(user: string | number, muted: boolean): void {
    this.app.muteUser(String(user), muted);
  }

  /** Host only: put someone out of the room. Their ticket stops working. */
  remove(user: string | number): void {
    this.app.removeUser(String(user));
  }

  /** Hang up and let go of everything. This connection is finished; connect() makes a new one. */
  leave(): void {
    if (this.left) return;
    this.left = true;
    this.app.leave();
    this.stopWatching();
    this.announce();
  }

  /** Tell the app about a change once per turn, and only when there is one to see. */
  private announce(): void {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      const state = this.read(this.app.store.getState());
      const looks = JSON.stringify(state);
      if (looks === this.shown) return;
      this.shown = looks;
      this.now = state;
      this.emit('change', state);
      if (state.status === 'closed') this.stopWatching();
    });
  }

  private emit<K extends keyof Events>(event: K, detail: Events[K]): void {
    for (const listener of [...this.listeners[event]]) {
      try {
        listener(detail);
      } catch (err) {
        // The app's mistake must not cost anyone the call.
        console.error('[VOXA] A listener failed:', err);
      }
    }
  }

  private read(app: AppState): State {
    const closed = this.left || (this.started && app.phase === 'lobby');
    const inRoom = !closed && app.phase === 'room';
    const mine: Person = {
      ...this.me,
      inVoice: app.inVoice,
      muted: app.localMuted || app.mic === 'held' || app.mic === 'lost',
      mutedByHost: app.localForceMuted,
      speaking: app.localSpeaking,
    };
    return {
      status: closed ? 'closed' : !inRoom ? 'connecting' : app.reconnecting ? 'reconnecting' : 'connected',
      error: closed && !this.left ? (ERRORS[app.joinError?.code ?? ''] ?? 'refused') : null,
      host: inRoom && app.localIsOwner,
      inVoice: app.inVoice,
      mic: app.mic,
      muted: mine.muted,
      mutedByHost: mine.mutedByHost,
      deafened: app.deafened,
      soundBlocked: app.soundBlocked,
      people: !inRoom ? [] : [mine, ...app.peers.map((peer) => ({
        user: peer.user ?? '',
        name: peer.display_name,
        me: false,
        inVoice: peer.audio !== false,
        muted: peer.muted,
        mutedByHost: !!peer.force_muted,
        speaking: peer.speaking && peer.audio !== false,
        away: !!peer.away,
      }))],
    };
  }
}

/** Connect to a room, as its host with the secret or as a guest with a ticket. Asks for nothing and plays nothing. */
export function connect(options: HostOptions | GuestOptions): Connection {
  return new Connection('secret' in options ? roomFor(options.secret) : options.room, options);
}

export { newSecret, roomFor };

export function ticket(secret: string, user: string | number): Promise<string> {
  return ticketFor(secret, String(user));
}

defineBadge(HERE);
