import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DEFAULT_PREFS, loadPrefs, savePrefs } from '../../src/state/prefs.js';

describe('prefs', () => {
  let stored: Record<string, string>;
  beforeEach(() => {
    stored = {};
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored[key] ?? null,
      setItem: (key: string, value: string) => void (stored[key] = value),
    });
  });

  it('remembers what was saved', () => {
    savePrefs({ ...DEFAULT_PREFS, name: 'Mira', color: 4, personVolumes: { Ada: 0.5 } });
    expect(loadPrefs(8)).toMatchObject({ name: 'Mira', color: 4, personVolumes: { Ada: 0.5 } });
  });

  it('carries over the name and microphone from older versions', () => {
    stored['voxa-username'] = 'Jonas';
    stored['voxa-preferred-device'] = 'mic-7';
    expect(loadPrefs(8)).toMatchObject({ name: 'Jonas', deviceId: 'mic-7' });
  });

  it('gives a first-time visitor one of the colours', () => {
    const { color } = loadPrefs(8);
    expect(Number.isInteger(color) && color >= 0 && color < 8).toBe(true);
  });

  it('survives damaged storage, unknown colours and storage being refused', () => {
    stored['voxa-prefs'] = '{oops';
    expect(loadPrefs(8).gain).toBe(1);
    stored['voxa-prefs'] = JSON.stringify({ color: 99 });
    expect(loadPrefs(8).color).toBe(0);
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
    });
    expect(loadPrefs(8).name).toBe('');
    expect(() => savePrefs(DEFAULT_PREFS)).not.toThrow();
  });
});
