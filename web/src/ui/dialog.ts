import { h } from './dom.js';
import { iconSvg } from './icons.js';

export interface Dialog {
  el: HTMLDialogElement;
  body: HTMLElement;
  setTitle(title: string): void;
  close(): void;
}

let titleId = 0;

/**
 * A dialog on desktop, a sheet on a phone. A flow with several steps swaps the
 * contents of `body` and keeps the same dialog open, so the page never flashes.
 */
export function openDialog(options: { title: string; class?: string; onClose?: () => void }): Dialog {
  const id = `dialog-title-${++titleId}`;
  const title = h('h2', { id, dir: 'auto' }, options.title);
  const closeButton = h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Close', innerHTML: iconSvg('close') });
  const body = h('div', { class: 'dialog-body' });
  const el = h(
    'dialog',
    { class: `dialog ${options.class ?? ''}`, 'aria-labelledby': id },
    h('div', { class: 'dialog-sheet' }, h('header', { class: 'dialog-head' }, title, closeButton), body)
  );

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    el.close?.();
    el.remove();
    options.onClose?.();
  };
  closeButton.onclick = close;
  el.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  el.addEventListener('close', close);
  // The sheet fills the dialog box, so a press on the dialog itself is outside it.
  el.addEventListener('pointerdown', (e) => {
    if (e.target === el) close();
  });

  document.body.append(el);
  if (typeof el.showModal === 'function') el.showModal();
  else el.setAttribute('open', '');
  return { el, body, setTitle: (text) => (title.textContent = text), close };
}
