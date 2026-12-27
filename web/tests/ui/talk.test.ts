import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { VoiceApp } from '../../src/app.js';
import { createTalk } from '../../src/ui/talk.js';
import type { TalkControl } from '../../src/ui/talk.js';

let app: VoiceApp;
let talk: TalkControl;
let button: HTMLButtonElement;
let sending: boolean;

const state = () => app.store.getState();

function pointer(type: string, clientY = 500, pointerId = 1): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientY, detail: 1 });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  button.dispatchEvent(event);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  localStorage.clear();
  app = new VoiceApp('ws://test/ws');
  let active = true;
  vi.spyOn(app.microphone, 'active', 'get').mockImplementation(() => active);
  vi.spyOn(app.microphone, 'stop').mockImplementation(() => void (active = false));
  vi.spyOn(app.media, 'setSending').mockImplementation((on) => void (sending = on));
  app.store.setState({ phase: 'room', roomId: 'General', mic: 'live' });
  app.setPrefs({ pushToTalk: true });
  talk = createTalk(app);
  button = document.createElement('button');
  talk.wire(button);
  app.store.subscribe((now) => talk.update(now));
});

afterEach(() => {
  talk.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('hold to talk', () => {
  it('is on the air from the first touch until shortly after letting go', async () => {
    expect(sending).toBe(false);
    pointer('pointerdown');
    expect(sending).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    pointer('pointerup');
    expect(state().pttActive).toBe(false);
    expect(sending).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(sending).toBe(false);
    expect(talk.hint.hidden).toBe(true);
  });

  it('carries on through a quick second press without a gap', async () => {
    pointer('pointerdown');
    await vi.advanceTimersByTimeAsync(1000);
    pointer('pointerup');
    await vi.advanceTimersByTimeAsync(100);
    pointer('pointerdown');
    await vi.advanceTimersByTimeAsync(1000);
    expect(sending).toBe(true);
  });

  it('keeps going when the finger wanders, and ends when the phone takes the touch away', async () => {
    pointer('pointerdown', 500);
    pointer('pointermove', 900);
    expect(state().pttActive).toBe(true);
    pointer('pointerup', 900, 2);
    expect(state().pttActive).toBe(true);
    pointer('pointercancel');
    expect(state().pttActive).toBe(false);
  });

  it('stays on after sliding up, until the next tap', async () => {
    pointer('pointerdown', 500);
    expect(talk.lock.hidden).toBe(false);
    pointer('pointermove', 470);
    expect(state().pttLocked).toBe(false);
    pointer('pointermove', 430);
    expect(state()).toMatchObject({ pttActive: true, pttLocked: true });
    expect(talk.lock.hidden).toBe(true);
    pointer('pointerup', 430);
    pointer('click', 430);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sending).toBe(true);

    pointer('pointerdown');
    expect(state()).toMatchObject({ pttActive: false, pttLocked: false });
    pointer('pointerup');
    pointer('click');
    await vi.advanceTimersByTimeAsync(300);
    expect(sending).toBe(false);
  });

  it('explains itself to someone who only taps', async () => {
    pointer('pointerdown');
    await vi.advanceTimersByTimeAsync(80);
    pointer('pointerup');
    expect(talk.hint.hidden).toBe(false);
    expect(talk.hint.textContent).toMatch(/Hold/);
    await vi.advanceTimersByTimeAsync(4000);
    expect(talk.hint.hidden).toBe(true);
  });

  it('lets go when the screen turns off, unless it was locked on', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    pointer('pointerdown');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(state().pttActive).toBe(false);
    hidden.mockReturnValue(false);

    pointer('pointerdown', 500);
    pointer('pointermove', 400);
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(state().pttActive).toBe(true);
  });

  it('unmutes by holding, but not against the room owner', () => {
    app.setMute(true);
    pointer('pointerdown');
    expect(state()).toMatchObject({ localMuted: false, pttActive: true });
    pointer('pointerup');
    app.store.setState({ localForceMuted: true, localMuted: true });
    pointer('pointerdown');
    expect(state().pttActive).toBe(false);
    expect(state().notice?.text).toMatch(/owner muted you/);
  });

  it('can be switched on and off by a screen reader, which cannot hold', () => {
    button.click();
    expect(state()).toMatchObject({ pttActive: true, pttLocked: true });
    button.click();
    expect(state().pttActive).toBe(false);
  });

  it('works from the keyboard on the button itself', () => {
    const key = (type: string, repeat = false) => button.dispatchEvent(new KeyboardEvent(type, { key: ' ', repeat, bubbles: true, cancelable: true }));
    key('keydown');
    key('keydown', true);
    expect(state().pttActive).toBe(true);
    key('keyup');
    expect(state().pttActive).toBe(false);
  });
});

describe('with the microphone always on', () => {
  beforeEach(() => app.setPrefs({ pushToTalk: false }));

  it('mutes and unmutes with a tap', () => {
    for (const muted of [true, false]) {
      pointer('pointerdown');
      pointer('pointerup');
      pointer('click');
      expect(state().localMuted).toBe(muted);
    }
  });

  it('lets a muted person say one thing by holding, then mutes them again', async () => {
    app.setMute(true);
    pointer('pointerdown');
    await vi.advanceTimersByTimeAsync(200);
    expect(state().localMuted).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(state().localMuted).toBe(false);
    pointer('pointerup');
    pointer('click');
    expect(state().localMuted).toBe(true);
    pointer('pointerdown');
    pointer('pointerup');
    pointer('click');
    expect(state().localMuted).toBe(false);
  });
});
