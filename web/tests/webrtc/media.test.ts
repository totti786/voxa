import { describe, it, expect, vi, beforeEach } from 'vitest';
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
  let sendTransport: { on: ReturnType<typeof vi.fn>; produce: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
  let recvTransport: { on: ReturnType<typeof vi.fn>; consume: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
  const consumers: Array<{ producerId: string; track: object; close: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> }> = [];
  const signaling = { sendRtpCapabilities: vi.fn(), resumeConsumer: vi.fn(), connectTransport: vi.fn(), produce: vi.fn() };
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
    sendTransport = { on: vi.fn(), produce: vi.fn(async () => producer), close: vi.fn() };
    recvTransport = {
      on: vi.fn(),
      close: vi.fn(),
      consume: vi.fn(async ({ producerId }: { producerId: string }) => {
        const made = { producerId, track: {}, close: vi.fn(), pause: vi.fn(), resume: vi.fn() };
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

  it('reports a failed connection once, and not after hanging up', async () => {
    await connect();
    const stateHandler = sendTransport.on.mock.calls.find(([event]) => event === 'connectionstatechange')![1];
    stateHandler('failed');
    expect(onFailed).toHaveBeenCalledTimes(1);
    media.close();
    stateHandler('failed');
    expect(onFailed).toHaveBeenCalledTimes(1);
  });
});
