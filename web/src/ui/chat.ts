import type { VoiceApp, AppState } from '../app.js';
import type { ChatEntry, MessageEntry } from '../types.js';
import { h } from './dom.js';
import { iconSvg } from './icons.js';
import { pullToClose } from './sheet.js';
import { personColor } from './palette.js';

const GROUP_WITHIN_MS = 3 * 60_000;
const LINK = /https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;

export function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** Message text with web addresses made clickable. Everything else stays text. */
export function linkify(text: string): Node[] {
  const nodes: Node[] = [];
  let end = 0;
  for (const match of text.matchAll(LINK)) {
    nodes.push(document.createTextNode(text.slice(end, match.index)));
    nodes.push(h('a', { href: match[0], target: '_blank', rel: 'noopener noreferrer' }, match[0]));
    end = match.index + match[0].length;
  }
  nodes.push(document.createTextNode(text.slice(end)));
  return nodes.filter((node) => node.textContent);
}

function continuesGroup(entry: ChatEntry, before: MessageEntry | undefined): boolean {
  return (
    before?.type === 'chat' &&
    before.peerId === entry.peerId &&
    before.name === entry.name &&
    entry.timestamp - before.timestamp < GROUP_WITHIN_MS
  );
}

function renderEntry(entry: MessageEntry, before: MessageEntry | undefined): HTMLElement {
  if (entry.type === 'system') return h('li', { class: 'chat-event', dir: 'auto' }, entry.text);
  const grouped = continuesGroup(entry, before);
  const bubble = h('p', { class: 'chat-bubble', dir: 'auto' }, ...linkify(entry.text));
  const li = h(
    'li',
    { class: `chat-message${entry.mine ? ' mine' : ''}${grouped ? ' grouped' : ''}` },
    grouped
      ? null
      : h(
          'div',
          { class: 'chat-author' },
          h('span', { dir: 'auto' }, entry.mine ? 'You' : entry.name),
          h('time', { dateTime: new Date(entry.timestamp).toISOString() }, formatTime(entry.timestamp))
        ),
    bubble,
    entry.failed ? h('div', { class: 'chat-failed' }, 'Not sent') : null
  );
  const color = personColor(entry.color);
  bubble.style.setProperty('--bubble', entry.mine ? color.talk : color.quiet);
  return li;
}

export interface Chat {
  el: HTMLElement;
  readonly isOpen: boolean;
  setOpen(open: boolean): void;
  update(state: AppState): void;
}

/** The chat column: beside the room on a wide screen, a sheet over it on a phone. */
export function createChat(app: VoiceApp, onToggle: (open: boolean) => void): Chat {
  const list = h('ul', { class: 'chat-list', role: 'log', 'aria-label': 'Messages', tabIndex: 0 });
  const empty = h('p', { class: 'chat-empty' }, 'Messages here last as long as you stay in the room.');
  const input = h('textarea', {
    rows: 1,
    maxLength: 500,
    placeholder: 'Message the room',
    'aria-label': 'Message the room',
    dir: 'auto',
    enterKeyHint: 'send',
  });
  const send = h('button', { class: 'chat-send', type: 'submit', 'aria-label': 'Send', disabled: true, innerHTML: iconSvg('send') });
  const form = h('form', { class: 'chat-form' }, input, send);
  const close = h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Close chat', innerHTML: iconSvg('close') });
  const head = h('header', {}, h('h2', {}, 'Chat'), close);
  const el = h('aside', { class: 'chat', 'aria-label': 'Chat', hidden: true }, head, empty, list, form);

  const grow = () => {
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
    send.disabled = !input.value.trim();
  };
  const submit = () => {
    app.sendChat(input.value);
    input.value = '';
    grow();
  };
  input.oninput = grow;
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    submit();
    input.focus();
  };
  el.onkeydown = (e) => {
    if (e.key === 'Escape') setOpen(false);
  };
  close.onclick = () => setOpen(false);
  pullToClose(el, head, () => setOpen(false));

  let shown: MessageEntry[] = [];
  let open = false;

  const scrollToEnd = () => (list.scrollTop = list.scrollHeight);

  function setOpen(next: boolean): void {
    if (next === open) return;
    open = next;
    el.hidden = !open;
    if (open) {
      scrollToEnd();
      input.focus({ preventScroll: true });
    }
    onToggle(open);
  }

  function update(state: AppState): void {
    if (state.messages === shown) return;
    const nearEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    const added = state.messages.slice(shown.length);
    const appended = shown.length > 0 && shown.every((entry, i) => state.messages[i] === entry);
    if (appended) {
      added.forEach((entry, i) => list.append(renderEntry(entry, state.messages[shown.length + i - 1])));
    } else {
      list.replaceChildren(...state.messages.map((entry, i) => renderEntry(entry, state.messages[i - 1])));
    }
    shown = state.messages;
    empty.hidden = shown.length > 0;
    const last = shown[shown.length - 1];
    if (nearEnd || (last?.type === 'chat' && last.mine)) scrollToEnd();
  }

  return {
    el,
    get isOpen() {
      return open;
    },
    setOpen,
    update,
  };
}
