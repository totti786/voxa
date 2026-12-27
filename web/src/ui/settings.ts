import type { VoiceApp, AppState } from '../app.js';
import type { Theme } from '../state/prefs.js';
import { isNativeApp } from '../config.js';
import { openDialog } from './dialog.js';
import { h, setText } from './dom.js';
import { segmented, select, slider, toggle } from './fields.js';

const MIN_DB = -70;
const MAX_DB = -20;
const DEFAULT_DEVICE = '';

const percent = (value: number) => `${Math.round(value)}%`;

function section(title: string, ...children: Array<HTMLElement | null>): HTMLElement {
  return h('section', { class: 'settings-section' }, h('h3', {}, title), ...children);
}

export function openSettings(app: VoiceApp): void {
  const { prefs } = app.store.getState();
  let frame = 0;
  let checking = false;

  const dialog = openDialog({
    title: 'Settings',
    class: 'dialog-tall',
    onClose: () => {
      cancelAnimationFrame(frame);
      unsubscribe();
      navigator.mediaDevices?.removeEventListener?.('devicechange', refreshDevices);
      if (checking) app.stopMicrophoneCheck();
    },
  });

  // ── Microphone
  const micSelect = select({
    label: 'Microphone',
    choices: [{ value: DEFAULT_DEVICE, label: 'Default' }],
    value: DEFAULT_DEVICE,
    onChange: (value) => app.setPrefs({ deviceId: value || null }),
  });
  const meter = h('div', { class: 'meter', 'aria-hidden': 'true' }, h('i'));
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
    ['P', 'Hold to talk, also while muted'],
    ['C', 'Open or close chat'],
  ];

  dialog.body.append(
    section(
      'Your voice',
      micSelect.el,
      micProblem,
      check,
      slider({
        label: 'Your volume',
        min: 0,
        max: 200,
        step: 5,
        value: prefs.gain * 100,
        format: percent,
        onInput: (value) => app.setPrefs({ gain: value / 100 }),
      }).el,
      h('div', { class: 'threshold' }, threshold.el, meter),
      toggle({
        label: 'Send nothing between words',
        hint: 'Cuts keyboard and room noise while you are quiet',
        value: prefs.gate,
        onChange: (gate) => app.setPrefs({ gate }),
      }),
      segmented({
        label: 'When you are heard',
        choices: [
          { value: 'open', label: 'Always on' },
          { value: 'hold', label: 'Hold to talk' },
        ],
        value: prefs.pushToTalk ? 'hold' : 'open',
        onChange: (value) => app.setPrefs({ pushToTalk: value === 'hold' }),
      }),
      toggle({ label: 'Join rooms muted', value: prefs.joinMuted, onChange: (joinMuted) => app.setPrefs({ joinMuted }) })
    ),
    section(
      'Voice cleanup',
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
        value: prefs.autoGainControl,
        onChange: (autoGainControl) => app.setPrefs({ autoGainControl }),
      })
    ),
    section(
      'Sound',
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
      })
    ),
    section(
      'Screen',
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
            hint: 'Calls also go on with it off',
            value: prefs.keepScreenOn,
            onChange: (keepScreenOn) => app.setPrefs({ keepScreenOn }),
          })
        : null
    )
  );
  if (hasKeyboard) {
    dialog.body.append(
      section(
        'Shortcuts',
        h('dl', { class: 'shortcuts' }, ...shortcuts.flatMap(([key, action]) => [h('dt', {}, h('kbd', {}, key)), h('dd', {}, action)]))
      )
    );
  }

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
    meter.hidden = !live;
    const problem = problems[state.mic];
    micProblem.hidden = !problem;
    if (problem) setText(micProblem, problem);
  };
  const unsubscribe = app.store.subscribe(update);
  update(app.store.getState());

  const bar = meter.firstElementChild as HTMLElement;
  const drawMeter = () => {
    const db = app.microphone.loudnessDb();
    bar.style.transform = `scaleX(${Math.max(0, Math.min(1, (db - MIN_DB) / (MAX_DB - MIN_DB))).toFixed(3)})`;
    meter.classList.toggle('over', db > app.store.getState().prefs.thresholdDb);
    frame = requestAnimationFrame(drawMeter);
  };
  frame = requestAnimationFrame(drawMeter);

  void refreshDevices();
  navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices);
}
