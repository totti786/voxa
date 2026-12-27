/**
 * The eight colours a person can have. Each comes in three clear steps, so the
 * room can be read from across a table: talking is bright, listening is deep
 * and muted is nearly dark. Text is ink on `talk` and white on the other two;
 * every pairing is at least 6.5:1.
 */
export interface PersonColor {
  name: string;
  talk: string;
  talkFan: string;
  quiet: string;
  quietFan: string;
  mute: string;
  muteFan: string;
}

export const PALETTE: readonly PersonColor[] = [
  { name: 'Coral', talk: '#fe8c7a', talkFan: '#ffcdc4', quiet: '#9e2e21', quietFan: '#b94739', mute: '#3d1b16', muteFan: '#502922' },
  { name: 'Marigold', talk: '#ffb348', talkFan: '#ffebd3', quiet: '#8c4a00', quietFan: '#ad6006', mute: '#3b1f02', muteFan: '#4e2e0e' },
  { name: 'Lime', talk: '#b6dd30', talkFan: '#ecfec2', quiet: '#506400', quietFan: '#657d04', mute: '#222a08', muteFan: '#303a14' },
  { name: 'Mint', talk: '#06e3a3', talkFan: '#b9fddd', quiet: '#016c4b', quietFan: '#05865f', mute: '#032f1f', muteFan: '#103f2d' },
  { name: 'Sky', talk: '#2fc8fe', talkFan: '#bbe9ff', quiet: '#006483', quietFan: '#067da2', mute: '#002b3b', muteFan: '#073b4d' },
  { name: 'Iris', talk: '#97a1fe', talkFan: '#cad1ff', quiet: '#4a4cac', quietFan: '#5f64c7', mute: '#202341', muteFan: '#2e3254' },
  { name: 'Orchid', talk: '#e38bfe', talkFan: '#f3cffe', quiet: '#7c3990', quietFan: '#9550a9', mute: '#311d38', muteFan: '#422b49' },
  { name: 'Rose', talk: '#ff8aad', talkFan: '#fed0db', quiet: '#992a54', quietFan: '#b4446b', mute: '#3c1a24', muteFan: '#4e2733' },
];

export const PALETTE_SIZE = PALETTE.length;

export function personColor(index: number | undefined): PersonColor {
  return PALETTE[index ?? 0] ?? PALETTE[0];
}

/** Hand a colour to CSS as custom properties; `data-voice` picks the step. */
export function applyColor(el: HTMLElement, index: number | undefined): void {
  const color = personColor(index);
  el.style.setProperty('--talk', color.talk);
  el.style.setProperty('--talk-fan', color.talkFan);
  el.style.setProperty('--quiet', color.quiet);
  el.style.setProperty('--quiet-fan', color.quietFan);
  el.style.setProperty('--mute', color.mute);
  el.style.setProperty('--mute-fan', color.muteFan);
}
