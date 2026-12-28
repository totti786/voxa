/** One icon set: 24 px grid, 2.25 px round strokes, no fills. */
const PATHS = {
  mic: '<rect x="9" y="2.5" width="6" height="11.5" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3.5"/>',
  micOff: '<path d="M9 9v2a3 3 0 0 0 4.6 2.5M15 10.5v-5a3 3 0 0 0-5.7-1.3M5 11a7 7 0 0 0 11 5.7M19 11c0 .9-.2 1.7-.5 2.5M12 18v3.5M3 3l18 18"/>',
  sound: '<path d="M4 9.5v5h3.5L12.5 19V5L7.5 9.5zM16 9.2a4 4 0 0 1 0 5.6M18.8 6.5a8 8 0 0 1 0 11"/>',
  soundOff: '<path d="M4 9.5v5h3.5L12.5 19V5L7.5 9.5zM16.5 9.5l5 5M21.5 9.5l-5 5"/>',
  smile: '<circle cx="12" cy="12" r="9"/><path d="M8.2 14a4.5 4.5 0 0 0 7.6 0M9 9.5v.01M15 9.5v.01"/>',
  chat: '<path d="M4 5.5h16v11h-9L6.5 20v-3.5H4z"/>',
  leave: '<path d="M10 4H5v16h5M15 8l4 4-4 4M19 12H9.5"/>',
  settings: '<path d="M4 7h8M18 7h2M4 17h2M12 17h8"/><circle cx="15" cy="7" r="2.6"/><circle cx="9" cy="17" r="2.6"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3.2-3.2a4 4 0 0 0-5.7-5.7L12 6.3M14 10a4 4 0 0 0-5.7 0l-3.2 3.2a4 4 0 0 0 5.7 5.7l1.2-1.2"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/>',
  hidden: '<path d="M9.9 5.4A9.6 9.6 0 0 1 12 5.2c5.4 0 8.7 4.4 9.6 6.8a12 12 0 0 1-2.4 3.6M6.4 7.3A12.2 12.2 0 0 0 2.4 12c.9 2.4 4.2 6.8 9.6 6.8a9.7 9.7 0 0 0 4.6-1.2M10 10a2.9 2.9 0 0 0 4 4M3.5 3.5l17 17"/>',
  owner: '<path d="M4 17.5 3 7.5l5 3.5 4-6 4 6 5-3.5-1 10z"/>',
  float: '<path d="M10.5 19H6a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v2.5"/><rect x="14" y="14" width="8" height="6" rx="1.8"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  trash: '<path d="M4 7h16M9.5 7V4h5v3M6.5 7l1 13h9l1-13"/>',
  send: '<path d="M12 20V5M5.5 11.5 12 5l6.5 6.5"/>',
  up: '<path d="M6 14.5 12 8.5l6 6"/>',
  check: '<path d="M5 12.5 10 17.5 19.5 7"/>',
} as const;

export type IconName = keyof typeof PATHS;

export function iconSvg(name: IconName, size = 24): string {
  return `<svg class="icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${PATHS[name]}</svg>`;
}

/** Swap an icon only when it changes; updates run on every store change. */
export function setIcon(el: HTMLElement, name: IconName, size?: number): void {
  if (el.dataset.icon === name) return;
  el.dataset.icon = name;
  el.innerHTML = iconSvg(name, size);
}
