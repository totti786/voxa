import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MediaLink } from '../../src/call/media.js';
import type { SignalingClient } from '../../src/signaling/client.js';

const device = vi.hoisted(() => ({
  load: vi.fn(async () => {}),
  rtpCapabilities: { codecs: [] },
  createSendTransport: vi.fn(),
  createRecvTransport: vi.fn(),
}));
vi.mock('mediasoup-client', () => ({ Device: vi.fn(() => device) }));

function fakeProducer() {
  return {
    paused: false,
    pause: vi.fn(function (this: { paused: boolean }) { this.paused = true; }),
    resume: vi.fn(function (this: { paused: boolean }) { this.paused = false; }),
    replaceTrack: vi.fn(async () => {}),
    close: vi.fn(),
  };
}
const fakeTrack = () => ({ enabled: true }) as MediaStreamTrack;
const tick = () => new Promise((resolve) => setTimeout(resolve));

describe('MediaLink', () => {
  let media: MediaLink;
  let producer: ReturnType<typeof fakeProducer>;
  type FakeTransport = Record<'on' | 'close' | 'restartIce', ReturnType<typeof vi.fn>> & { connectionState: string };
  let sendTransport: FakeTransport & { produce: ReturnType<typeof vi.fn> };
  let recvTransport: FakeTransport & { consume: ReturnType<typeof vi.fn> };
  const consumers: Array<{ id: string; producerId: string; track: object; close: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> }> = [];
  const signaling = { sendRtpCapabilities: vi.fn(), resumeConsumer: vi.fn(), connectTransport: vi.fn(), produce: vi.fn(), restartIce: vi.fn(), probe: vi.fn() };
  const onFailed = vi.fn();

  const params = (direction: 'send' | 'recv') =>
    ({ type: 'transport_params', direction, id: direction, iceParameters: {}, iceCandidates: [], dtlsParameters: {}, iceServers: [] }) as never;
  const consumer = (peerId: string, producerId: string) =>
    ({ type: 'consumer_created', peerId, producerId, consumerId: `c-${producerId}`, rtpParameters: {} }) as never;

  async function connect() {
    await media.handle({ type: 'router_capabilities', rtpCapabilities: {} } as never);
    await media.handle(params('send'));
    await media.handle(params('recv'));
    await tick();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    consumers.length = 0;
    vi.stubGlobal('MediaStream', class {});
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    producer = fakeProducer();
    sendTransport = { connectionState: 'connected', restartIce: vi.fn(async () => {}), on: vi.fn(), produce: vi.fn(async () => producer), close: vi.fn() };
    recvTransport = {
      connectionState: 'connected',
      restartIce: vi.fn(async () => {}),
      on: vi.fn(),
      close: vi.fn(),
      consume: vi.fn(async ({ id, producerId }: { id: string; producerId: string }) => {
        const made = { id, producerId, track: {}, close: vi.fn(), pause: vi.fn(), resume: vi.fn() };
        consumers.push(made);
        return made;
      }),
    };
    device.createSendTransport.mockReturnValue(sendTransport);
    device.createRecvTransport.mockReturnValue(recvTransport);
    document.body.innerHTML = '';
    media = new MediaLink(signaling as unknown as SignalingClient, { onFailed, onSoundBlocked: vi.fn() });
  });

  it('sends the microphone track once both it and the connection are ready, in either order', async () => {
    const track = fakeTrack();
    await media.setTrack(track);
    await connect();
    expect(sendTransport.produce).toHaveBeenCalledTimes(1);
    expect(sendTransport.produce).toHaveBeenCalledWith(expect.objectContaining({ track, codecOptions: expect.objectContaining({ opusDtx: true }) }));
  });

  it('does not force audio through a relay', async () => {
    await connect();
    expect(device.createSendTransport).toHaveBeenCalledWith(expect.not.objectContaining({ iceTransportPolicy: 'relay' }));
  });

  it('never lets a word out when joining muted', async () => {
    const track = fakeTrack();
    media.setSending(false);
    await media.setTrack(track);
    expect(track.enabled).toBe(false);
    await connect();
    expect(producer.paused).toBe(true);
    media.setSending(true);
    expect(track.enabled).toBe(true);
    expect(producer.paused).toBe(false);
  });

  it('swaps microphones without a second producer', async () => {
    await media.setTrack(fakeTrack());
    await connect();
    const next = fakeTrack();
    await media.setTrack(next);
    expect(producer.replaceTrack).toHaveBeenCalledWith({ track: next });
    expect(sendTransport.produce).toHaveBeenCalledTimes(1);
  });

  it('plays people who were announced before the connection was ready', async () => {
    await media.handle({ type: 'router_capabilities', rtpCapabilities: {} } as never);
    await media.handle(consumer('p1', 'x'));
    expect(recvTransport.consume).not.toHaveBeenCalled();
    await media.handle(params('recv'));
    await tick();
    expect(signaling.resumeConsumer).toHaveBeenCalledWith('c-x');
    expect(document.querySelectorAll('audio')).toHaveLength(1);
  });

  it('lets go of a voice when its person leaves, and of an old one when it is replaced', async () => {
    await connect();
    await media.handle(consumer('p1', 'x'));
    await tick();
    await media.handle(consumer('p1', 'y'));
    await tick();
    expect(consumers[0].close).toHaveBeenCalled();
    await media.handle({ type: 'producer_closed', peerId: 'p1', producerId: 'x' } as never);
    expect(consumers[1].close).not.toHaveBeenCalled();
    media.dropPeer('p1');
    expect(consumers[1].close).toHaveBeenCalled();
    expect(document.querySelectorAll('audio')).toHaveLength(0);
  });

  it('applies overall and personal volume together, and accepts more than 100%', async () => {
    media.setOutputVolume(0.5);
    media.setPeerVolume('p1', 0.8);
    await connect();
    await media.handle(consumer('p1', 'x'));
    await tick();
    expect(document.querySelector('audio')!.volume).toBeCloseTo(0.4);
    expect(() => media.setPeerVolume('p1', 2)).not.toThrow();
    media.setOutputVolume(1);
    expect(() => media.setPeerVolume('p1', 2)).not.toThrow();
  });

  it('silences everyone while sound is off, including people who arrive later', async () => {
    media.setDeafened(true);
    await connect();
    await media.handle(consumer('p1', 'x'));
    await tick();
    expect(document.querySelector('audio')!.muted).toBe(true);
    expect(consumers[0].pause).toHaveBeenCalled();
    media.setDeafened(false);
    expect(document.querySelector('audio')!.muted).toBe(false);
    expect(consumers[0].resume).toHaveBeenCalled();
  });

  const goes = (transport: FakeTransport, connectionState: string) => {
    transport.connectionState = connectionState;
    transport.on.mock.calls.find(([event]) => event === 'connectionstatechange')![1](connectionState);
  };

  describe('when the network changes', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const connectNow = async () => {
      const done = connect();
      await vi.advanceTimersByTimeAsync(1);
      await done;
    };

    it('finds a new path for the same audio', async () => {
      await connectNow();
      goes(sendTransport, 'disconnected');
      await vi.advanceTimersByTimeAsync(1000);
      expect(signaling.probe).toHaveBeenCalled();
      expect(signaling.restartIce).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(signaling.restartIce).toHaveBeenCalledTimes(1);
      expect(signaling.restartIce).toHaveBeenCalledWith('send');
      await media.handle({ type: 'ice_restarted', direction: 'send', iceParameters: { usernameFragment: 'new' } } as never);
      expect(sendTransport.restartIce).toHaveBeenCalledWith({ iceParameters: { usernameFragment: 'new' } });
      goes(sendTransport, 'connected');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(signaling.restartIce).toHaveBeenCalledTimes(1);
      expect(onFailed).not.toHaveBeenCalled();
    });

    it('leaves a short hiccup alone', async () => {
      await connectNow();
      goes(recvTransport, 'disconnected');
      await vi.advanceTimersByTimeAsync(600);
      goes(recvTransport, 'connected');
      await vi.advanceTimersByTimeAsync(5000);
      expect(signaling.restartIce).not.toHaveBeenCalled();
    });

    it('reports failure once, after trying a few times, and not after hanging up', async () => {
      await connectNow();
      goes(sendTransport, 'failed');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(signaling.restartIce).toHaveBeenCalledTimes(3);
      expect(onFailed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onFailed).toHaveBeenCalledTimes(1);
      media.close();
      goes(sendTransport, 'failed');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onFailed).toHaveBeenCalledTimes(1);
    });

    it('waits for the server before repairing, and never gives up while it is out of reach', async () => {
      await connectNow();
      media.unlink();
      goes(sendTransport, 'failed');
      await vi.advanceTimersByTimeAsync(50_000);
      expect(signaling.restartIce).not.toHaveBeenCalled();
      expect(onFailed).not.toHaveBeenCalled();
      media.relink([]);
      expect(signaling.restartIce).toHaveBeenCalledWith('send');
    });
  });

  it('plays exactly the voices that are there when it comes back', async () => {
    await connect();
    await media.handle(consumer('p1', 'x'));
    await media.handle(consumer('p2', 'y'));
    await tick();
    signaling.resumeConsumer.mockClear();
    media.unlink();
    media.relink([
      { peerId: 'p2', producerId: 'y', consumerId: 'c-y', kind: 'audio', rtpParameters: {} },
      { peerId: 'p3', producerId: 'z', consumerId: 'c-z', kind: 'audio', rtpParameters: {} },
    ] as never);
    await tick();
    expect(consumers[0].close).toHaveBeenCalled();
    expect(consumers[1].close).not.toHaveBeenCalled();
    expect(signaling.resumeConsumer.mock.calls.flat().sort()).toEqual(['c-y', 'c-z']);
    expect(document.querySelectorAll('audio')).toHaveLength(2);
  });

  it('starts a voice again that the phone has paused', async () => {
    await connect();
    await media.handle(consumer('p1', 'x'));
    await tick();
    const player = document.querySelector('audio')!;
    const play = vi.mocked(player.play);
    const before = play.mock.calls.length;
    vi.useFakeTimers();
    player.dispatchEvent(new Event('pause'));
    await vi.advanceTimersByTimeAsync(700);
    vi.useRealTimers();
    expect(play.mock.calls.length).toBe(before + 1);
  });
});
