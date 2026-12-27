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
