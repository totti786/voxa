import { BlockList, isIP } from 'node:net';

const PRIVATE_ADDRESS =
  /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i;

function normalise(address: string): string {
  return address.trim().replace(/^::ffff:/i, '');
}

function isPrivate(address: string): boolean {
  return PRIVATE_ADDRESS.test(address);
}

// https://www.cloudflare.com/ips/
const cloudflare = new BlockList();
for (const range of [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32',
]) {
  const [network, prefix] = range.split('/');
  cloudflare.addSubnet(network, Number(prefix), network.includes(':') ? 'ipv6' : 'ipv4');
}

function isCloudflare(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && cloudflare.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * The address to rate-limit by. Behind nginx or Traefik every socket comes from
 * the proxy, which would put the whole server on one shared allowance.
 *
 * Proxies append to X-Forwarded-For, so it is read from the right and the first
 * public address wins: anything further left could have been made up by the
 * client. The header is ignored when the socket itself is not a local proxy.
 *
 * Behind Cloudflare that address is one of Cloudflare's own, shared by many
 * people. Only then is CF-Connecting-IP believed, since anyone else could set it.
 */
export function clientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  cfConnectingIp?: string | string[]
): string {
  const address = proxiedAddress(remoteAddress, forwardedFor);
  const visitor = typeof cfConnectingIp === 'string' ? normalise(cfConnectingIp) : '';
  return isIP(visitor) && isCloudflare(address) ? visitor : address;
}

function proxiedAddress(remoteAddress: string | undefined, forwardedFor: string | string[] | undefined): string {
  const socketAddress = normalise(remoteAddress ?? 'unknown');
  if (!isPrivate(socketAddress) || !forwardedFor) return socketAddress;

  const chain = (Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor)
    .split(',')
    .map(normalise)
    .filter(Boolean);
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!isPrivate(chain[i])) return chain[i];
  }
  return chain[chain.length - 1] ?? socketAddress;
}
