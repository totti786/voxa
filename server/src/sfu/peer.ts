import type { Router, WebRtcTransport, Producer, Consumer } from 'mediasoup/types';
import { loadConfig } from '../config.js';

export interface TransportPair {
  sendTransport: WebRtcTransport;
  recvTransport: WebRtcTransport;
}

export interface PeerSfuState {
  peerId: string;
  sendTransport: WebRtcTransport | null;
  recvTransport: WebRtcTransport | null;
  producer: Producer | null;
  consumers: Map<string, Consumer>;
}

export async function createWebRtcTransport(
  router: Router,
  direction: 'send' | 'recv'
): Promise<WebRtcTransport> {
  const config = loadConfig();
  const transport = await router.createWebRtcTransport({
    listenIps: [{ ip: '0.0.0.0', announcedIp: config.rtcAnnouncedIp }],
    enableUdp: true,
    enableTcp: true,
    preferUdp: true,
  });

  transport.on('icestatechange', (iceState: string) => {
    if (iceState === 'disconnected' || iceState === 'closed' || iceState === 'failed') {
      console.warn(`Transport ${direction} for peer disconnected`);
    }
  });

  return transport;
}

export async function createPeerTransports(
  router: Router,
  peerId: string
): Promise<TransportPair> {
  const [send, recv] = await Promise.allSettled([
    createWebRtcTransport(router, 'send'),
    createWebRtcTransport(router, 'recv'),
  ]);
  if (send.status === 'fulfilled' && recv.status === 'fulfilled') {
    return { sendTransport: send.value, recvTransport: recv.value };
  }
  // Half a pair is no use, and would keep its port from somebody else.
  if (send.status === 'fulfilled') send.value.close();
  if (recv.status === 'fulfilled') recv.value.close();
  throw (send.status === 'rejected' ? send : (recv as PromiseRejectedResult)).reason;
}

export function getTransportIceParams(transport: WebRtcTransport) {
  return {
    id: transport.id,
    iceParameters: transport.iceParameters,
    iceCandidates: transport.iceCandidates,
    dtlsParameters: transport.dtlsParameters,
  };
}
