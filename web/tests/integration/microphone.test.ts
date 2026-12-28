import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { VoiceApp } from '../../src/app.js';

/** Microphones the browser is still opening, as when the permission question is on screen. */
const opening: Array<{ open: () => FakeStream; refuse: (name: string) => void }> = [];

class FakeStream {
  track = { readyState: 'live', enabled: true, onended: null, stop: vi.fn() };
  getAudioTracks() {
    return [this.track];
  }
}

vi.mock('../../src/audio/capture.js', async (original) => ({
  ...(await original<typeof import('../../src/audio/capture.js')>()),
  captureAudio: () =>
    new Promise((resolve, reject) => {
      opening.push({
        open: () => {
          const stream = new FakeStream();
          resolve(stream);
          return stream;
        },
        refuse: (name) => reject(Object.assign(new Error(name), { name })),
      });
    }),
  stopCapture: (stream: FakeStream) => {
    stream.track.readyState = 'ended';
    stream.track.stop();
  },
}));

vi.mock('../../src/audio/processing.js', async (original) => ({
  ...(await original<typeof import('../../src/audio/processing.js')>()),
  createAudioGraph: (stream: FakeStream) => ({
    context: { state: 'running', resume: async () => {} },
    outputStream: stream,
    analyzer: { fftSize: 32, frequencyBinCount: 16, getFloatTimeDomainData: () => {}, getByteTimeDomainData: () => {} },
  }),
  closeAudioGraph: () => {},
  setInputGain: () => {},
  setNoiseGate: async () => {},
}));

let app: VoiceApp;
let sent: unknown[];
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  opening.length = 0;
  sent = [];
  vi.stubGlobal('WebSocket', class { readyState = 1; send() {} close() {} });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => [] })));
  localStorage.clear();
  app = new VoiceApp('ws://test/ws');
  const media = (app as unknown as { media: { setTrack: (track: unknown) => Promise<void> } }).media;
  vi.spyOn(media, 'setTrack').mockImplementation(async (track) => void sent.push(track));
  app.setPrefs({ name: 'Tarek' });
});

afterEach(() => {
  app.leave();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('opening the microphone', () => {
  it('sends the second microphone when joining again before the first one opened', async () => {
    app.join('room');
    app.leave();
    app.join('room');
    expect(opening).toHaveLength(2);

    const first = opening[0].open();
    await settle();
    expect(first.track.stop).toHaveBeenCalled();
    expect(app.store.getState().mic).toBe('starting');
    expect(sent).toEqual([]);

    const second = opening[1].open();
    await settle();
    expect(app.store.getState().mic).toBe('live');
    expect(sent).toEqual([second.track]);
  });

  it('is not put off by an abandoned attempt that fails late', async () => {
    app.join('room');
    app.leave();
    app.join('room');
    opening[0].refuse('NotFoundError');
    await settle();
    expect(app.store.getState()).toMatchObject({ mic: 'starting', localMuted: false });

    const second = opening[1].open();
    await settle();
    expect(app.store.getState()).toMatchObject({ mic: 'live', localMuted: false });
    expect(sent).toEqual([second.track]);
  });

  it('stays off when you leave before it opened', async () => {
    app.join('room');
    app.leave();
    const stream = opening[0].open();
    await settle();
    expect(stream.track.stop).toHaveBeenCalled();
    expect(app.store.getState().mic).toBe('off');
    expect(sent).toEqual([]);
  });

  it('says why when the microphone is refused', async () => {
    app.join('room');
    opening[0].refuse('NotAllowedError');
    await settle();
    expect(app.store.getState()).toMatchObject({ mic: 'denied', localMuted: true });
  });
});

describe('the quiet player that keeps a call going', () => {
  const CHROME_ON_ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36';
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
  const COMPUTER = 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0';
  const playing = new Set<HTMLMediaElement>();

  const joinOn = async (userAgent: string) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    app.join('room');
    await settle();
  };
  const answer = async (reply: 'open' | string) => {
    const question = opening[opening.length - 1];
    const stream = reply === 'open' ? question.open() : question.refuse(reply);
    await settle();
    return stream as FakeStream;
  };

  beforeEach(() => {
    playing.clear();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:quiet', revokeObjectURL: () => {} }));
    vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) { return !playing.has(this); });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) { if (this.hasAttribute('src')) playing.add(this); });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) { playing.delete(this); });
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });

  it('plays from the first tap on a phone, and ends with the call', async () => {
    for (const phone of [CHROME_ON_ANDROID, IPHONE]) {
      await joinOn(phone);
      expect(playing.size).toBe(1);
      await answer('open');
      app.setMute(true);
      expect(playing.size).toBe(1);
      app.leave();
      expect(playing.size).toBe(0);
    }
  });

  it('goes by the finger when a phone asks for the desktop page', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
    await joinOn(COMPUTER);
    expect(playing.size).toBe(1);
  });

  it('stays off on a computer, whose media controls would list it, and shows nothing there', async () => {
    const mediaSession = { metadata: null, playbackState: 'none', setActionHandler: vi.fn() };
    vi.stubGlobal('navigator', Object.assign(navigator, { mediaSession }));
    await joinOn(COMPUTER);
    await answer('open');
    app.wakeAudio();
    expect(playing.size).toBe(0);
    expect(mediaSession).toMatchObject({ metadata: null, playbackState: 'none' });
    delete (navigator as unknown as Record<string, unknown>).mediaSession;
  });
});
