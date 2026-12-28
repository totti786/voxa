import { SignalingClient, randomId } from './signaling/client.js';
import { enumerateAudioDevices } from './audio/capture.js';
import type { AudioDevice } from './audio/capture.js';
import { Microphone, microphoneAllowed, microphoneProblem } from './audio/microphone.js';
import type { MicrophoneProblem } from './audio/microphone.js';
import { playCue } from './audio/cues.js';
import type { Cue } from './audio/cues.js';
import { MediaLink } from './call/media.js';
import type { LinkQuality } from './call/media.js';
import { Store } from './state/store.js';
import { DEFAULT_PREFS, loadPrefs, savePrefs } from './state/prefs.js';
import type { Prefs } from './state/prefs.js';
import { startKeepAlive, stopKeepAlive } from './native/keepalive.js';
import { CallPresence, clearLockScreen, haptic, onPhone, setAudioSession, showOnLockScreen, updateLockScreen } from './native/callAudio.js';
import type { LockScreenLook } from './native/callAudio.js';
import { forgetCall, markInCall, saveCall } from './state/session.js';
import type { SavedCall } from './state/session.js';
import { SERVER_BASE, invitedRoom } from './config.js';
import { isHiddenRoom, roomName } from './hidden.js';
import { PALETTE_SIZE } from './ui/palette.js';
import { createRoomError, joinErrorText, noticeForServerError, removeRoomError } from './messages.js';
import type { Access, ChatEntry, ChatMessage, JoinedMessage, MessageEntry, PeerInfo, ResumedMessage, RoomSummary, ServerMessage } from './types.js';

export type Phase = 'lobby' | 'joining' | 'room';
/** `held`: the phone is keeping the microphone to itself for now, for a phone call say. */
export type MicState = 'off' | 'starting' | 'live' | 'held' | 'lost' | MicrophoneProblem;

/** What is different when the call belongs to another app's page, see src/embed. */
export interface Embedding {
  name: string;
  access: Access;
  look: LockScreenLook;
}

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
  /** Among the voices, as opposed to only being in the room. Always so in Voxa itself. */
  inVoice: boolean;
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
  /** Talking with hold to talk, by holding or locked on. */
  pttActive: boolean;
  pttLocked: boolean;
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
  | { type: 'said'; peerId: string; text: string; user?: string; name?: string; at?: number; past?: boolean }
  /** Something asked for didn't happen, by the server's own code for it. */
  | { type: 'problem'; code: string };

const SELF = 'self';
const ROOM_POLL_MS = 5000;
const JOIN_TIMEOUT_MS = 10_000;
const SPEECH_POLL_MS = 50;
const QUALITY_POLL_MS = 4000;
const MUTED_TALK_MS = 700;
/** Below this a drop goes unmentioned: most are over sooner, and voices keep coming through. */
const MENTION_DROP_MS = 1500;
/** People let go of the button while still on their last word. */
const PTT_TAIL_MS = 280;
/** The browser's own level that counts as talking while our meter is asleep. */
const TALKING_LEVEL = 0.02;
const MIC_BACK_MS = 700;
const NOTICE_MS = 5000;
export const LONG_NOTICE_MS = 9000;
const MAX_MESSAGES = 300;
const MAX_HIDDEN_ROOMS = 12;
/** How long to keep asking for a private room whose host isn't there yet, or not yet back. */
const ROOM_WAIT_MS = 60_000;
const ROOM_RETRY_MS = 2000;
const JOIN_REFUSALS = new Set(['wrong_password', 'room_full', 'banned', 'invalid_message', 'join_failed', 'app_refused', 'bad_ticket']);

export function createAppState(prefs = loadPrefs(PALETTE_SIZE)): Store<AppState> {
  return new Store<AppState>({
    phase: 'lobby',
    reconnecting: false,
    roomId: null,
    inVoice: false,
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
    pttLocked: false,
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

/** Nobody is talking or listening here. */
const SILENT = {
  mic: 'off',
  localSpeaking: false,
  talkingWhileMuted: false,
  pttActive: false,
  pttLocked: false,
  soundBlocked: false,
  quality: null,
} as const satisfies Partial<AppState>;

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
  private lostTimer: ReturnType<typeof setTimeout> | null = null;
  private pttTail: ReturnType<typeof setTimeout> | null = null;
  private muteChoice = 0;
  private mutedTalkMs = 0;
  private lastSpeechPoll = 0;
  /** The server is holding our place, so a dropped connection doesn't end the call. */
  private seated = false;
  private linked = false;
  private lastChatAt: number | undefined;
  /** Chat written while the connection was gone. */
  private outbox: Array<{ text: string; as?: string }> = [];
  /** Whether the server has us among the voices, and whether it is still working on that. */
  private serverAudio = false;
  private audioPending = false;
  /** Our side of the audio is gone, so what the server has or is making is of no use. */
  private audioStale = false;
  private readonly userVolumes = new Map<string, number>();
  private mutedForWantOfMicrophone = false;
  private roomTimer: ReturnType<typeof setTimeout> | null = null;
  private roomMissingSince: number | null = null;
  private unmarkCall: (() => void) | null = null;
  private nextId = 1;
  private wakeLock: WakeLockSentinel | null = null;
  private readonly presence = new CallPresence();
  private listeners = new Set<(event: AppEvent) => void>();

  constructor(
    signalingUrl: string,
    private readonly embedding?: Embedding
  ) {
    // Another app's page keeps its own settings and gets nothing stored for it.
    this.store = createAppState(embedding && { ...DEFAULT_PREFS, name: embedding.name, cues: false, keepScreenOn: false });
    this.signaling = new SignalingClient(signalingUrl, embedding && randomId());
    this.media = new MediaLink(this.signaling, {
      onFailed: () => this.rebuildCall(),
      onSoundBlocked: () => this.store.setState({ soundBlocked: true }),
    });
    this.microphone.onLost = () => void this.recoverMicrophone();
    this.microphone.onTrackChange = () => {
      if (this.state.phase !== 'lobby' && this.microphone.active) void this.media.setTrack(this.microphone.track);
    };
    this.microphone.onInterrupted = (interrupted) => this.handleInterruption(interrupted);

    this.signaling.onMessage((msg) => this.handleServerMessage(msg));
    this.signaling.onConnect(() => this.enter());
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
      const listed = (await res.json()) as RoomSummary[];
      this.store.setState({ rooms: [...listed, ...(await this.fetchHiddenRooms())], roomsLoaded: true, roomsError: false });
    } catch {
      this.store.setState({ roomsLoaded: true, roomsError: true });
    }
  }

  /** The hidden rooms this device knows, whether or not the server still has them: joining opens them again. */
  private async fetchHiddenRooms(): Promise<RoomSummary[]> {
    const invited = invitedRoom();
    const ids = [...new Set([...(invited && isHiddenRoom(invited) ? [invited] : []), ...this.state.prefs.hiddenRooms])];
    if (ids.length === 0) return [];
    const res = await fetch(`${SERVER_BASE}/api/rooms/find`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    const found = res.ok ? ((await res.json()) as RoomSummary[]) : [];
    return ids
      .filter((id) => id === invited || this.state.prefs.hiddenRooms.includes(id))
      .map((id) => found.find((room) => room.id === id) ?? { id, peerCount: 0, hasPassword: false, maxUsers: 10, colors: [] });
  }

  /** Take a hidden room off this device's list. Its link keeps working. */
  forgetRoom(roomId: string): void {
    this.setPrefs({ hiddenRooms: this.state.prefs.hiddenRooms.filter((id) => id !== roomId) });
    this.store.setState({ rooms: this.state.rooms.filter((room) => room.id !== roomId) });
  }

  private rememberHiddenRoom(roomId: string): void {
    if (this.embedding || !isHiddenRoom(roomId)) return;
    this.setPrefs({ hiddenRooms: [roomId, ...this.state.prefs.hiddenRooms.filter((id) => id !== roomId)].slice(0, MAX_HIDDEN_ROOMS) });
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
    // A hidden room that is already gone only has to leave this device's list.
    const explain = (code: string) => (code === 'not_found' && isHiddenRoom(roomId) ? '' : removeRoomError(code));
    const error = await this.request('DELETE', `/api/rooms/${encodeURIComponent(roomId)}`, {}, explain);
    if (error) return error;
    this.forgetRoom(roomId);
    return null;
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

  join(roomId: string, password?: string, muted = this.state.localMuted, inVoice = true): void {
    if (this.state.phase !== 'lobby' || !this.state.prefs.name.trim()) return;
    this.password = password;
    this.store.setState({ phase: 'joining', roomId, inVoice, joinError: null, notice: null, localMuted: muted });
    this.joinTimer = setTimeout(() => this.failJoin('unreachable'), JOIN_TIMEOUT_MS);
    if (inVoice) this.openAudio();
    this.signaling.connect();
  }

  /** Join the voices of the room we are in. Call this from a tap: browsers tie the microphone and sound to one. */
  startVoice(): void {
    const { phase, inVoice } = this.state;
    if (inVoice || phase === 'lobby') return;
    this.store.setState({ inVoice: true });
    this.openAudio();
    this.syncVoice();
    if (phase !== 'room') return;
    this.shareMute();
    this.beginVoice();
  }

  /** Leave the voices and stay in the room. */
  stopVoice(): void {
    if (!this.state.inVoice) return;
    this.audioStale = this.serverAudio || this.audioPending;
    this.closeAudio();
    this.signaling.setSpeaking(false);
    this.store.setState({ inVoice: false, ...SILENT });
    // It was the microphone that kept them quiet, not them, and it may work next time.
    if (this.mutedForWantOfMicrophone) this.setMuteState(this.state.localForceMuted);
    this.syncVoice();
  }

  private openAudio(): void {
    setAudioSession('play-and-record');
    void this.startMicrophone();
    void this.requestWakeLock();
    this.presence.start();
  }

  private closeAudio(): void {
    this.media.close();
    this.microphone.stop();
    this.stopVoiceTimers();
    this.releaseWakeLock();
    this.presence.stop();
    setAudioSession('auto');
    void stopKeepAlive();
    clearLockScreen();
  }

  /** Tell the server whether to have us among the voices, one step at a time. */
  private syncVoice(): void {
    if (!this.linked || this.audioPending) return;
    const { inVoice } = this.state;
    if (this.serverAudio === inVoice && !(inVoice && this.audioStale)) return;
    this.audioPending = true;
    if (this.serverAudio) this.signaling.stopAudio();
    else this.signaling.startAudio();
  }

  private handleAudioState(serverAudio: boolean): void {
    this.serverAudio = serverAudio;
    this.audioPending = false;
    if (!serverAudio) this.audioStale = false;
    this.syncVoice();
  }

  /** Go back to the call this tab was in when the phone threw the page away. */
  rejoin(call: SavedCall): void {
    if (!this.isInLobby()) return;
    this.signaling.sessionId = call.sessionId ?? this.signaling.sessionId;
    this.join(call.roomId, call.password, call.muted);
    if (!this.isInLobby()) this.notify(`Taking you back to ${roomName(call.roomId)}.`);
  }

  leave(): void {
    if (this.state.phase === 'lobby') return;
    this.signaling.leave();
    this.signaling.flushAndDisconnect();
    this.endCall();
  }

  /** Connected: take our place back if it is being held, or join from the start. */
  private enter(): void {
    const { roomId } = this.state;
    if (roomId && this.seated) this.signaling.resume(roomId, this.lastChatAt);
    else this.sendJoin();
  }

  private sendJoin(): void {
    const { roomId, prefs } = this.state;
    if (!roomId) return;
    this.seated = false;
    this.media.close();
    this.awaitingJoin = true;
    // In another app's room voice always comes second, so that being short of it doesn't cost the place.
    this.serverAudio = !this.embedding;
    this.audioPending = true;
    this.audioStale = false;
    this.signaling.join(roomId, prefs.name.trim(), {
      password: this.password,
      color: prefs.color,
      muted: this.silent,
      ...(this.embedding ? { audio: false, access: this.embedding.access } : {}),
    });
  }

  /** The host opens a private room, so without them there is nothing to join yet. */
  private waitForRoom(): void {
    this.clearJoinTimer();
    this.roomMissingSince ??= Date.now();
    if (Date.now() - this.roomMissingSince > ROOM_WAIT_MS) this.failJoin('no_room');
    else this.roomTimer = setTimeout(() => this.sendJoin(), ROOM_RETRY_MS);
  }

  private stopWaitingForRoom(): void {
    if (this.roomTimer) clearTimeout(this.roomTimer);
    this.roomTimer = null;
  }

  private failJoin(code: string): void {
    const roomId = this.state.roomId ?? '';
    this.signaling.sayGoodbye();
    this.signaling.disconnect();
    this.endCall();
    this.store.setState({ joinError: { roomId, code, text: joinErrorText(code, roomName(roomId)) } });
  }

  private endCall(): void {
    this.clearJoinTimer();
    this.awaitingJoin = false;
    this.password = undefined;
    this.seated = false;
    this.linked = false;
    this.lastChatAt = undefined;
    this.outbox = [];
    forgetCall();
    this.unmarkCall?.();
    this.unmarkCall = null;
    this.serverAudio = false;
    this.audioPending = false;
    this.audioStale = false;
    this.stopWaitingForRoom();
    this.roomMissingSince = null;
    if (this.lostTimer) clearTimeout(this.lostTimer);
    this.lostTimer = null;
    this.closeAudio();
    this.store.setState({
      ...SILENT,
      phase: 'lobby',
      reconnecting: false,
      roomId: null,
      inVoice: false,
      joinedAt: null,
      peers: [],
      selfPeerId: null,
      localIsOwner: false,
      localMuted: this.state.prefs.joinMuted,
      localForceMuted: false,
      deafened: false,
      messages: [],
    });
    if (!this.embedding) void this.fetchRooms();
  }

  private handleDisconnect(): void {
    this.awaitingJoin = false;
    this.linked = false;
    this.audioPending = false;
    this.stopWaitingForRoom();
    if (this.state.phase !== 'room') {
      this.media.close();
      return;
    }
    // Voices travel on their own path and usually carry on while we find our way back.
    this.seated = this.seated && (!this.state.inVoice || this.media.settled);
    if (this.seated) this.media.unlink();
    else this.media.close();
    this.lostTimer ??= setTimeout(() => this.store.setState({ reconnecting: true, quality: null }), MENTION_DROP_MS);
  }

  private handleResumed(msg: ResumedMessage): void {
    this.settleConnection();
    const known = new Set(this.state.peers.map((p) => p.id));
    msg.peers.filter((peer) => !known.has(peer.id)).forEach((peer) => this.adoptVolume(peer));
    this.store.setState({ peers: msg.peers, selfPeerId: msg.self_peer_id, localIsOwner: msg.is_owner });
    this.handleAudioState(msg.audio !== false);
    if (this.state.inVoice && this.serverAudio && !this.audioStale) this.media.relink(msg.consumers);
    // Nothing to pick up again, so the next time in the voices starts afresh.
    else this.media.close();
    if (msg.force_muted !== this.state.localForceMuted) this.handleForceMuted(msg.force_muted);
    else if (this.silent !== msg.muted) this.shareMute();
    this.signaling.setSpeaking(this.state.localSpeaking);
  }

  /** We can talk to the server again. */
  private settleConnection(): void {
    if (this.lostTimer) clearTimeout(this.lostTimer);
    this.lostTimer = null;
    this.linked = true;
    this.seated = true;
    if (this.state.reconnecting) this.store.setState({ reconnecting: false });
    for (const { text, as } of this.outbox.splice(0)) this.signaling.sendChat(text, as);
  }

  /** The audio path could not be repaired, so set the whole call up again. */
  private rebuildCall(): void {
    if (this.state.phase !== 'room') return;
    this.seated = false;
    this.signaling.reconnect();
  }

  /** Wi-Fi to mobile data, or the signal came back: don't wait for things to time out. */
  handleNetworkChange(): void {
    if (this.state.phase === 'lobby') return;
    this.signaling.redial();
    if (this.state.phase === 'room') this.media.networkChanged();
  }

  /** The page is being closed or reloaded for good. */
  handlePageClosing(): void {
    if (this.state.phase === 'room') this.rememberCall();
    this.unmarkCall?.();
    this.signaling.sayGoodbye();
  }

  private rememberCall(): void {
    const { roomId, localMuted } = this.state;
    if (roomId && !this.embedding) saveCall({ roomId, sessionId: this.signaling.sessionId, password: this.password, muted: localMuted });
  }

  private clearJoinTimer(): void {
    if (this.joinTimer) clearTimeout(this.joinTimer);
    this.joinTimer = null;
  }

  private stopVoiceTimers(): void {
    if (this.speechTimer) clearInterval(this.speechTimer);
    if (this.qualityTimer) clearInterval(this.qualityTimer);
    this.speechTimer = null;
    this.qualityTimer = null;
    if (this.pttTail) clearTimeout(this.pttTail);
    this.pttTail = null;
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
      // Android only lets a call run in the background once the microphone is allowed.
      this.syncKeepAlive();
      await this.media.setTrack(this.microphone.track);
      this.syncSending();
    } catch (err) {
      console.warn('[AUDIO] Microphone unavailable:', err);
      this.store.setState({ mic: microphoneProblem(err) });
      // Without a microphone you can still listen, and others should see you're silent.
      if (this.state.localMuted) return;
      this.setMuteState(true);
      this.mutedForWantOfMicrophone = true;
    }
  }

  private syncKeepAlive(): void {
    const { phase, roomId, prefs, mic } = this.state;
    if (phase !== 'lobby' && roomId && mic === 'live') void startKeepAlive({ room: roomName(roomId), keepScreenOn: prefs.keepScreenOn });
  }

  stopMicrophoneCheck(): void {
    if (this.state.phase !== 'lobby') return;
    this.microphone.stop();
    this.store.setState({ mic: 'off' });
  }

  private async recoverMicrophone(): Promise<void> {
    this.store.setState({ mic: 'lost', localSpeaking: false });
    if (!this.state.inVoice) return;
    this.shareMute();
    // On a phone the system takes the microphone while Voxa is in the background;
    // reopening it only works once the app is back in front.
    if (document.hidden) return;
    await this.startMicrophone();
    this.shareMute();
    if (this.state.mic === 'live') this.notify('Your microphone was disconnected, so Voxa switched to another one.');
  }

  /** Others should see that nothing comes from us while the phone has the microphone. */
  private handleInterruption(interrupted: boolean): void {
    if (!this.state.inVoice) return;
    this.store.setState({ mic: interrupted ? 'held' : 'live', localSpeaking: false });
    this.shareMute();
  }

  /** The page is in front again: check everything a phone may have paused meanwhile. */
  async handleForegroundResume(): Promise<void> {
    if (this.state.phase === 'lobby') return;
    this.signaling.probe();
    if (!this.state.inVoice) return;
    if (this.microphone.cutOff && !this.state.localMuted) {
      this.notify('Your phone turned your microphone off while you were in another app, so nobody heard you.', LONG_NOTICE_MS);
    }
    void this.requestWakeLock();
    this.wakeAudio();
    // Coming back to the page is no reason to ask someone again who said no.
    if (this.state.mic === 'denied' && !(await microphoneAllowed())) return;
    const settled = () => this.state.mic === 'starting' || (this.microphone.active && !this.microphone.heldBack);
    if (settled()) return;
    // Phones hand the microphone back a moment after the page appears.
    await new Promise((resolve) => setTimeout(resolve, MIC_BACK_MS));
    if (document.hidden || !this.state.inVoice || settled()) return;
    await this.restartMicrophone();
    this.shareMute();
  }

  private isInLobby(): boolean {
    return this.state.phase === 'lobby';
  }

  /** Nothing can come from you, whatever the reason, so others see you as muted. */
  private get silent(): boolean {
    return this.state.localMuted || this.state.mic === 'held' || this.state.mic === 'lost';
  }

  private shareMute(): void {
    this.signaling.setMute(this.silent);
  }

  /** Start whatever sound the browser or the phone has put on hold. */
  wakeAudio(): void {
    if (this.state.soundBlocked) this.store.setState({ soundBlocked: false });
    this.presence.wake();
    this.media.playAll();
    void this.microphone.resume().catch(() => {});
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
    if (!this.embedding) savePrefs(prefs);

    const changed = (...keys: Array<keyof Prefs>) => keys.some((key) => before[key] !== prefs[key]);
    if (changed('deviceId', 'echoCancellation', 'noiseSuppression', 'autoGainControl')) {
      if (this.microphone.active) void this.restartMicrophone();
    } else if (changed('gain', 'thresholdDb', 'gate')) {
      this.microphone.tune(prefs);
    }
    if (changed('speakerId')) this.media.setSpeaker(prefs.speakerId);
    if (changed('outputVolume')) this.media.setOutputVolume(prefs.outputVolume);
    if (changed('pushToTalk')) {
      this.store.setState({ pttActive: false, pttLocked: false });
      this.syncSending();
    }
    if (changed('keepScreenOn')) {
      if (!prefs.keepScreenOn) this.releaseWakeLock();
      else if (this.state.phase !== 'lobby') void this.requestWakeLock();
      this.syncKeepAlive();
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
    const choice = ++this.muteChoice;
    if (!muted && this.state.phase === 'room' && this.state.inVoice && !this.microphone.active) {
      void this.startMicrophone().then(() => {
        // Muted again while the microphone was still starting.
        if (choice === this.muteChoice && this.state.mic === 'live') this.setMuteState(false);
      });
      return;
    }
    this.setMuteState(muted);
    this.cue(muted ? 'mute' : 'unmute');
  }

  private setMuteState(muted: boolean): void {
    this.mutedForWantOfMicrophone = false;
    this.store.setState({ localMuted: muted, talkingWhileMuted: false, ...(muted ? { pttActive: false, pttLocked: false } : {}) });
    this.shareMute();
    this.syncSending();
  }

  /** Hold to talk, from muted too. False if the room owner won't let you. */
  startTalking(): boolean {
    if (this.state.localMuted) this.setMute(false);
    if (this.state.localForceMuted) return false;
    this.setPttActive(true);
    return this.state.pttActive;
  }

  /** Hold or release hold to talk. Letting go doesn't clip the last word. */
  setPttActive(active: boolean): void {
    if (active && !this.state.prefs.pushToTalk) return;
    if (this.pttTail) clearTimeout(this.pttTail);
    this.pttTail = null;
    if (active === this.state.pttActive) return;
    this.store.setState({ pttActive: active, pttLocked: false });
    if (active) this.syncSending();
    else {
      this.pttTail = setTimeout(() => {
        this.pttTail = null;
        this.syncSending();
      }, PTT_TAIL_MS);
    }
    haptic(active ? 14 : 8);
  }

  /** Keep talking after letting go, until the next tap. */
  lockPtt(): void {
    if (!this.state.pttActive || this.state.pttLocked) return;
    this.store.setState({ pttLocked: true });
    haptic([10, 40, 18]);
  }

  private get canSend(): boolean {
    const { localMuted, prefs, pttActive } = this.state;
    return !localMuted && (!prefs.pushToTalk || pttActive || this.pttTail !== null);
  }

  /** What the lock screen button does: mute, or with hold to talk, talk until pressed again. */
  private setTalking(talking: boolean): void {
    if (!this.state.prefs.pushToTalk) {
      if (talking === this.state.localMuted) this.setMute(!talking);
      return;
    }
    if (!talking) this.setPttActive(false);
    else if (this.startTalking()) this.lockPtt();
  }

  private syncSending(): void {
    this.media.setSending(this.canSend);
    if (!this.canSend) this.setSpeaking(false);
    this.refreshLockScreen();
  }

  private refreshLockScreen(): void {
    const { phase, roomId, inVoice, peers } = this.state;
    if (phase === 'room' && roomId && inVoice) updateLockScreen(roomName(roomId), this.canSend, peers.length + 1, this.embedding?.look);
  }

  private setSpeaking(speaking: boolean): void {
    if (speaking === this.state.localSpeaking) return;
    this.store.setState({ localSpeaking: speaking });
    this.signaling.setSpeaking(speaking);
  }

  private pollSpeech(): void {
    const now = performance.now();
    const elapsed = Math.min(now - this.lastSpeechPoll, 2000);
    if (!this.microphone.processing) {
      if (elapsed < SPEECH_POLL_MS * 8) return;
      this.lastSpeechPoll = now;
      void this.media.sentLevel().then((level) => this.setSpeaking(this.canSend && level > TALKING_LEVEL)).catch(() => {});
      return;
    }
    this.lastSpeechPoll = now;
    if (onPhone() && (document.hidden || this.microphone.cutOff)) this.microphone.watchForCutOff(elapsed);
    const talking = this.microphone.detectSpeech(Math.max(1, Math.round(elapsed / SPEECH_POLL_MS)));
    if (this.canSend) this.setSpeaking(talking);

    this.mutedTalkMs = talking && this.state.localMuted ? this.mutedTalkMs + elapsed : 0;
    const talkingWhileMuted = this.mutedTalkMs >= MUTED_TALK_MS;
    if (talkingWhileMuted !== this.state.talkingWhileMuted) this.store.setState({ talkingWhileMuted });
  }

  setDeafen(deafened: boolean): void {
    this.store.setState({ deafened });
    this.media.setDeafened(deafened);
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

  /** The same by the app's own name for someone, who may not be here yet. */
  setUserVolume(user: string, volume: number): void {
    this.userVolumes.set(user, volume);
    const peer = this.state.peers.find((p) => p.user === user);
    if (peer) this.media.setPeerVolume(peer.id, volume);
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

  /** The host of a private room, about one of the app's people. */
  muteUser(user: string, muted: boolean): void {
    this.signaling.muteUser(user, muted);
  }

  removeUser(user: string): void {
    this.signaling.removeUser(user);
  }

  sendChat(text: string, as?: string): void {
    const trimmed = text.trim();
    if (!trimmed || this.state.phase !== 'room') return;
    const { prefs } = this.state;
    if (this.linked) this.signaling.sendChat(trimmed, as);
    else this.outbox.push({ text: trimmed, as });
    if (this.embedding) {
      const user = as ?? this.embedding.access.user;
      const name = this.state.peers.find((p) => p.user === user)?.display_name ?? prefs.name;
      this.emit({ type: 'said', peerId: SELF, text: trimmed, user, name, at: Date.now() });
      return;
    }
    this.addMessage({
      type: 'chat',
      id: this.nextId++,
      peerId: SELF,
      name: prefs.name.trim(),
      color: prefs.color,
      mine: true,
      text: trimmed,
      timestamp: Date.now(),
    });
    this.emit({ type: 'said', peerId: SELF, text: trimmed });
  }

  // ── Messages from the server ─────────────────────────────────────────────

  private async handleServerMessage(msg: ServerMessage): Promise<void> {
    if (this.state.inVoice && !this.audioStale && (await this.media.handle(msg))) return;
    const { peers, selfPeerId } = this.state;
    const updatePeer = (id: string, patch: Partial<PeerInfo>) =>
      this.store.setState({ peers: this.state.peers.map((p) => (p.id === id ? { ...p, ...patch } : p)) });

    switch (msg.type) {
      case 'joined':
        this.handleJoined(msg);
        break;
      case 'resumed':
        this.handleResumed(msg);
        break;
      case 'audio_started':
      case 'audio_stopped':
        this.handleAudioState(msg.type === 'audio_started');
        break;
      case 'peer_audio':
        updatePeer(msg.peer_id, msg.audio ? { audio: true } : { audio: false, speaking: false });
        break;
      case 'peer_away':
        updatePeer(msg.peer_id, msg.away ? { away: true, speaking: false } : { away: false });
        break;
      case 'peer_joined':
        this.adoptVolume(msg.peer);
        this.store.setState({ peers: [...peers.filter((p) => p.id !== msg.peer.id), msg.peer] });
        this.addSystemMessage(`${msg.peer.display_name} joined`);
        this.cue('join');
        this.refreshLockScreen();
        break;
      case 'peer_left': {
        const peer = peers.find((p) => p.id === msg.peer_id);
        this.media.dropPeer(msg.peer_id);
        if (!peer) break;
        this.store.setState({ peers: peers.filter((p) => p.id !== msg.peer_id) });
        this.addSystemMessage(`${peer.display_name} ${msg.reason === 'kicked' ? 'was removed' : 'left'}`);
        this.cue('leave');
        this.refreshLockScreen();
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
        this.lastChatAt = msg.timestamp;
        if (this.embedding) {
          this.passOnChat(msg, false);
          break;
        }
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
        this.failJoin(msg.reason === 'replaced' ? 'replaced' : 'kicked');
        break;
      case 'error':
        this.handleServerError(msg.message);
        break;
    }
  }

  private handleJoined(msg: JoinedMessage): void {
    const { peers, self_peer_id: selfPeerId, is_owner: isOwner } = msg;
    const { roomId, phase, selfPeerId: formerId } = this.state;
    if (!roomId || phase === 'lobby') return;
    this.clearJoinTimer();
    this.awaitingJoin = false;
    this.roomMissingSince = null;
    for (const said of msg.chat ?? []) {
      // After a reconnect, only what this page hasn't shown yet.
      if (this.lastChatAt === undefined || (said.timestamp > this.lastChatAt && said.peer_id !== formerId)) this.passOnChat(said, true);
    }
    this.lastChatAt ??= Date.now();
    this.settleConnection();
    this.handleAudioState(this.serverAudio);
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
      ...(msg.force_muted ? { localForceMuted: true, localMuted: true } : {}),
    });
    // A server from before mute was part of joining needs telling separately.
    if (this.silent) this.shareMute();
    this.syncSending();

    this.rememberCall();
    if (phase === 'room') return;
    this.rememberHiddenRoom(roomId);
    if (!this.embedding) this.unmarkCall = markInCall();
    if (this.state.inVoice) this.beginVoice();
    this.cue('join');
  }

  private beginVoice(): void {
    showOnLockScreen({
      setTalking: (talking) => this.setTalking(talking),
      leave: () => (this.embedding ? this.stopVoice() : this.leave()),
    });
    this.refreshLockScreen();
    this.lastSpeechPoll = performance.now();
    this.speechTimer = setInterval(() => this.pollSpeech(), SPEECH_POLL_MS);
    this.qualityTimer = setInterval(() => void this.pollQuality(), QUALITY_POLL_MS);
  }

  private passOnChat(msg: Omit<ChatMessage, 'type'>, past: boolean): void {
    this.emit({ type: 'said', peerId: msg.peer_id, text: msg.text, user: msg.user, name: msg.name, at: msg.timestamp, past });
  }

  private adoptVolume(peer: PeerInfo): void {
    const volume = peer.user === undefined ? this.personVolume(peer.display_name) : (this.userVolumes.get(peer.user) ?? 1);
    this.media.setPeerVolume(peer.id, volume);
  }

  private handleForceMuted(muted: boolean): void {
    this.store.setState({ localForceMuted: muted });
    // Being allowed to speak again must never switch the microphone on by itself.
    this.setMuteState(true);
    this.notify(muted ? 'The room owner muted you.' : 'You can unmute yourself again.');
  }

  private handleServerError(code: string): void {
    // Our place is gone, held too long or lost in a restart: join from the start.
    if (code === 'resume_failed' || (code === 'invalid_message' && this.seated && !this.linked)) {
      this.sendJoin();
      return;
    }
    if (this.awaitingJoin && code === 'no_room') {
      this.waitForRoom();
      return;
    }
    if (code === 'audio_unavailable') {
      this.serverAudio = false;
      this.audioPending = false;
      this.stopVoice();
    }
    this.emit({ type: 'problem', code });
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
    this.rememberCall();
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

  notify(text: string, ms = NOTICE_MS): void {
    const notice = { id: this.nextId++, text };
    this.store.setState({ notice });
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      if (this.state.notice?.id === notice.id) this.store.setState({ notice: null });
    }, ms);
  }

  private cue(cue: Cue): void {
    if (this.state.prefs.cues && this.state.phase === 'room' && !this.state.deafened) playCue(cue);
  }

  private emit(event: AppEvent): void {
    this.listeners.forEach((listener) => listener(event));
  }

  // ── Keeping a phone awake ────────────────────────────────────────────────

  private async requestWakeLock(): Promise<void> {
    if (!this.state.prefs.keepScreenOn || !('wakeLock' in navigator) || (this.wakeLock && !this.wakeLock.released)) return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!this.state.inVoice) void lock.release();
      else this.wakeLock = lock;
    } catch {
      // Refused on low battery. The call works without it.
    }
  }

  private releaseWakeLock(): void {
    void this.wakeLock?.release();
    this.wakeLock = null;
  }
}
