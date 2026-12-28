import { h, setText } from './dom.js';

export interface Slider {
  el: HTMLElement;
  input: HTMLInputElement;
  set(value: number): void;
}

/** A labelled slider that says its value in words, such as "80%" or "Muted". */
export function slider(options: {
  label: string;
  min: number;
  max: number;
  step?: number;
  value: number;
  format: (value: number) => string;
  onInput: (value: number) => void;
}): Slider {
  const { min, max, step = 1 } = options;
  const readout = h('output', { class: 'slider-value' });
  const input = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), 'aria-label': options.label });
  const show = (value: number) => {
    input.style.setProperty('--fill', String((value - min) / (max - min)));
    const text = options.format(value);
    setText(readout, text);
    input.setAttribute('aria-valuetext', text);
  };
  input.oninput = () => {
    show(Number(input.value));
    options.onInput(Number(input.value));
  };
  const set = (value: number) => {
    input.value = String(value);
    show(value);
  };
  set(options.value);
  return { el: h('label', { class: 'slider' }, h('span', { class: 'slider-label' }, options.label), readout, input), input, set };
}

export function toggle(options: { label: string; hint?: string; value: boolean; onChange: (on: boolean) => void }): HTMLElement {
  const input = h('input', { type: 'checkbox', role: 'switch', checked: options.value });
  input.onchange = () => options.onChange(input.checked);
  return h(
    'label',
    { class: 'toggle' },
    h('span', { class: 'toggle-text' }, options.label, options.hint ? h('small', {}, options.hint) : null),
    input,
    h('span', { class: 'toggle-track', 'aria-hidden': 'true' })
  );
}

let groupId = 0;

/** A few choices side by side under their label, one of them on. */
export function segmented<T extends string>(options: {
  label: string;
  choices: Array<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
}): HTMLElement {
  const name = `choice-${++groupId}`;
  const choices = h(
    'div',
    { class: 'segmented', role: 'radiogroup', 'aria-label': options.label },
    ...options.choices.map((choice) => {
      const input = h('input', { type: 'radio', name, value: choice.value, checked: choice.value === options.value });
      input.onchange = () => options.onChange(choice.value);
      return h('label', {}, input, h('span', {}, choice.label));
    })
  );
  return h('div', { class: 'choice' }, h('span', { class: 'choice-label', 'aria-hidden': 'true' }, options.label), choices);
}

export function select(options: {
  label: string;
  choices: Array<{ value: string; label: string }>;
  value: string;
  onChange: (value: string) => void;
}): { el: HTMLElement; input: HTMLSelectElement } {
  const input = h('select', { 'aria-label': options.label });
  for (const choice of options.choices) input.append(h('option', { value: choice.value }, choice.label));
  input.value = options.value;
  if (input.selectedIndex < 0) input.selectedIndex = 0;
  input.onchange = () => options.onChange(input.value);
  return { el: h('label', { class: 'select' }, h('span', {}, options.label), input), input };
}
