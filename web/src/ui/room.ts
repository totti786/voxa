import { LONG_NOTICE_MS } from '../app.js';
import type { VoiceApp, AppState } from '../app.js';
import type { PeerInfo } from '../types.js';
import { roomLink, showRoomInAddress } from '../config.js';
import { isHiddenRoom, roomName } from '../hidden.js';
import { catchBack } from './back.js';
import { createChat } from './chat.js';
import { closeTopDialog, openDialog } from './dialog.js';
import { h, motionAllowed, setText } from './dom.js';
import { FloatingRoom, canFloat } from './float.js';
import { iconSvg, setIcon } from './icons.js';
import type { IconName } from './icons.js';
import { layoutMosaic } from './mosaic.js';
import { applyColor } from './palette.js';
import { VoicePanel } from './panel.js';
import type { Voice } from './panel.js';
import { openPerson } from './person.js';
import { openSettings } from './settings.js';
import { sheetsInUse } from './sheet.js';
import { createTalk } from './talk.js';
import type { Screen } from './app.js';

const SELF = 'self';
export const REACTIONS = ['👍', '❤️', '😂', '👏', '😮', '🔥'];

const WEIGHT: Record<Voice, number> = { talk: 1.75, quiet: 1, mute: 0.8 };
/** Keep the space for a moment after someone stops, so the room doesn't twitch between sentences. */
const LINGER_MS = 1400;
const WEAK_RTT_MS = 350;
const WEAK_LOSS = 0.08;

interface Member {
  id: string;
  name: string;
  color: number;
  voice: Voice;
  owner: boolean;
  forceMuted: boolean;
  away: boolean;
}

function peerVoice(peer: PeerInfo): Voice {
  if (peer.muted) return 'mute';
  return peer.speaking ? 'talk' : 'quiet';
}

function members(state: AppState): Member[] {
  const others = state.peers.map((peer) => ({
    id: peer.id,
    name: peer.display_name,
    color: peer.color ?? 0,
    voice: peerVoice(peer),
    owner: !!peer.is_owner,
    forceMuted: !!peer.force_muted,
    away: !!peer.away,
  }));
  // You go last, next to the controls.
  return [
    ...others,
    {
      id: SELF,
      name: state.prefs.name.trim(),
      color: state.prefs.color,
      voice: state.localMuted ? 'mute' : state.localSpeaking ? 'talk' : 'quiet',
      owner: state.localIsOwner,
      forceMuted: state.localForceMuted,
      away: false,
    },
  ];
}

const VOICE_WORDS: Record<Voice, string> = { talk: 'talking', quiet: 'listening', mute: 'muted' };

function describe(member: Member, pushToTalk: boolean): string {
  const facts = [member.away ? 'reconnecting' : VOICE_WORDS[member.voice], member.owner ? 'runs the room' : ''].filter(Boolean).join(', ');
  if (member.id !== SELF) return `${member.name}, ${facts}. Open volume and more`;
  const action = pushToTalk ? 'Hold to talk' : member.voice === 'mute' ? 'Unmute' : 'Mute';
  return `You, ${facts}. ${action}`;
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  if (parts[0] === 0) parts.shift();
  return parts.map((part, i) => (i === 0 ? String(part) : String(part).padStart(2, '0'))).join(':');
}

export function createRoom(app: VoiceApp): Screen {
  const listeners = new AbortController();
  const { signal } = listeners;

  // ── Top bar
  const title = h('h1', { dir: 'auto' });
  const people = h('span');
  const time = h('time', { class: 'room-time', 'aria-label': 'Time in the room' });
  const invite = h('button', { class: 'button', type: 'button', 'aria-label': 'Invite', title: 'Invite' });
  const settings = h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Settings', title: 'Settings', innerHTML: iconSvg('settings') });
  settings.onclick = () => openSettings(app);
  const float = h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Keep talking in other apps', title: 'Keep talking in other apps', 'aria-pressed': 'false', innerHTML: iconSvg('float') });
  const floating = canFloat() ? new FloatingRoom((open) => float.setAttribute('aria-pressed', String(open))) : null;
  float.hidden = !floating;
  float.onclick = async () => {
    if (!floating) return;
    if (floating.isOpen) {
      floating.close();
      return;
    }
    try {
      await floating.open();
      app.notify('While the small window is open and the screen is on, people hear you in other apps too.', LONG_NOTICE_MS);
    } catch {
      app.notify('Your browser won’t open the small window. Look for picture-in-picture in its settings.');
    }
  };
  const bar = h('header', { class: 'room-bar' }, h('div', { class: 'room-title' }, title, h('p', {}, people, time)), invite, float, settings);

  const inviteLabel = (icon: IconName, text: string) => (invite.innerHTML = `${iconSvg(icon, 20)}<span>${text}</span>`);
  inviteLabel('link', 'Invite');
  async function shareRoom(): Promise<void> {
    const { roomId } = app.store.getState();
    if (!roomId) return;
    const url = roomLink(roomId);
    const isTouch = window.matchMedia?.('(pointer: coarse)').matches;
    try {
      if (isTouch && navigator.share) {
        await navigator.share({ title: `Talk with me in ${roomName(roomId)}`, url });
        return;
      }
      await navigator.clipboard.writeText(url);
      inviteLabel('check', 'Link copied');
      setTimeout(() => inviteLabel('link', 'Invite'), 2500);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return; // They closed the share sheet.
      app.notify(`Send people this address: ${url}`);
    }
  }
  invite.onclick = () => void shareRoom();

  // ── Something needs attention
  const stripText = h('span');
  const stripButton = h('button', { class: 'button', type: 'button' });
  const strip = h('div', { class: 'room-strip', role: 'status', hidden: true }, stripText, stripButton);

  function updateStrip(state: AppState): void {
    const weak = state.quality && (state.quality.rttMs > WEAK_RTT_MS || state.quality.loss > WEAK_LOSS);
    const micProblems: Partial<Record<AppState['mic'], string>> = {
      denied: 'Voxa can’t use your microphone, so you’re only listening. Allow it in your browser’s site settings.',
      missing: 'No microphone found, so you’re only listening.',
      failed: 'Your microphone didn’t start, so you’re only listening. Another app may be using it.',
      lost: 'Your microphone was disconnected.',
    };
    let text = '';
    let action: [string, () => void] | null = null;
    if (state.reconnecting) text = 'Connection lost. Getting you back in…';
    else if (state.soundBlocked) [text, action] = ['Your browser is holding back the sound.', ['Turn on sound', () => app.wakeAudio()]];
    // Cut off by the phone, it is back within a moment of returning, and a notice says so then.
    else if (state.mic === 'held' && !app.microphone.cutOff) text = 'Your phone is using the microphone for something else. You’re back on when it’s done.';
    else if (micProblems[state.mic]) [text, action] = [micProblems[state.mic]!, ['Try again', () => app.setMute(false)]];
    else if (weak) text = 'Your connection is weak, so voices may break up.';
    strip.hidden = !text;
    setText(stripText, text);
    stripButton.hidden = !action;
    if (action) {
      setText(stripButton, action[0]);
      stripButton.onclick = action[1];
    }
  }

  // ── People
  const talk = createTalk(app);
  const mosaic = h('div', { class: 'mosaic' });
  const aloneText = h('p');
  const alone = h('div', { class: 'alone', hidden: true }, aloneText);
  const slots = new Map<string, { el: HTMLElement; panel: VoicePanel; voice: Voice; lingerUntil: number }>();
  let order: string[] = [];
  let lingerTimer: ReturnType<typeof setTimeout> | null = null;

  function layout(): void {
    const { clientWidth, clientHeight } = mosaic;
    const now = performance.now();
    const steady = !motionAllowed();
    let nextChange = Infinity;
    const tiles = order.map((id) => {
      const slot = slots.get(id)!;
      const lingering = slot.voice === 'quiet' && now < slot.lingerUntil;
      if (lingering) nextChange = Math.min(nextChange, slot.lingerUntil - now);
      return { id, weight: steady ? 1 : lingering ? WEIGHT.talk : WEIGHT[slot.voice] };
    });
    for (const [id, rect] of layoutMosaic(tiles, (clientWidth || 4) / (clientHeight || 3))) {
      const { style } = slots.get(id)!.el;
      style.left = `${rect.x}%`;
      style.top = `${rect.y}%`;
      style.width = `${rect.w}%`;
      style.height = `${rect.h}%`;
    }
    if (lingerTimer) clearTimeout(lingerTimer);
    if (nextChange < Infinity) lingerTimer = setTimeout(layout, nextChange + 20);
  }

  function addSlot(id: string): void {
    const panel = new VoicePanel();
    const el = h('div', { class: `slot${id === SELF ? ' slot-self' : ''}` }, panel.el);
    if (id === SELF) talk.wire(panel.el);
    else panel.el.onclick = () => openPerson(app, id);
    mosaic.append(el);
    slots.set(id, { el, panel, voice: 'quiet', lingerUntil: 0 });
  }

  function removeSlot(id: string): void {
    const slot = slots.get(id);
    if (!slot) return;
    slots.delete(id);
    slot.el.classList.add('leaving');
    slot.panel.el.disabled = true;
    setTimeout(() => {
      slot.panel.destroy();
      slot.el.remove();
    }, 260);
  }

  function updatePeople(state: AppState): void {
    const current = members(state);
    const ids = current.map((member) => member.id);
    let relayout = ids.join() !== order.join();
    order.filter((id) => !ids.includes(id)).forEach(removeSlot);
    for (const member of current) {
      if (!slots.has(member.id)) addSlot(member.id);
      const slot = slots.get(member.id)!;
      if (slot.voice !== member.voice) {
        if (slot.voice === 'talk') slot.lingerUntil = performance.now() + LINGER_MS;
        slot.voice = member.voice;
        relayout = true;
      }
      slot.panel.update({
        name: member.name,
        color: member.color,
        voice: member.voice,
        self: member.id === SELF,
        owner: member.owner,
        forceMuted: member.forceMuted,
        away: member.away,
        label: describe(member, state.prefs.pushToTalk),
      });
    }
    order = ids;
    floating?.show(current);
    alone.hidden = ids.length > 1 || state.reconnecting;
    alone.dataset.voice = slots.get(SELF)?.voice ?? 'quiet';
    if (relayout) layout();
  }

  // ── Controls
  const micIcon = h('span', { class: 'button-icon' });
  const micText = h('span');
  const mic = h('button', { class: 'dock-mic', type: 'button' }, micIcon, micText);
  talk.wire(mic);

  const dockButton = (icon: IconName, label: string, shortcut?: string) =>
    h('button', {
      class: 'dock-button',
      type: 'button',
      'aria-label': label,
      title: shortcut ? `${label} (${shortcut})` : label,
      innerHTML: iconSvg(icon),
    });
  const sound = dockButton('sound', 'Turn sound off', 'D');
  sound.onclick = () => app.setDeafen(!app.store.getState().deafened);

  const react = dockButton('smile', 'React');
  const tray = h(
    'div',
    { class: 'reaction-tray', role: 'group', 'aria-label': 'Reactions', hidden: true },
    ...REACTIONS.map((emoji) => {
      const button = h('button', { type: 'button', 'aria-label': `React with ${emoji}` }, emoji);
      button.onclick = () => app.react(emoji);
      return button;
    })
  );
  const setTray = (open: boolean) => {
    tray.hidden = !open;
    react.setAttribute('aria-expanded', String(open));
  };
  setTray(false);
  react.onclick = () => setTray(!!tray.hidden);
  document.addEventListener('pointerdown', (e) => {
    if (!tray.hidden && !tray.contains(e.target as Node) && !react.contains(e.target as Node)) setTray(false);
  }, { signal });

  const chatButton = dockButton('chat', 'Open chat', 'C');
  const badge = h('span', { class: 'badge', hidden: true });
  chatButton.append(badge);
  let unread = 0;
  const chat = createChat(app, (open) => {
    unread = 0;
    updateBadge();
    chatButton.setAttribute('aria-expanded', String(open));
    chatButton.setAttribute('aria-label', open ? 'Close chat' : 'Open chat');
    el.classList.toggle('chat-open', open);
    if (!open) chatButton.focus({ preventScroll: true });
  });
  chatButton.setAttribute('aria-expanded', 'false');
  chatButton.onclick = () => chat.setOpen(!chat.isOpen);
  function updateBadge(): void {
    badge.hidden = unread === 0;
    badge.textContent = unread > 9 ? '9+' : String(unread);
    if (unread) chatButton.setAttribute('aria-label', `Open chat, ${unread} new`);
  }

  const leave = dockButton('leave', 'Leave room');
  leave.classList.add('dock-leave');
  leave.onclick = () => app.leave();

  const dock = h('div', { class: 'dock', role: 'toolbar', 'aria-label': 'Call controls' }, h('div', { class: 'dock-talk' }, mic, talk.lock), sound, react, chatButton, leave, tray, talk.hint);

  function updateDock(state: AppState): void {
    const { pushToTalk } = state.prefs;
    const silent = state.localMuted || state.mic === 'denied' || state.mic === 'missing';
    applyColor(mic, state.prefs.color);
    mic.dataset.voice = silent ? 'mute' : state.pttActive || state.localSpeaking ? 'talk' : 'quiet';
    setIcon(micIcon, state.localForceMuted || state.pttLocked ? 'lock' : silent ? 'micOff' : 'mic');
    const holdText = state.pttLocked ? 'Tap to stop' : state.pttActive ? 'Talking' : 'Hold to talk';
    const text = state.localForceMuted ? 'Muted by owner' : pushToTalk ? holdText : silent ? 'Muted' : 'Mic on';
    setText(micText, text);
    mic.title = pushToTalk ? 'Hold to talk (P)' : silent ? 'Unmute (M)' : 'Mute (M)';
    mic.setAttribute('aria-label', pushToTalk ? (state.pttLocked ? 'Stop talking' : 'Hold to talk') : silent ? 'Unmute' : 'Mute');
    dock.classList.toggle('hold-to-talk', pushToTalk);
    mic.classList.toggle('on-air', state.pttActive);
    talk.update(state);

    setIcon(sound, state.deafened ? 'soundOff' : 'sound');
    sound.classList.toggle('on', state.deafened);
    sound.setAttribute('aria-label', state.deafened ? 'Turn sound on' : 'Turn sound off');
    sound.title = `${state.deafened ? 'Turn sound on' : 'Turn sound off'} (D)`;
  }

  const stage = h('div', { class: 'room-stage' }, h('div', { class: 'mosaic-wrap' }, mosaic, alone), chat.el);
  // On a phone the chat lies over the room, so a tap beside it puts it away.
  stage.addEventListener('click', (e) => {
    if (!chat.isOpen || !sheetsInUse() || chat.el.contains(e.target as Node)) return;
    e.stopPropagation();
    chat.setOpen(false);
  }, { capture: true });
  const el = h('main', { class: 'room' }, bar, strip, stage, dock);

  // ── Keyboard
  const typing = () => {
    const active = document.activeElement as HTMLElement | null;
    return !!active?.closest?.('input, textarea, select, [contenteditable]') || !!document.querySelector('dialog[open]');
  };
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || typing()) return;
    const state = app.store.getState();
    switch (e.key.toLowerCase()) {
      case 'm':
        app.setMute(!state.localMuted);
        break;
      case 'd':
        app.setDeafen(!state.deafened);
        break;
      case 'c':
        e.preventDefault(); // Or the letter lands in the box that is about to open.
        chat.setOpen(!chat.isOpen);
        break;
      case 'p':
        if (state.prefs.pushToTalk || state.localMuted) talk.press();
        else app.notify('Your microphone is already on. To talk only while you hold a key, turn on Hold to talk in Settings.');
        break;
      case ' ':
        // On a button, space presses that button.
        if (document.activeElement && document.activeElement !== document.body) return;
        e.preventDefault();
        talk.press();
        break;
      case 'escape':
        setTray(false);
        break;
    }
  }, { signal });
  document.addEventListener('keyup', (e) => {
    if (e.key === ' ' || e.key.toLowerCase() === 'p') talk.release();
  }, { signal });

  // ── Going back
  const stopCatching = catchBack(() => {
    showRoomInAddress(app.store.getState().roomId);
    if (closeTopDialog()) return;
    if (!tray.hidden) setTray(false);
    else if (chat.isOpen) chat.setOpen(false);
    else askToLeave();
  });
  function askToLeave(): void {
    const dialog = openDialog({ title: `Leave ${roomName(app.store.getState().roomId ?? '')}?` });
    const go = h('button', { class: 'button button-danger', type: 'button' }, 'Leave');
    const stay = h('button', { class: 'button', type: 'button' }, 'Stay');
    go.onclick = () => {
      dialog.close();
      app.leave();
    };
    stay.onclick = dialog.close;
    dialog.body.append(h('div', { class: 'dialog-actions' }, stay, go));
  }

  // ── Drawing
  const stopEvents = app.onEvent((event) => {
    if (event.type === 'problem') return;
    const panel = slots.get(event.peerId)?.panel;
    if (event.type === 'reaction') {
      panel?.react(event.emoji);
      return;
    }
    if (chat.isOpen) return;
    panel?.say(event.text);
    if (event.peerId === SELF) return;
    unread += 1;
    updateBadge();
  });

  let frame = requestAnimationFrame(function animate(now) {
    for (const [id, slot] of slots) slot.panel.fan.tick(app.voiceLevel(id), now);
    // Proof under your thumb that you are being heard.
    if (app.store.getState().pttActive) mic.style.setProperty('--level', app.voiceLevel(SELF).toFixed(2));
    frame = requestAnimationFrame(animate);
  });
  const clock = setInterval(tickClock, 1000);
  function tickClock(): void {
    const { joinedAt } = app.store.getState();
    setText(time, joinedAt ? formatElapsed(Date.now() - joinedAt) : '');
  }

  const resizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(layout);
  resizes?.observe(mosaic);

  let shownRoom: string | null = null;
  function update(state: AppState): void {
    if (state.phase !== 'room') return; // Left, and the lobby is on its way in.
    const hidden = isHiddenRoom(state.roomId ?? '');
    if (state.roomId !== shownRoom) {
      shownRoom = state.roomId;
      setText(title, roomName(state.roomId ?? ''));
      setText(aloneText, hidden ? 'You’re the only one here. People get in with the link.' : 'You’re the only one here.');
      showRoomInAddress(state.roomId);
    }
    const count = state.peers.length + 1;
    setText(people, `${count === 1 ? '1 person' : `${count} people`}${hidden ? ', hidden room' : ''}`);
    document.title = `${roomName(state.roomId ?? '')} (${count}) | Voxa`;
    el.classList.toggle('reconnecting', state.reconnecting);
    updateStrip(state);
    updatePeople(state);
    updateDock(state);
    chat.update(state);
  }
  tickClock();

  return {
    el,
    update,
    refit: () => slots.forEach(({ panel }) => panel.refit()),
    destroy() {
      listeners.abort();
      floating?.close();
      talk.destroy();
      stopEvents();
      cancelAnimationFrame(frame);
      clearInterval(clock);
      if (lingerTimer) clearTimeout(lingerTimer);
      resizes?.disconnect();
      slots.forEach(({ panel }) => panel.destroy());
      showRoomInAddress(null);
      stopCatching(() => showRoomInAddress(null));
      document.title = 'Voxa';
    },
  };
}
