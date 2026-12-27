import { describe, it, expect } from 'vitest';
import { clientIp } from '../../src/signaling/clientIp.js';
import { RateLimiter } from '../../src/signaling/rateLimit.js';

describe('clientIp', () => {
  it('uses the socket address when the client connects directly', () => {
    expect(clientIp('203.0.113.7', undefined)).toBe('203.0.113.7');
  });

  it('ignores a forwarded header from a socket that is not a local proxy', () => {
    expect(clientIp('203.0.113.7', '198.51.100.1')).toBe('203.0.113.7');
  });

  it('tells people behind the same proxy apart', () => {
    expect(clientIp('::ffff:172.18.0.3', '203.0.113.7')).toBe('203.0.113.7');
    expect(clientIp('::ffff:172.18.0.3', '198.51.100.1')).toBe('198.51.100.1');
  });

  it('skips inner proxies and cannot be fooled by a made-up first entry', () => {
    expect(clientIp('172.18.0.3', '1.1.1.1, 203.0.113.7, 172.18.0.2')).toBe('203.0.113.7');
  });

  it('falls back to the local address on a private network', () => {
    expect(clientIp('172.18.0.3', '192.168.1.20')).toBe('192.168.1.20');
    expect(clientIp(undefined, undefined)).toBe('unknown');
  });

  it('tells people behind Cloudflare apart', () => {
    expect(clientIp('172.18.0.3', '172.70.1.9', '203.0.113.7')).toBe('203.0.113.7');
    expect(clientIp('172.18.0.3', '172.70.1.9', '2001:db8::5')).toBe('2001:db8::5');
    expect(clientIp('172.18.0.3', '2606:4700::1', '198.51.100.1')).toBe('198.51.100.1');
  });

  it('does not believe a Cloudflare header that did not come through Cloudflare', () => {
    expect(clientIp('172.18.0.3', '203.0.113.7', '198.51.100.1')).toBe('203.0.113.7');
    expect(clientIp('203.0.113.7', '172.70.1.9', '198.51.100.1')).toBe('203.0.113.7');
    expect(clientIp('172.18.0.3', '172.70.1.9', 'made up')).toBe('172.70.1.9');
  });
});

describe('RateLimiter', () => {
  it('allows up to the limit, then again once the window has passed', () => {
    const limiter = new RateLimiter(2, 1000);
    expect([limiter.allow('a', 0), limiter.allow('a', 10), limiter.allow('a', 20)]).toEqual([true, true, false]);
    expect(limiter.allow('b', 20)).toBe(true);
    expect(limiter.allow('a', 1000)).toBe(true);
  });
});
