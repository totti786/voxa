import { Device } from 'mediasoup-client';
import type {
  Transport,
  Producer,
  Consumer,
  DtlsParameters,
  RtpParameters,
  RtpCapabilities,
  IceParameters,
  IceCandidate,
} from 'mediasoup-client/types';
import type { SignalingClient } from '../signaling/client.js';
import type { ConsumerCreatedMessage, ServerMessage, TransportParamsMessage } from '../types.js';
import { RemoteVoice } from '../audio/remote.js';

const CONNECT_TIMEOUT_MS = 10_000;

type Direction = 'send' | 'recv';

interface PendingConnect {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface MediaHooks {
  /** The media path is gone and won't come back by itself. */
  onFailed(): void;
  /** The browser won't play sound until the page is tapped. */
  onSoundBlocked(): void;
}

export interface LinkQuality {
  rttMs: number;
  /** Share of packets lost on the way to the server, 0–1. */
  loss: number;
}

interface RemotePeer {
  voice: RemoteVoice;
  consumer: Consumer;
}

/** The audio half of a call: one outgoing track and one voice per other person. */
export class MediaLink {
  private device: Device | null = null;
  private transports: Partial<Record<Direction, Transport>> = {};
  private producer: Producer | null = null;
  private producing = false;
  private track: MediaStreamTrack | null = null;
  private sending = false;
  private remotes = new Map<string, RemotePeer>();
  private volumes = new Map<string, number>();
  private outputVolume = 1;
  private deafened = false;
  private speakerId: string | null = null;
  private waitingConsumers: ConsumerCreatedMessage[] = [];
  private pendingProduce: Array<(data: { id: string }) => void> = [];
  private pendingConnect: Partial<Record<Direction, PendingConnect>> = {};

  constructor(
    private readonly signaling: SignalingClient,
    private readonly hooks: MediaHooks
  ) {}

  /** Handle the messages that set up audio. Returns false for everything else. */
  async handle(msg: ServerMessage): Promise<boolean> {
    switch (msg.type) {
      case 'router_capabilities':
        this.device = new Device();
        await this.device.load({ routerRtpCapabilities: msg.rtpCapabilities as RtpCapabilities });
        this.signaling.sendRtpCapabilities(this.device.rtpCapabilities);
        return true;
      case 'transport_params':
        this.openTransport(msg);
        return true;
      case 'transport_connected':
        this.settleConnect(msg.direction);
        return true;
      case 'transport_failed':
        this.settleConnect(msg.direction, new Error(msg.message));
        this.hooks.onFailed();
        return true;
      case 'producer_created':
        this.pendingProduce.shift()?.({ id: msg.producerId });
        return true;
      case 'consumer_created':
        if (this.transports.recv) void this.consume(this.transports.recv, msg);
        else this.waitingConsumers.push(msg);
        return true;
      case 'producer_closed':
        if (this.remotes.get(msg.peerId)?.consumer.producerId === msg.producerId) this.dropPeer(msg.peerId);
        return true;
      default:
        return false;
    }
  }

  /** The track to send. Can be swapped during a call, for example to change microphone. */
  async setTrack(track: MediaStreamTrack | null): Promise<void> {
    this.track = track;
    if (track) track.enabled = this.sending;
    if (!track) return;
    if (this.producer) await this.producer.replaceTrack({ track });
    else await this.produce();
  }

  setSending(sending: boolean): void {
    this.sending = sending;
    if (this.track) this.track.enabled = sending;
    if (!this.producer) return;
    if (sending && this.producer.paused) this.producer.resume();
    else if (!sending && !this.producer.paused) this.producer.pause();
  }

  setDeafened(deafened: boolean): void {
    this.deafened = deafened;
    for (const { voice, consumer } of this.remotes.values()) {
      voice.setMuted(deafened);
      if (deafened) consumer.pause();
      else consumer.resume();
    }
  }

  setOutputVolume(volume: number): void {
    this.outputVolume = volume;
    for (const [peerId, { voice }] of this.remotes) voice.setVolume(volume * this.volumeOf(peerId));
  }

  setPeerVolume(peerId: string, volume: number): void {
    this.volumes.set(peerId, volume);
    this.remotes.get(peerId)?.voice.setVolume(this.outputVolume * volume);
  }

  setSpeaker(deviceId: string | null): void {
    this.speakerId = deviceId;
    for (const { voice } of this.remotes.values()) this.routeToSpeaker(voice);
  }

  /** Try again after the browser blocked sound. Call from a tap. */
  playAll(): void {
    for (const { voice } of this.remotes.values()) void voice.play();
  }

  /** How open someone's voice is, or null when it can't be measured. */
  level(peerId: string): number | null {
    return this.remotes.get(peerId)?.voice.level() ?? null;
  }

  dropPeer(peerId: string): void {
    const remote = this.remotes.get(peerId);
    if (!remote) return;
    remote.consumer.close();
    remote.voice.close();
    this.remotes.delete(peerId);
  }

  async quality(): Promise<LinkQuality | null> {
    const transport = this.transports.send ?? this.transports.recv;
    if (!transport || transport.closed) return null;
    const stats = await transport.getStats();
    let rttMs: number | null = null;
    let loss = 0;
    stats.forEach((report) => {
      if (report.type === 'candidate-pair' && report.nominated && report.currentRoundTripTime !== undefined) {
        rttMs = Math.round(report.currentRoundTripTime * 1000);
      }
      if (report.type === 'remote-inbound-rtp' && typeof report.fractionLost === 'number') loss = report.fractionLost;
    });
    return rttMs === null ? null : { rttMs, loss };
  }

  /** Tear the call down. The outgoing track stays usable for the next one. */
  close(): void {
    for (const peerId of [...this.remotes.keys()]) this.dropPeer(peerId);
    this.producer?.close();
    this.producer = null;
    this.producing = false;
    this.transports.send?.close();
    this.transports.recv?.close();
    this.transports = {};
    this.device = null;
    this.waitingConsumers = [];
    this.pendingProduce = [];
    this.settleConnect('send', new Error('Call closed'));
    this.settleConnect('recv', new Error('Call closed'));
  }

  private volumeOf(peerId: string): number {
    return this.volumes.get(peerId) ?? 1;
  }

  private openTransport(msg: TransportParamsMessage): void {
    if (!this.device) return;
    const { direction } = msg;
    const params = {
      id: msg.id,
      iceParameters: msg.iceParameters as IceParameters,
      iceCandidates: msg.iceCandidates as IceCandidate[],
      dtlsParameters: msg.dtlsParameters as DtlsParameters,
      iceServers: msg.iceServers,
    };
    const transport = direction === 'send' ? this.device.createSendTransport(params) : this.device.createRecvTransport(params);
    this.transports[direction] = transport;

    transport.on('connect', ({ dtlsParameters }, resolve, reject) => {
      const timer = setTimeout(() => {
        this.settleConnect(direction, new Error('Transport connection timeout'));
        this.hooks.onFailed();
      }, CONNECT_TIMEOUT_MS);
      this.pendingConnect[direction] = { resolve, reject, timer };
      this.signaling.connectTransport(direction, dtlsParameters);
    });
    transport.on('connectionstatechange', (state) => {
      if (state === 'failed' && this.transports[direction] === transport) this.hooks.onFailed();
    });

    if (direction === 'send') {
      transport.on('produce', ({ rtpParameters }, resolve) => {
        this.pendingProduce.push(resolve);
        this.signaling.produce('audio', rtpParameters);
      });
      void this.produce();
    } else {
      const waiting = this.waitingConsumers;
      this.waitingConsumers = [];
      for (const consumer of waiting) void this.consume(transport, consumer);
    }
  }

  private settleConnect(direction: Direction, error?: Error): void {
    const pending = this.pendingConnect[direction];
    if (!pending) return;
    delete this.pendingConnect[direction];
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve();
  }

  private async produce(): Promise<void> {
    const transport = this.transports.send;
    const track = this.track;
    if (!transport || !track || this.producer || this.producing) return;
    this.producing = true;
    // A disabled track starts the producer paused, so joining muted never leaks a word.
    track.enabled = this.sending;
    try {
      // DTX: whoever isn't talking, muted or just quiet, sends next to nothing.
      const codecOptions = { opusFec: true, opusDtx: true };
      const producer = await transport.produce({ track, stopTracks: false, codecOptions });
      if (this.transports.send !== transport) {
        producer.close();
        return;
      }
      this.producer = producer;
      if (this.track && this.track !== track) await producer.replaceTrack({ track: this.track });
      this.setSending(this.sending);
    } catch (err) {
      if (this.transports.send === transport) console.error('[CALL] Could not send audio:', err);
    } finally {
      if (this.transports.send === transport) this.producing = false;
    }
  }

  private async consume(transport: Transport, msg: ConsumerCreatedMessage): Promise<void> {
    try {
      const consumer = await transport.consume({
        id: msg.consumerId,
        producerId: msg.producerId,
        kind: 'audio',
        rtpParameters: msg.rtpParameters as RtpParameters,
      });
      if (this.transports.recv !== transport) {
        consumer.close();
        return;
      }
      this.dropPeer(msg.peerId);
      const voice = new RemoteVoice(consumer.track, consumer.rtpReceiver);
      this.remotes.set(msg.peerId, { voice, consumer });
      voice.onBlocked = () => this.hooks.onSoundBlocked();
      voice.setVolume(this.outputVolume * this.volumeOf(msg.peerId));
      voice.setMuted(this.deafened);
      this.routeToSpeaker(voice);
      if (this.deafened) consumer.pause();
      this.signaling.resumeConsumer(msg.consumerId);
      await voice.play();
    } catch (err) {
      if (this.transports.recv === transport) console.error('[CALL] Could not play a voice:', err);
    }
  }

  private routeToSpeaker(voice: RemoteVoice): void {
    voice.setSpeaker(this.speakerId).catch((err) => console.warn('[AUDIO] Speaker unavailable, using the default:', err));
  }
}
