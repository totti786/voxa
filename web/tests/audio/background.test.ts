import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Microphone } from '../../src/audio/microphone.js';
import type { MicrophoneSettings } from '../../src/audio/microphone.js';

class FakeTrack {
  readyState = 'live';
  muted = false;
  enabled = true;
  onended: (() => void) | null = null;
  onmute: (() => void) | null = null;
  onunmute: (() => void) | null = null;
  copies: FakeTrack[] = [];
  stop() {
    this.readyState = 'ended';
  }
  clone() {
    const copy = new FakeTrack();
    this.copies.push(copy);
    return copy;
  }
}

const world = vi.hoisted(() => ({ raw: null as unknown, processed: null as unknown, context: null as unknown, loudness: 0.01 }));
const streamOf = (track: FakeTrack) => ({ getAudioTracks: () => [track] });

vi.mock('../../src/audio/capture.js', async (original) => ({
  ...(await original<typeof import('../../src/audio/capture.js')>()),
  captureAudio: async () => world.raw,
  stopCapture: () => {},
}));
vi.mock('../../src/audio/processing.js', () => ({
  createAudioGraph: () => ({
    context: world.context,
    outputStream: world.processed,
    analyzer: { fftSize: 32, getByteTimeDomainData: () => {}, getFloatTimeDomainData: (samples: Float32Array) => void samples.fill(world.loudness) },
  }),
  closeAudioGraph: () => {},
  setInputGain: () => {},
  setNoiseGate: async () => {},
}));

const settings = { gain: 1, gate: false, thresholdDb: -45, deviceId: null, echoCancellation: true, noiseSuppression: true, autoGainControl: true } as MicrophoneSettings;

describe('the microphone while the screen is off', () => {
  let raw: FakeTrack;
  let processed: FakeTrack;
  let context: { state: string; resume: ReturnType<typeof vi.fn>; onstatechange: (() => void) | null };
  let microphone: Microphone;
  const goes = (state: string) => {
    context.state = state;
    context.onstatechange?.();
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    raw = new FakeTrack();
    processed = new FakeTrack();
    context = { state: 'running', resume: vi.fn(async () => {}), onstatechange: null };
    Object.assign(world, { raw: streamOf(raw), processed: streamOf(processed), context });
    microphone = new Microphone();
    await microphone.start(settings);
  });
  afterEach(() => {
    microphone.stop();
    vi.useRealTimers();
  });

  it('is sent straight through when the phone stops web audio, and processed again after', () => {
    const changed = vi.fn(() => microphone.track);
    microphone.onTrackChange = changed;
    expect(microphone.track).toBe(processed);

    goes('interrupted');
    const plain = raw.copies[0];
    expect(changed).toHaveReturnedWith(plain);
    expect(microphone.processing).toBe(false);
    expect(context.resume).toHaveBeenCalled();

    goes('running');
    expect(changed).toHaveLastReturnedWith(processed);
    expect(plain.readyState).toBe('ended');
    expect(raw.readyState).toBe('live');
  });

  it('notices when the phone takes it away, but not a short gap', async () => {
    const interrupted = vi.fn();
    microphone.onInterrupted = interrupted;
    raw.onmute!();
    await vi.advanceTimersByTimeAsync(500);
    raw.onunmute!();
    await vi.advanceTimersByTimeAsync(3000);
    expect(interrupted).not.toHaveBeenCalled();

    raw.onmute!();
    await vi.advanceTimersByTimeAsync(1300);
    expect(interrupted.mock.calls).toEqual([[true]]);
    expect(microphone.heldBack).toBe(true);
    raw.onunmute!();
    expect(interrupted.mock.calls).toEqual([[true], [false]]);
  });

  it('counts as held back once it hands out nothing but zeros, until there is sound again', () => {
    const reports = vi.fn();
    microphone.onInterrupted = reports;
    world.loudness = 0;
    microphone.watchForCutOff(5000);
    expect(reports).not.toHaveBeenCalled();
    microphone.watchForCutOff(1000);
    expect(reports).toHaveBeenLastCalledWith(true);
    expect(microphone).toMatchObject({ cutOff: true, heldBack: true });

    world.loudness = 0.00001;
    microphone.watchForCutOff(50);
    expect(reports).toHaveBeenLastCalledWith(false);
    expect(microphone).toMatchObject({ cutOff: false, heldBack: false });
  });

  it('is not held back when you turned your own volume down to nothing', () => {
    microphone.tune({ ...settings, gain: 0 });
    world.loudness = 0;
    for (let i = 0; i < 5; i++) microphone.watchForCutOff(1000);
    expect(microphone.cutOff).toBe(false);
    world.loudness = 0.01;
  });
});
