import type { MicrophoneSettings } from '../audio/microphone.js';

export type Theme = 'system' | 'light' | 'dark';

/** Everything this device remembers between visits. */
export interface Prefs extends MicrophoneSettings {
  name: string;
  color: number;
  speakerId: string | null;
  outputVolume: number;
  pushToTalk: boolean;
  /** Stop the phone from switching its screen off during a call. */
  keepScreenOn: boolean;
  joinMuted: boolean;
  cues: boolean;
  theme: Theme;
  /** How loud each person is for me, by their name, so it survives them rejoining. */
  personVolumes: Record<string, number>;
  /** Rooms made on this device, so it can offer to remove them. */
  madeRooms: string[];
  /** Hidden rooms this device has been in, latest first: nothing else would lead back to them. */
  hiddenRooms: string[];
}

const KEY = 'voxa-prefs';
const LEGACY_NAME_KEY = 'voxa-username';
const LEGACY_DEVICE_KEY = 'voxa-preferred-device';

/** iPhones may take the microphone from a web page once the screen locks, so there it stays on. */
function isApplePhone(): boolean {
  const { userAgent = '', maxTouchPoints = 0 } = globalThis.navigator ?? {};
  return /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

export const DEFAULT_PREFS: Prefs = {
  name: '',
  color: 0,
  deviceId: null,
  gain: 1,
  thresholdDb: -45,
  gate: false,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  speakerId: null,
  outputVolume: 1,
  pushToTalk: false,
  keepScreenOn: isApplePhone(),
  joinMuted: false,
  cues: true,
  theme: 'system',
  personVolumes: {},
  madeRooms: [],
  hiddenRooms: [],
};

function read(key: string): string | null {
  try {
    return localStorage.getItem(key) ?? null;
  } catch {
    return null; // Private browsing can refuse storage.
  }
}

export function loadPrefs(paletteSize: number): Prefs {
  const firstVisit: Prefs = {
    ...DEFAULT_PREFS,
    name: read(LEGACY_NAME_KEY) ?? '',
    deviceId: read(LEGACY_DEVICE_KEY),
    color: Math.floor(Math.random() * paletteSize),
  };
  try {
    const saved = JSON.parse(read(KEY) ?? 'null') as Partial<Prefs> | null;
    if (!saved || typeof saved !== 'object') return firstVisit;
    const prefs = { ...firstVisit, ...saved };
    if (!Number.isInteger(prefs.color) || prefs.color < 0 || prefs.color >= paletteSize) prefs.color = 0;
    return prefs;
  } catch {
    return firstVisit;
  }
}

export function savePrefs(prefs: Prefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // Not remembering is better than not working.
  }
}
