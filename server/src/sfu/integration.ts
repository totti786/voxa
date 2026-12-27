import { getRouter } from './router.js';
import { createPeerTransports, getTransportIceParams } from './peer.js';
import { roomState } from '../room/state.js';
import type { Router, WebRtcTransport, Producer, Consumer, RtpCapabilities } from 'mediasoup/types';

export async function setupPeerTransports(
  roomId: string,
  peerId: string
): Promise<{ sendParams: ReturnType<typeof getTransportIceParams>; recvParams: ReturnType<typeof getTransportIceParams> } | null> {
  const router = getRouter(roomId);
  if (!router) return null;

  const { sendTransport, recvTransport } = await createPeerTransports(router, peerId);
  const peer = roomState.getPeer(roomId, peerId);
  if (!peer) return null;

  peer.sendTransport = sendTransport;
  peer.recvTransport = recvTransport;

  return {
    sendParams: getTransportIceParams(sendTransport),
    recvParams: getTransportIceParams(recvTransport),
  };
}

export async function connectTransport(
  roomId: string,
  peerId: string,
  direction: 'send' | 'recv',
  dtlsParameters: Parameters<WebRtcTransport['connect']>[0]['dtlsParameters']
): Promise<boolean> {
  const peer = roomState.getPeer(roomId, peerId);
  if (!peer) return false;

  const transport = direction === 'send' ? peer.sendTransport : peer.recvTransport;
  if (!transport) return false;

  await transport.connect({ dtlsParameters });
  return true;
}

export async function produce(
  roomId: string,
  peerId: string,
  kind: 'audio',
  rtpParameters: Parameters<NonNullable<WebRtcTransport['produce']>>[0]['rtpParameters']
): Promise<string | null> {
  const peer = roomState.getPeer(roomId, peerId);
  if (!peer || !peer.sendTransport) return null;

  const transport = peer.sendTransport;
  const producer = await transport.produce({ kind, rtpParameters, appData: { peerId } });
  // They can leave the voices, and even come back, while this is under way.
  if (peer.sendTransport !== transport) return null;
  peer.producer = producer;

  return producer.id;
}

export async function createConsumer(
  roomId: string,
  peerId: string,
  producer: Producer
): Promise<{ consumerId: string; producerId: string; kind: string; rtpParameters: unknown } | null> {
  const peer = roomState.getPeer(roomId, peerId);
  const router = getRouter(roomId);
  if (!peer || !peer.recvTransport || !router) {
    return null;
  }

  const rtpCapabilities = peer.rtpCapabilities;
  if (!rtpCapabilities) {
    return null;
  }

  if (!router.canConsume({ producerId: producer.id, rtpCapabilities })) {
    return null;
  }

  const transport = peer.recvTransport;
  const consumer = await transport.consume({
    producerId: producer.id,
    rtpCapabilities,
    paused: true,
    appData: { producerPeerId: producer.appData.peerId },
  });

  // Nobody gets to hear this one, so it must not count as delivered.
  if (peer.recvTransport !== transport || consumer.closed) return null;
  peer.consumers.set(consumer.id, consumer);

  return {
    consumerId: consumer.id,
    producerId: producer.id,
    kind: consumer.kind,
    rtpParameters: consumer.rtpParameters,
  };
}
