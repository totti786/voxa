/**
 * Dev-only: the real interface on a pretend call, so every screen can be worked
 * on without a server or a microphone. Not part of the build.
 *
 *   ?screen=lobby|room   &people=0–9   &rooms=some|empty|loading|error
 *   &theme=light|dark    &name=…       &still=1 (nobody talks)
 */
import '@fontsource-variable/archivo/wdth.css';
import '@fontsource-variable/alexandria/wght.css';
import '../src/ui/styles.css';
import { VoiceApp } from '../src/app.js';
import type { AppState } from '../src/app.js';
import { renderApp } from '../src/ui/app.js';
import type { PeerInfo, RoomSummary } from '../src/types.js';

const params = new URLSearchParams(location.search);
const still = params.has('still');

const CAST: Array<[name: string, color: number, muted?: boolean]> = [
  ['Mira', 1],
  ['Jonas Weill', 4],
  ['Ada', 7, true],
  ['ليلى', 3],
  ['Alexandria Papadopoulos', 6],
  ['Sam', 2],
  ['Noor', 0],
  ['Bo', 5, true],
  ['Christopher', 1],
];

/** Something like speech: bursts of syllables with pauses, different per person. */
function pretendVoice(seed: number, t: number): number {
  const phrase = Math.sin(t * 0.55 + seed * 2.1) + Math.sin(t * 0.23 + seed);
  if (phrase < 0.55) return 0;
  return Math.max(0, 0.45 + 0.35 * Math.sin(t * 13 + seed) + 0.25 * Math.sin(t * 7.3 + seed * 3));
}

class PreviewApp extends VoiceApp {
  override startRoomPolling(): void {}
  override async fetchRooms(): Promise<void> {}
  override async startMicrophone(): Promise<void> {
    this.store.setState({ mic: 'live' });
  }
  override join(roomId: string): void {
    this.store.setState({ phase: 'joining', roomId, joinError: null });
    setTimeout(() => this.enterRoom(roomId), 500);
  }
  override leave(): void {
    this.store.setState({ phase: 'lobby', roomId: null, joinedAt: null, peers: [], messages: [], mic: 'off' });
  }
  override voiceLevel(id: string): number {
    const { peers, localMuted, pttActive, prefs } = this.store.getState();
    const silent = localMuted || (prefs.pushToTalk && !pttActive);
    if (still || (id === 'self' && silent) || peers.find((p) => p.id === id)?.muted) return 0;
    return pretendVoice(id === 'self' ? 9 : Number(id.slice(1)), performance.now() / 1000);
  }
  enterRoom(roomId: string): void {
    const count = Number(params.get('people') ?? 4);
    const peers: PeerInfo[] = CAST.slice(0, count).map(([display_name, color, muted], i) => ({
      id: `p${i}`,
      display_name,
      color,
      muted: !!muted,
      speaking: false,
      is_owner: i === 0,
    }));
    const now = Date.now();
    const said = (id: number, i: number, text: string, ago: number) =>
      ({ type: 'chat', id, peerId: `p${i}`, name: CAST[i][0], color: CAST[i][1], mine: false, text, timestamp: now - ago }) as const;
    this.store.setState({
      phase: 'room',
      roomId,
      joinedAt: now - 754_000,
      mic: 'live',
      peers,
      selfPeerId: 'me',
      localIsOwner: count === 0 || params.has('owner'),
      messages: count
        ? [
            { type: 'system', id: 1, text: 'Jonas Weill joined', timestamp: now - 200_000 },
            said(2, 0, 'can you hear me now?', 150_000),
            { type: 'chat', id: 3, peerId: 'self', name: 'Tarek', color: 5, mine: true, text: 'loud and clear', timestamp: now - 120_000 },
            said(4, 1, 'the notes are at https://example.com/notes, have a look', 60_000),
            said(5, 1, 'and my mic is acting up, back in a minute', 50_000),
            said(6, 3, 'أنا هون، بس عم اسمع', 20_000),
          ]
        : [],
    });
  }
}

const app = new PreviewApp('ws://preview.invalid/ws');
Object.assign(window, { app });

const rooms: Record<string, RoomSummary[]> = {
  some: [
    { id: 'General', peerCount: 4, hasPassword: false, maxUsers: 10, colors: [1, 4, 7, 3] },
    { id: 'late-night-debugging', peerCount: 2, hasPassword: true, maxUsers: 10, colors: [6, 0] },
    { id: 'Standup', peerCount: 0, hasPassword: true, maxUsers: 6, colors: [] },
    { id: 'غرفة العيلة', peerCount: 0, hasPassword: false, maxUsers: 10, colors: [], unclaimed: true },
  ],
};
const mode = params.get('rooms') ?? 'some';
const patch: Partial<AppState> = {
  rooms: rooms[mode] ?? [],
  roomsLoaded: mode !== 'loading',
  roomsError: mode === 'error',
  prefs: {
    ...app.store.getState().prefs,
    name: params.get('name') ?? 'Tarek',
    color: Number(params.get('color') ?? 5),
    theme: params.get('theme') === 'light' ? 'light' : 'dark',
  },
};
app.store.setState(patch);
if (params.get('screen') === 'room') app.enterRoom(params.get('room') ?? 'General');

const container = document.getElementById('app');
if (container) renderApp(container, app);

if (!still) {
  setInterval(() => {
    const { phase, peers, localMuted, pttActive, prefs } = app.store.getState();
    if (phase !== 'room') return;
    const t = performance.now() / 1000;
    const speaking = peers.map((p, i) => !p.muted && pretendVoice(i, t) > 0);
    const onAir = !localMuted && (!prefs.pushToTalk || pttActive);
    const selfSpeaking = onAir && pretendVoice(9, t) > 0;
    if (speaking.some((s, i) => s !== peers[i].speaking) || selfSpeaking !== app.store.getState().localSpeaking) {
      app.store.setState({ peers: peers.map((p, i) => ({ ...p, speaking: speaking[i] })), localSpeaking: selfSpeaking });
    }
  }, 250);
}
