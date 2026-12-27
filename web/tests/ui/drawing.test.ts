import { describe, it, expect } from 'vitest';
import { layoutMosaic, rowsFor } from '../../src/ui/mosaic.js';
import { fanAngle, VoiceFan } from '../../src/ui/fan.js';
import { linkify } from '../../src/ui/chat.js';
import { PALETTE } from '../../src/ui/palette.js';
import { invitedRoom } from '../../src/config.js';

const people = (count: number, weight = 1) => Array.from({ length: count }, (_, i) => ({ id: `p${i}`, weight }));

describe('mosaic', () => {
  it.each([1, 2, 3, 5, 7, 10])('covers the whole area exactly with %i people', (count) => {
    for (const aspect of [0.5, 1, 1.9]) {
      const rects = [...layoutMosaic(people(count), aspect).values()];
      expect(rects).toHaveLength(count);
      expect(rects.reduce((sum, r) => sum + r.w * r.h, 0)).toBeCloseTo(10_000, 3);
      for (const r of rects) {
        expect(r.x + r.w).toBeLessThanOrEqual(100.0001);
        expect(r.y + r.h).toBeLessThanOrEqual(100.0001);
      }
    }
  });

  it('stacks people on a phone and spreads them on a wide screen', () => {
    expect(rowsFor(2, 0.55)).toBe(2);
    expect(rowsFor(2, 1.9)).toBe(1);
  });

  it('gives a louder person more room without moving anyone', () => {
    const calm = layoutMosaic(people(4), 1.6);
    const loud = layoutMosaic(people(4).map((t, i) => ({ ...t, weight: i === 1 ? 2 : 1 })), 1.6);
    const area = (r: { w: number; h: number }) => r.w * r.h;
    expect(area(loud.get('p1')!)).toBeGreaterThan(area(calm.get('p1')!));
    expect(area(loud.get('p0')!)).toBeLessThan(area(calm.get('p0')!));
    expect([...loud.keys()]).toEqual([...calm.keys()]);
  });
});

describe('voice shape', () => {
  it('opens wider the louder the voice, and folds shut when muted', () => {
    expect(fanAngle(1)).toBeGreaterThan(fanAngle(0.4));
    expect(fanAngle(0.4)).toBeGreaterThan(fanAngle(0));
    expect(fanAngle(1, true)).toBeLessThan(fanAngle(0));
    expect(fanAngle(5)).toBe(fanAngle(1));
  });

  it('comes to rest after the voice stops, so nothing redraws for a silent room', () => {
    const fan = new VoiceFan();
    let now = 1000;
    for (let i = 0; i < 20; i++) fan.tick(1, (now += 16));
    expect(fan.tick(1, (now += 16))).toBe(true);
    for (let i = 0; i < 240; i++) fan.tick(0, (now += 16));
    expect(fan.tick(0, (now += 16))).toBe(false);
  });
});

describe('chat text', () => {
  const html = (text: string) => {
    const p = document.createElement('p');
    p.append(...linkify(text));
    return p;
  };

  it('links web addresses without swallowing the punctuation after them', () => {
    const p = html('see https://example.com/a?b=1, then (https://voxa.test).');
    expect([...p.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://example.com/a?b=1', 'https://voxa.test']);
    expect(p.textContent).toBe('see https://example.com/a?b=1, then (https://voxa.test).');
  });

  it('never turns a message into markup or a script link', () => {
    const p = html('<img src=x onerror=alert(1)> javascript:alert(1)');
    expect(p.children).toHaveLength(0);
    expect(p.textContent).toBe('<img src=x onerror=alert(1)> javascript:alert(1)');
  });
});

describe('palette', () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  it.each(PALETTE.map((c) => [c.name, c] as const))('%s keeps names readable in every step', (_, color) => {
    expect(contrast(color.talk, '#0a0a0a')).toBeGreaterThan(6.5);
    expect(contrast(color.quiet, '#ffffff')).toBeGreaterThan(6);
    expect(contrast(color.mute, '#ffffff')).toBeGreaterThan(10);
  });
});

describe('invite links', () => {
  it('reads the room from the address and ignores anything malformed', () => {
    expect(invitedRoom('/r/Movie%20night')).toBe('Movie night');
    expect(invitedRoom(`/r/${encodeURIComponent('غرفة')}`)).toBe('غرفة');
    expect(invitedRoom('/')).toBeNull();
    expect(invitedRoom('/r/')).toBeNull();
    expect(invitedRoom('/r/%E0%A4%A')).toBeNull();
    expect(invitedRoom(`/r/${'x'.repeat(65)}`)).toBeNull();
  });
});
