import { SignalingClient } from './signaling/client.js';
import { enumerateAudioDevices } from './audio/capture.js';
import type { AudioDevice } from './audio/capture.js';
import { setupMediaSession, teardownMediaSession } from './audio/processing.js';
import { Microphone, microphoneProblem } from './audio/microphone.js';
import type { MicrophoneProblem } from './audio/microphone.js';
import { playCue } from './audio/cues.js';
import type { Cue } from './audio/cues.js';
import { MediaLink } from './call/media.js';
import type { LinkQuality } from './call/media.js';
import { Store } from './state/store.js';
import { loadPrefs, savePrefs } from './state/prefs.js';
import type { Prefs } from './state/prefs.js';
import { startKeepAlive, stopKeepAlive } from './native/keepalive.js';
import { SERVER_BASE } from './config.js';
import { PALETTE_SIZE } from './ui/palette.js';
import { createRoomError, joinErrorText, noticeForServerError, removeRoomError } from './messages.js';
import type { ChatEntry, MessageEntry, PeerInfo, RoomSummary, ServerMessage } from './types.js';

export type Phase = 'lobby' | 'joining' | 'room';
export type MicState = 'off' | 'starting' | 'live' | 'lost' | MicrophoneProblem;

export interface JoinError {
  roomId: string;
  code: string;
  text: string;
}

export interface Notice {
  id: number;
  text: string;
}

export interface AppState {
  phase: Phase;
  /** In a room, but the connection dropped and is being restored. */
  reconnecting: boolean;
  roomId: string | null;
  joinedAt: number | null;
  joinError: JoinError | null;
  prefs: Prefs;
  mic: MicState;
  peers: PeerInfo[];
  selfPeerId: string | null;
  localIsOwner: boolean;
  localMuted: boolean;
  localForceMuted: boolean;
  localSpeaking: boolean;
  /** Talking into a muted microphone, which is worth pointing out. */
  talkingWhileMuted: boolean;
  deafened: boolean;
  pttActive: boolean;
  soundBlocked: boolean;
  quality: LinkQuality | null;
  rooms: RoomSummary[];
  /** True once any room fetch has come back, so polling never re-shows the loading state. */
  roomsLoaded: boolean;
  roomsError: boolean;
  messages: MessageEntry[];
  notice: Notice | null;
  /** Set when a new version is downloaded; calling it reloads into that version. */
  applyUpdate: (() => void) | null;
}

/** Things that happen once, rather than state to keep. */
export type AppEvent =
  | { type: 'reaction'; peerId: string; emoji: string }
  | { type: 'said'; peerId: string; text: string };

const SELF = 'self';
const ROOM_POLL_MS = 5000;
const JOIN_TIMEOUT_MS = 10_000;
const SPEECH_POLL_MS = 50;
const QUALITY_POLL_MS = 4000;
const MUTED_TALK_MS = 700;
const NOTICE_MS = 5000;
const MAX_MESSAGES = 300;
const JOIN_REFUSALS = new Set(['wrong_password', 'room_full', 'banned', 'invalid_message', 'join_failed']);

export function createAppState(): Store<AppState> {
  const prefs = loadPrefs(PALETTE_SIZE);
  return new Store<AppState>({
    phase: 'lobby',
    reconnecting: false,
    roomId: null,
    joinedAt: null,
    joinError: null,
    prefs,
    mic: 'off',
    peers: [],
    selfPeerId: null,
    localIsOwner: false,
    localMuted: prefs.joinMuted,
    localForceMuted: false,
    localSpeaking: false,
    talkingWhileMuted: false,
    deafened: false,
    pttActive: false,
    soundBlocked: false,
    quality: null,
    rooms: [],
    roomsLoaded: false,
    roomsError: false,
    messages: [],
    notice: null,
    applyUpdate: null,
  });
}

export class VoiceApp {
  readonly store: Store<AppState>;
  readonly signaling: SignalingClient;
  readonly media: MediaLink;
  readonly microphone = new Microphone();

  private password: string | undefined;
  /** A join has been sent and not answered, so the next refusal belongs to it. */
  private awaitingJoin = false;
  private joinTimer: ReturnType<typeof setTimeout> | null = null;
  private roomsTimer: ReturnType<typeof setInterval> | null = null;
  private speechTimer: ReturnType<typeof setInterval> | null = null;
  private qualityTimer: ReturnType<typeof setInterval> | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private mutedTalkMs = 0;
  private nextId = 1;
  private wakeLock: WakeLockSentinel | null = null;
  private keepAwakeAudio: HTMLAudioElement | null = null;
  private listeners = new Set<(event: AppEvent) => void>();

  constructor(signalingUrl: string) {
    this.store = createAppState();
    this.signaling = new SignalingClient(signalingUrl);
    this.media = new MediaLink(this.signaling, {
      onFailed: () => {
        if (this.state.phase === 'room') this.signaling.reconnect();
      },
      onSoundBlocked: () => this.store.setState({ soundBlocked: true }),
    });
    this.microphone.onLost = () => void this.recoverMicrophone();

    this.signaling.onMessage((msg) => this.handleServerMessage(msg));
    this.signaling.onConnect(() => this.sendJoin());
    this.signaling.onDisconnect(() => this.handleDisconnect());
    this.signaling.onVersionMismatch(() => this.failJoin('version'));
  }

  private get state(): AppState {
    return this.store.getState();
  }

  /** Listen for reactions and spoken-up chat. Returns the way to stop. */
  onEvent(listener: (event: AppEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ── Rooms ────────────────────────────────────────────────────────────────

  async fetchRooms(): Promise<void> {
    try {
      const res = await fetch(`${SERVER_BASE}/api/rooms`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.store.setState({ rooms: (await res.json()) as RoomSummary[], roomsLoaded: true, roomsError: false });
    } catch {
      this.store.setState({ roomsLoaded: true, roomsError: true });
    }
  }

  /** Keep the room list fresh, but only while someone is looking at it. */
  startRoomPolling(): void {
    if (this.roomsTimer) return;
    void this.fetchRooms();
    this.roomsTimer = setInterval(() => {
      if (!document.hidden && this.state.phase === 'lobby') void this.fetchRooms();
    }, ROOM_POLL_MS);
  }

  /** Create a room. Resolves to null, or to what went wrong in words. */
  async createRoom(roomId: string, password: string, maxUsers: number): Promise<string | null> {
    const body = { roomId, password: password || undefined, maxUsers };
    const error = await this.request('POST', '/api/rooms', body, createRoomError);
    if (!error) this.setPrefs({ madeRooms: [...this.state.prefs.madeRooms.filter((id) => id !== roomId), roomId].slice(-50) });
    return error;
  }

  /** Whether this device made a room, and so may remove it. The server has the last word. */
  madeRoom(roomId: string): boolean {
    return this.state.prefs.madeRooms.includes(roomId);
  }

  async removeRoom(roomId: string): Promise<string | null> {
    const error = await this.request('DELETE', `/api/rooms/${encodeURIComponent(roomId)}`, {}, removeRoomError);
    if (!error) this.store.setState({ rooms: this.state.rooms.filter((room) => room.id !== roomId) });
    return error;
  }

  private async request(
    method: string,
    path: string,
    body: Record<string, unknown>,
    explain: (code: string) => string
  ): Promise<string | null> {
    try {
      const res = await fetch(`${SERVER_BASE}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, client_id: this.signaling.clientId }),
      });
      if (res.ok) return null;
      const answer = (await res.json().catch(() => ({}))) as { error?: string };
      return explain(answer.error ?? '');
    } catch {
      return explain('unreachable');
    }
  }

  // ── Joining and leaving ──────────────────────────────────────────────────

  join(roomId: string, password?: string): void {
    if (this.state.phase !== 'lobby' || !this.state.prefs.name.trim()) return;
    this.password = password;
    this.store.setState({ phase: 'joining', roomId, joinError: null, notice: null });
    this.joinTimer = setTimeout(() => this.failJoin('unreachable'), JOIN_TIMEOUT_MS);

    // Asked for here because browsers tie these to the tap that got us here.
    void this.startMicrophone();
    void this.requestWakeLock();
    this.startKeepAwakeAudio();
    void startKeepAlive();
    this.signaling.connect();
  }

  leave(): void {
    if (this.state.phase === 'lobby') return;
    this.signaling.leave();
    this.signaling.flushAndDisconnect();
    this.endCall();
  }

  private sendJoin(): void {
    const { roomId, prefs, localMuted } = this.state;
    if (!roomId) return;
    this.awaitingJoin = true;
    this.signaling.join(roomId, prefs.name.trim(), { password: this.password, color: prefs.color, muted: localMuted });
  }

  private failJoin(code: string): void {
    const roomId = this.state.roomId ?? '';
    this.signaling.disconnect();
    this.endCall();
    this.store.setState({ joinError: { roomId, code, text: joinErrorText(code, roomId) } });
  }

  private endCall(): void {
    this.clearJoinTimer();
    this.awaitingJoin = false;
    this.password = undefined;
    this.media.close();
    this.microphone.stop();
    this.stopTimers();
    this.releaseWakeLock();
    this.stopKeepAwakeAudio();
    void stopKeepAlive();
    teardownMediaSession();
    this.store.setState({
      phase: 'lobby',
      reconnecting: false,
      roomId: null,
      joinedAt: null,
      mic: 'off',
      peers: [],
      selfPeerId: null,
      localIsOwner: false,
      localMuted: this.state.prefs.joinMuted,
      localForceMuted: false,
      localSpeaking: false,
      talkingWhileMuted: false,
      deafened: false,
      pttActive: false,
      soundBlocked: false,
      quality: null,
      messages: [],
    });
    void this.fetchRooms();
  }

  private handleDisconnect(): void {
    this.awaitingJoin = false;
    this.media.close();
    if (this.state.phase === 'room') this.store.setState({ reconnecting: true, localSpeaking: false, quality: null });
  }

  private clearJoinTimer(): void {
    if (this.joinTimer) clearTimeout(this.joinTimer);
    this.joinTimer = null;
  }

  private stopTimers(): void {
    if (this.speechTimer) clearInterval(this.speechTimer);
    if (this.qualityTimer) clearInterval(this.qualityTimer);
    this.speechTimer = null;
    this.qualityTimer = null;
  }

  // ── Microphone ───────────────────────────────────────────────────────────

  /** Open the microphone: for a check in the lobby, or for the call itself. */
  async startMicrophone(): Promise<void> {
    if (this.microphone.active && this.state.mic === 'live') {
      await this.media.setTrack(this.microphone.track);
      return;
    }
    this.store.setState({ mic: 'starting' });
    try {
      // Left, stopped the check or started again in the meantime: not ours to finish.
      if (!(await this.microphone.start(this.state.prefs))) return;
      this.store.setState({ mic: 'live' });
      await this.media.setTrack(this.microphone.track);
      this.syncSending();
    } catch (err) {
      console.warn('[AUDIO] Microphone unavailable:', err);
      this.store.setState({ mic: microphoneProblem(err) });
      // Without a microphone you can still listen, and others should see you're silent.
      if (!this.state.localMuted) this.setMuteState(true);
    }
  }

  stopMicrophoneCheck(): void {
    if (this.state.phase !== 'lobby') return;
    this.microphone.stop();
    this.store.setState({ mic: 'off' });
  }

  private async recoverMicrophone(): Promise<void> {
    this.store.setState({ mic: 'lost', localSpeaking: false });
    if (this.state.phase === 'lobby') return;
    // On a phone the system takes the microphone while Voxa is in the background;
    // reopening it only works once the app is back in front.
    if (document.hidden) return;
    await this.startMicrophone();
    if (this.state.mic === 'live') this.notify('Your microphone was disconnected, so Voxa switched to another one.');
  }

  async handleForegroundResume(): Promise<void> {
    if (this.state.phase === 'lobby') return;
    void this.requestWakeLock();
    await this.microphone.resume().catch(() => {});
    if (!this.microphone.active && this.state.mic !== 'starting') await this.startMicrophone();
  }

  async listDevices(askForNames = false): Promise<AudioDevice[]> {
    try {
      return await enumerateAudioDevices(askForNames);
    } catch {
      return [];
    }
  }

  /** Change remembered settings and apply them straight away, mid-call included. */
  setPrefs(patch: Partial<Prefs>): void {
    const before = this.state.prefs;
    const prefs = { ...before, ...patch };
    this.store.setState({ prefs });
    savePrefs(prefs);

    const changed = (...keys: Array<keyof Prefs>) => keys.some((key) => before[key] !== prefs[key]);
    if (changed('deviceId', 'echoCancellation', 'noiseSuppression', 'autoGainControl')) {
      if (this.microphone.active) void this.restartMicrophone();
    } else if (changed('gain', 'thresholdDb', 'gate')) {
      this.microphone.tune(prefs);
    }
    if (changed('speakerId')) this.media.setSpeaker(prefs.speakerId);
    if (changed('outputVolume')) this.media.setOutputVolume(prefs.outputVolume);
    if (changed('pushToTalk')) {
      this.store.setState({ pttActive: false });
      this.syncSending();
    }
    if (changed('joinMuted') && this.state.phase === 'lobby') this.store.setState({ localMuted: prefs.joinMuted });
  }

  private async restartMicrophone(): Promise<void> {
    this.microphone.stop();
    this.store.setState({ mic: 'off' });
    await this.startMicrophone();
  }

  // ── Talking ──────────────────────────────────────────────────────────────

  setMute(muted: boolean): void {
    if (!muted && this.state.localForceMuted) {
      this.notify('The room owner muted you. They can lift it.');
      return;
    }
    if (!muted && this.state.phase === 'room' && !this.microphone.active) {
      void this.startMicrophone().then(() => {
        if (this.state.mic === 'live') this.setMuteState(false);
      });
      return;
    }
    this.setMuteState(muted);
    this.cue(muted ? 'mute' : 'unmute');
  }

  private setMuteState(muted: boolean): void {
    this.store.setState({ localMuted: muted, talkingWhileMuted: false });
    this.signaling.setMute(muted);
    this.syncSending();
  }

  /** Hold or release push to talk. */
  setPttActive(active: boolean): void {
    if (active === this.state.pttActive || (active && !this.state.prefs.pushToTalk)) return;
    this.store.setState({ pttActive: active });
    this.syncSending();
  }

  private get canSend(): boolean {
    const { localMuted, prefs, pttActive } = this.state;
    return !localMuted && (!prefs.pushToTalk || pttActive);
  }

  private syncSending(): void {
    this.media.setSending(this.canSend);
    if (!this.canSend) this.setSpeaking(false);
  }

  private setSpeaking(speaking: boolean): void {
    if (speaking === this.state.localSpeaking) return;
    this.store.setState({ localSpeaking: speaking });
    this.signaling.setSpeaking(speaking);
  }

  private pollSpeech(): void {
    const talking = this.microphone.detectSpeech();
    if (this.canSend) this.setSpeaking(talking);

    this.mutedTalkMs = talking && this.state.localMuted ? this.mutedTalkMs + SPEECH_POLL_MS : 0;
    const talkingWhileMuted = this.mutedTalkMs >= MUTED_TALK_MS;
    if (talkingWhileMuted !== this.state.talkingWhileMuted) this.store.setState({ talkingWhileMuted });
  }

  setDeafen(deafened: boolean): void {
    this.store.setState({ deafened });
    this.media.setDeafened(deafened);
  }

  unblockSound(): void {
    this.store.setState({ soundBlocked: false });
    this.media.playAll();
  }

  /** How open a voice is right now, 0–1. Read on every frame by whoever draws it. */
  voiceLevel(peerId: string): number {
    if (peerId === SELF) return this.state.phase === 'lobby' || this.canSend ? this.microphone.level() : 0;
    const peer = this.state.peers.find((p) => p.id === peerId);
    if (!peer || peer.muted) return 0;
    // Browsers that can't report levels still show who is talking.
    return this.media.level(peerId) ?? (peer.speaking ? 0.6 : 0);
  }

  // ── Other people ─────────────────────────────────────────────────────────

  personVolume(name: string): number {
    const volume = this.state.prefs.personVolumes[name];
    return typeof volume === 'number' ? volume : 1;
  }

  setPersonVolume(peerId: string, volume: number): void {
    const peer = this.state.peers.find((p) => p.id === peerId);
    if (!peer) return;
    this.media.setPeerVolume(peerId, volume);
    this.setPrefs({ personVolumes: { ...this.state.prefs.personVolumes, [peer.display_name]: volume } });
  }

  removePerson(peerId: string): void {
    this.signaling.kickPeer(peerId);
  }

  forceMute(peerId: string, muted: boolean): void {
    this.signaling.forceMute(peerId, muted);
  }

  react(emoji: string): void {
    this.signaling.sendReaction(emoji);
    this.emit({ type: 'reaction', peerId: SELF, emoji });
  }

  sendChat(text: string): void {
    const trimmed = text.trim();
    if (!trimmed || this.state.phase !== 'room') return;
    const { prefs } = this.state;
    this.signaling.sendChat(trimmed);
    this.addMessage({
      type: 'chat',
      id: this.nextId++,
      peerId: SELF,
      name: prefs.name.trim(),
      color: prefs.color,
      mine: true,
      text: trimmed,
      timestamp: Date.now(),
      failed: this.state.reconnecting,
    });
    this.emit({ type: 'said', peerId: SELF, text: trimmed });
  }

  // ── Messages from the server ─────────────────────────────────────────────

  private async handleServerMessage(msg: ServerMessage): Promise<void> {
    if (await this.media.handle(msg)) return;
    const { peers, selfPeerId } = this.state;
    const updatePeer = (id: string, patch: Partial<PeerInfo>) =>
      this.store.setState({ peers: this.state.peers.map((p) => (p.id === id ? { ...p, ...patch } : p)) });

    switch (msg.type) {
      case 'joined':
        this.handleJoined(msg.peers, msg.self_peer_id, msg.is_owner);
        break;
      case 'peer_joined':
        this.adoptVolume(msg.peer);
        this.store.setState({ peers: [...peers.filter((p) => p.id !== msg.peer.id), msg.peer] });
        this.addSystemMessage(`${msg.peer.display_name} joined`);
        this.cue('join');
        break;
      case 'peer_left': {
        const peer = peers.find((p) => p.id === msg.peer_id);
        this.media.dropPeer(msg.peer_id);
        if (!peer) break;
        this.store.setState({ peers: peers.filter((p) => p.id !== msg.peer_id) });
        this.addSystemMessage(`${peer.display_name} ${msg.reason === 'kicked' ? 'was removed' : 'left'}`);
        this.cue('leave');
        break;
      }
      case 'peer_mute':
        updatePeer(msg.peer_id, msg.muted ? { muted: true, speaking: false } : { muted: false });
        break;
      case 'peer_speaking':
        updatePeer(msg.peer_id, { speaking: msg.speaking });
        break;
      case 'ownership_changed': {
        const mine = msg.peer_id === selfPeerId;
        const owner = peers.find((p) => p.id === msg.peer_id);
        this.store.setState({
          localIsOwner: mine,
          peers: peers.map((p) => ({ ...p, is_owner: p.id === msg.peer_id })),
        });
        if (mine || owner) this.addSystemMessage(mine ? 'You run this room now' : `${owner?.display_name} runs this room now`);
        break;
      }
      case 'peer_force_muted':
        if (msg.peer_id === selfPeerId) this.handleForceMuted(msg.muted);
        else updatePeer(msg.peer_id, { force_muted: msg.muted });
        break;
      case 'chat': {
        const author = peers.find((p) => p.id === msg.peer_id);
        if (!author) break;
        this.addMessage({
          type: 'chat',
          id: this.nextId++,
          peerId: author.id,
          name: author.display_name,
          color: author.color ?? 0,
          mine: false,
          text: msg.text,
          timestamp: msg.timestamp,
        });
        this.emit({ type: 'said', peerId: author.id, text: msg.text });
        this.cue('message');
        break;
      }
      case 'reaction':
        this.emit({ type: 'reaction', peerId: msg.peer_id, emoji: msg.emoji });
        break;
      case 'kicked':
        this.failJoin('kicked');
        break;
      case 'error':
        this.handleServerError(msg.message);
        break;
    }
  }

  private handleJoined(peers: PeerInfo[], selfPeerId: string, isOwner: boolean): void {
    const { roomId, phase } = this.state;
    if (!roomId || phase === 'lobby') return;
    this.clearJoinTimer();
    this.awaitingJoin = false;
    peers.forEach((peer) => this.adoptVolume(peer));
    this.media.setOutputVolume(this.state.prefs.outputVolume);
    this.media.setSpeaker(this.state.prefs.speakerId);
    this.media.setDeafened(this.state.deafened);
    this.store.setState({
      phase: 'room',
      reconnecting: false,
      joinedAt: this.state.joinedAt ?? Date.now(),
      peers,
      selfPeerId,
      localIsOwner: isOwner,
    });
    // A server from before mute was part of joining needs telling separately.
    if (this.state.localMuted) this.signaling.setMute(true);
    this.syncSending();

    if (phase === 'room') return;
    setupMediaSession(roomId, {
      toggleMute: () => this.setMute(!this.state.localMuted),
      leave: () => this.leave(),
    });
    this.speechTimer = setInterval(() => this.pollSpeech(), SPEECH_POLL_MS);
    this.qualityTimer = setInterval(() => void this.pollQuality(), QUALITY_POLL_MS);
    this.cue('join');
  }

  private adoptVolume(peer: PeerInfo): void {
    this.media.setPeerVolume(peer.id, this.personVolume(peer.display_name));
  }

  private handleForceMuted(muted: boolean): void {
    this.store.setState({ localForceMuted: muted });
    // Being allowed to speak again must never switch the microphone on by itself.
    this.setMuteState(true);
    this.notify(muted ? 'The room owner muted you.' : 'You can unmute yourself again.');
  }

  private handleServerError(code: string): void {
    if (this.awaitingJoin && JOIN_REFUSALS.has(code)) {
      this.failJoin(code);
      return;
    }
    if (code === 'chat_rate_limited') this.markLastMessageFailed();
    const text = noticeForServerError(code);
    if (text) this.notify(text);
    else console.warn('[SERVER]', code);
  }

  private async pollQuality(): Promise<void> {
    if (document.hidden || this.state.reconnecting) return;
    const quality = await this.media.quality().catch(() => null);
    const before = this.state.quality;
    if (quality?.rttMs !== before?.rttMs || quality?.loss !== before?.loss) this.store.setState({ quality });
  }

  // ── Chat log, notices and cues ───────────────────────────────────────────

  private addMessage(entry: MessageEntry): void {
    this.store.setState({ messages: [...this.state.messages, entry].slice(-MAX_MESSAGES) });
  }

  private addSystemMessage(text: string): void {
    this.addMessage({ type: 'system', id: this.nextId++, text, timestamp: Date.now() });
  }

  private markLastMessageFailed(): void {
    const { messages } = this.state;
    const last = [...messages].reverse().find((m): m is ChatEntry => m.type === 'chat' && m.mine);
    if (last) this.store.setState({ messages: messages.map((m) => (m === last ? { ...last, failed: true } : m)) });
  }

  notify(text: string): void {
    const notice = { id: this.nextId++, text };
    this.store.setState({ notice });
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      if (this.state.notice?.id === notice.id) this.store.setState({ notice: null });
    }, NOTICE_MS);
  }

  private cue(cue: Cue): void {
    if (this.state.prefs.cues && this.state.phase === 'room' && !this.state.deafened) playCue(cue);
  }

  private emit(event: AppEvent): void {
    this.listeners.forEach((listener) => listener(event));
  }

  // ── Keeping a phone awake ────────────────────────────────────────────────

  private async requestWakeLock(): Promise<void> {
    if (!('wakeLock' in navigator) || (this.wakeLock && !this.wakeLock.released)) return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (this.state.phase === 'lobby') void lock.release();
      else this.wakeLock = lock;
    } catch {
      // Refused on low battery. The call works without it.
    }
  }

  private releaseWakeLock(): void {
    void this.wakeLock?.release();
    this.wakeLock = null;
  }

  /** Looping near-silence, so mobile browsers treat the page as playing audio. */
  private startKeepAwakeAudio(): void {
    if (this.keepAwakeAudio) return;
    const el = document.createElement('audio');
    el.src = '/silence.wav';
    el.loop = true;
    el.volume = 0.01;
    el.setAttribute('playsinline', 'true');
    el.play()?.catch(() => {});
    this.keepAwakeAudio = el;
  }

  private stopKeepAwakeAudio(): void {
    this.keepAwakeAudio?.pause();
    this.keepAwakeAudio?.removeAttribute('src');
    this.keepAwakeAudio = null;
  }
}
