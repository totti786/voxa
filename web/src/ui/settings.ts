import type { VoiceApp, AppState } from '../app.js';
import type { Theme } from '../state/prefs.js';
import { isNativeApp } from '../config.js';
import { onPhone } from '../native/callAudio.js';
import { openDialog } from './dialog.js';
import { h, setText } from './dom.js';
import { VoiceFan } from './fan.js';
import { segmented, select, slider, toggle } from './fields.js';
import { applyColor } from './palette.js';
import { fitName } from './panel.js';

const MIN_DB = -70;
const MAX_DB = -20;
const DEFAULT_DEVICE = '';

const percent = (value: number) => `${Math.round(value)}%`;

interface Page {
  title: string;
  fields: Array<HTMLElement | null>;
}

/**
 * On a phone all pages follow each other in one sheet. With room to spare they
 * are picked from a list, beside a panel that shows what your microphone hears.
 */
function buildPages(pages: Page[], beside: HTMLElement): HTMLElement[] {
  const sections = pages.map(({ title, fields }) => h('section', { class: 'settings-page', 'aria-label': title }, h('h3', {}, title), ...fields));
  const buttons = pages.map(({ title }, i) => {
    const button = h('button', { type: 'button' }, title);
    button.onclick = () => show(i);
    return button;
  });
  const holder = h('div', { class: 'settings-pages' }, ...sections);
  const show = (current: number) => {
    sections.forEach((el, i) => el.classList.toggle('current', i === current));
    buttons.forEach((el, i) => el.setAttribute('aria-current', String(i === current)));
    holder.scrollTop = 0;
  };
  show(0);
  return [h('div', { class: 'settings-side' }, h('nav', { 'aria-label': 'Settings' }, ...buttons), beside), holder];
}

export function openSettings(app: VoiceApp): void {
  const { prefs } = app.store.getState();
  let frame = 0;
  let checking = false;

  const dialog = openDialog({
    title: 'Settings',
    class: 'dialog-settings',
    onClose: () => {
      cancelAnimationFrame(frame);
      unsubscribe();
      navigator.mediaDevices?.removeEventListener?.('devicechange', refreshDevices);
      if (checking) app.stopMicrophoneCheck();
    },
  });

  // ── You, as the microphone hears you
  const fan = new VoiceFan();
  const youName = h('span', { class: 'panel-name', dir: 'auto' }, prefs.name.trim());
  const youState = h('span', { class: 'settings-you-state' });
  const you = h('div', { class: 'settings-you', 'aria-hidden': 'true' }, youState, youName);
  you.prepend(fan.el);
  applyColor(you, prefs.color);
  fitName(youName, prefs.name.trim());

  // ── Microphone
  const micSelect = select({
    label: 'Device',
    choices: [{ value: DEFAULT_DEVICE, label: 'Default' }],
    value: DEFAULT_DEVICE,
    onChange: (value) => app.setPrefs({ deviceId: value || null }),
  });
  const check = h('button', { class: 'button', type: 'button' }, 'Check microphone');
  check.onclick = async () => {
    checking = app.store.getState().phase === 'lobby';
    await app.startMicrophone();
    void refreshDevices();
  };
  const micProblem = h('p', { class: 'field-error', role: 'alert', hidden: true });

  const threshold = slider({
    label: 'Counts as talking above',
    min: MIN_DB,
    max: MAX_DB,
    value: prefs.thresholdDb,
    format: (value) => `${value} dB`,
    onInput: (value) => app.setPrefs({ thresholdDb: value }),
  });
  threshold.el.classList.add('threshold');
  const checkHint = h('p', { class: 'settings-hint' }, 'Talk the way you normally do. The bar should pass the mark, and stay below it when you’re quiet.');

  const speakerSelect = select({
    label: 'Speaker',
    choices: [{ value: DEFAULT_DEVICE, label: 'Default' }],
    value: DEFAULT_DEVICE,
    onChange: (value) => app.setPrefs({ speakerId: value || null }),
  });
  const canPickSpeaker = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;

  const hasKeyboard = window.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? false;
  const shortcuts = [
    ['M', 'Mute or unmute'],
    ['D', 'Turn sound off or on'],
    ['P', 'Hold to talk'],
    ['C', 'Open or close chat'],
  ];

  const pages: Page[] = [
    {
      title: 'Microphone',
      fields: [
        micSelect.el,
        micProblem,
        slider({
          label: 'Your volume',
          min: 0,
          max: 200,
          step: 5,
          value: prefs.gain * 100,
          format: percent,
          onInput: (value) => app.setPrefs({ gain: value / 100 }),
        }).el,
        threshold.el,
        checkHint,
        check,
        toggle({
          label: 'Send nothing between words',
          hint: 'Cuts keyboard and room noise while you are quiet',
          value: prefs.gate,
          onChange: (gate) => app.setPrefs({ gate }),
        }),
        toggle({
          label: 'Reduce background noise',
          hint: 'Turn off when playing music',
          value: prefs.noiseSuppression,
          onChange: (noiseSuppression) => app.setPrefs({ noiseSuppression }),
        }),
        toggle({
          label: 'Cancel echo',
          hint: 'Keep on unless you wear headphones',
          value: prefs.echoCancellation,
          onChange: (echoCancellation) => app.setPrefs({ echoCancellation }),
        }),
        toggle({
          label: 'Even out loudness',
          hint: 'Lifts quiet speech and softens shouting',
          value: prefs.autoGainControl,
          onChange: (autoGainControl) => app.setPrefs({ autoGainControl }),
        }),
      ],
    },
    {
      title: 'Talking',
      fields: [
        segmented({
          label: 'Your microphone',
          choices: [
            { value: 'open', label: 'Always on' },
            { value: 'hold', label: 'Hold to talk' },
          ],
          value: prefs.pushToTalk ? 'hold' : 'open',
          onChange: (value) => app.setPrefs({ pushToTalk: value === 'hold' }),
        }),
        toggle({ label: 'Join rooms muted', value: prefs.joinMuted, onChange: (joinMuted) => app.setPrefs({ joinMuted }) }),
        hasKeyboard
          ? h('dl', { class: 'shortcuts', 'aria-label': 'Keyboard shortcuts in a room' }, ...shortcuts.map(([key, action]) => h('div', {}, h('dt', {}, action), h('dd', {}, h('kbd', {}, key)))))
          : null,
      ],
    },
    {
      title: 'Sound',
      fields: [
        canPickSpeaker ? speakerSelect.el : null,
        slider({
          label: 'Everyone else',
          min: 0,
          max: 200,
          step: 5,
          value: prefs.outputVolume * 100,
          format: percent,
          onInput: (value) => app.setPrefs({ outputVolume: value / 100 }),
        }).el,
        toggle({
          label: 'Sounds for joining, leaving and messages',
          value: prefs.cues,
          onChange: (cues) => app.setPrefs({ cues }),
        }),
      ],
    },
    {
      title: 'Screen',
      fields: [
        segmented<Theme>({
          label: 'Appearance',
          choices: [
            { value: 'system', label: 'System' },
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' },
          ],
          value: prefs.theme,
          onChange: (theme) => app.setPrefs({ theme }),
        }),
        'wakeLock' in navigator || isNativeApp
          ? toggle({
              label: 'Keep the screen on during calls',
              hint: onPhone() && !isNativeApp ? 'With it off you still hear others, but they may not hear you' : 'Calls also go on with it off',
              value: prefs.keepScreenOn,
              onChange: (keepScreenOn) => app.setPrefs({ keepScreenOn }),
            })
          : null,
      ],
    },
  ];
  dialog.body.append(...buildPages(pages, you));

  async function refreshDevices(): Promise<void> {
    const devices = await app.listDevices();
    const current = app.store.getState().prefs;
    for (const [field, kind, chosen] of [
      [micSelect, 'audioinput', current.deviceId],
      [speakerSelect, 'audiooutput', current.speakerId],
    ] as const) {
      const options = devices
        .filter((device) => device.kind === kind && device.deviceId !== 'default')
        .map((device) => h('option', { value: device.deviceId }, device.label));
      field.input.replaceChildren(h('option', { value: DEFAULT_DEVICE }, 'Default'), ...options);
      field.input.value = chosen ?? DEFAULT_DEVICE;
      if (field.input.selectedIndex < 0) field.input.value = DEFAULT_DEVICE;
    }
  }

  const problems: Partial<Record<AppState['mic'], string>> = {
    denied: 'Voxa is not allowed to use the microphone. Allow it in your browser’s site settings, then check again.',
    missing: 'No microphone found. Plug one in, then check again.',
    failed: 'The microphone did not start. Another app may be using it.',
  };
  const update = (state: AppState) => {
    const live = state.mic === 'live';
    check.hidden = live;
    check.disabled = state.mic === 'starting';
    setText(check, state.mic === 'starting' ? 'Starting…' : 'Check microphone');
    checkHint.hidden = !live;
    threshold.el.classList.toggle('live', live);
    fan.setFolded(!live);
    const problem = problems[state.mic];
    micProblem.hidden = !problem;
    if (problem) setText(micProblem, problem);
  };
  const unsubscribe = app.store.subscribe(update);
  update(app.store.getState());

  const drawLevel = (now: number) => {
    const { mic, prefs: current } = app.store.getState();
    const live = mic === 'live';
    const db = live ? app.microphone.loudnessDb() : MIN_DB;
    const over = live && db > current.thresholdDb;
    threshold.input.style.setProperty('--level', Math.max(0, Math.min(1, (db - MIN_DB) / (MAX_DB - MIN_DB))).toFixed(3));
    threshold.el.classList.toggle('over', over);
    you.dataset.voice = over ? 'talk' : live ? 'quiet' : 'mute';
    setText(youState, over ? 'Talking' : live ? 'Quiet' : 'Microphone off');
    fan.tick(live ? app.microphone.level() : 0, now);
    frame = requestAnimationFrame(drawLevel);
  };
  frame = requestAnimationFrame(drawLevel);

  void refreshDevices();
  navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices);
}
