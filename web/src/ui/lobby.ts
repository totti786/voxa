import type { VoiceApp, AppState, JoinError } from '../app.js';
import type { RoomSummary } from '../types.js';
import { invitedRoom, showRoomInAddress } from '../config.js';
import { MAX_ROOM_NAME, hiddenRoomId, isHiddenRoom, roomName } from '../hidden.js';
import { openDialog } from './dialog.js';
import type { Dialog } from './dialog.js';
import { h, motionAllowed, setText } from './dom.js';
import { VoiceFan } from './fan.js';
import { toggle } from './fields.js';
import { iconSvg, setIcon } from './icons.js';
import { applyColor, PALETTE, personColor } from './palette.js';
import { fitName } from './panel.js';
import { openSettings } from './settings.js';
import type { Screen } from './app.js';

const MAX_ROOM_SIZE = 10;
const NAME_PLACEHOLDER = 'Your name';

function peopleText(room: RoomSummary): string {
  if (room.peerCount === 0) return 'Empty';
  if (room.peerCount >= room.maxUsers) return 'Full';
  return room.peerCount === 1 ? '1 person' : `${room.peerCount} people`;
}

export function createLobby(app: VoiceApp): Screen {
  // ── You
  const fan = new VoiceFan();
  const nameInput = h('input', {
    class: 'me-name panel-name',
    maxLength: 32,
    placeholder: NAME_PLACEHOLDER,
    autocomplete: 'nickname',
    'aria-label': 'Your name',
    'aria-describedby': 'name-hint',
    spellcheck: false,
    dir: 'auto',
    enterKeyHint: 'done',
  });
  nameInput.value = app.store.getState().prefs.name;
  const nameHint = h('p', { class: 'me-hint', id: 'name-hint', role: 'alert' });
  const swatches = h(
    'div',
    { class: 'swatches', role: 'radiogroup', 'aria-label': 'Your colour' },
    ...PALETTE.map((color, index) => {
      const input = h('input', { type: 'radio', name: 'color', value: String(index), 'aria-label': color.name });
      input.onchange = () => app.setPrefs({ color: index });
      const swatch = h('label', { class: 'swatch', title: color.name }, input, h('span', { innerHTML: iconSvg('check', 20) }));
      swatch.style.setProperty('--swatch', color.talk);
      return swatch;
    })
  );
  const micIcon = h('span', { class: 'button-icon' });
  const micText = h('span');
  const micButton = h('button', { class: 'me-button', type: 'button' }, micIcon, micText);
  const settingsButton = h('button', { class: 'me-button me-settings', type: 'button', 'aria-label': 'Settings', title: 'Settings', innerHTML: iconSvg('settings', 22) });
  settingsButton.onclick = () => openSettings(app);

  const me = h(
    'section',
    { class: 'me', 'aria-label': 'You' },
    h('header', { class: 'me-head' }, h('p', { class: 'wordmark' }, 'Voxa'), settingsButton),
    h('div', { class: 'me-foot' }, nameInput, nameHint, h('div', { class: 'me-row' }, swatches, micButton))
  );
  me.prepend(fan.el);

  // Typing your name nudges the shape, as if you were saying it.
  let impulse = 0;
  const fit = () => fitName(nameInput, nameInput.value || NAME_PLACEHOLDER);
  nameInput.oninput = () => {
    app.setPrefs({ name: nameInput.value });
    nameHint.textContent = '';
    fit();
    impulse = 0.35;
    wake();
  };
  nameInput.onkeydown = (e) => {
    if (e.key === 'Enter') nameInput.blur();
  };
  micButton.onclick = () => {
    if (app.store.getState().mic === 'live') app.stopMicrophoneCheck();
    else void app.startMicrophone();
  };

  // ── Rooms
  const newRoom = h('button', { class: 'button button-strong', type: 'button', innerHTML: `${iconSvg('plus', 20)}<span>New room</span>` });
  const alert = h('p', { class: 'lobby-alert', role: 'alert', hidden: true });
  const list = h('ul', { class: 'room-list' });
  const status = h('div', { class: 'room-list-status' });
  const updateButton = h('button', { class: 'button', type: 'button' }, 'Reload');
  updateButton.onclick = () => app.store.getState().applyUpdate?.();
  const updateStrip = h('div', { class: 'update-strip', hidden: true }, h('span', {}, 'A new version of Voxa is ready.'), updateButton);
  const rooms = h(
    'section',
    { class: 'rooms', 'aria-labelledby': 'rooms-title' },
    h('header', { class: 'rooms-head' }, h('h1', { id: 'rooms-title' }, 'Rooms'), newRoom),
    alert,
    list,
    status,
    updateStrip
  );

  const invited = invitedRoom();
  const rows = new Map<string, ReturnType<typeof createRow>>();
  let passwordDialog: { roomId: string; dialog: Dialog; showError(text: string): void; setBusy(busy: boolean): void } | null = null;
  let newRoomDialog: Dialog | null = null;

  function needsName(): boolean {
    if (app.store.getState().prefs.name.trim()) return false;
    nameHint.textContent = 'Add your name first, so people know who joined.';
    nameInput.focus();
    return true;
  }

  function enter(room: RoomSummary): void {
    if (needsName()) return;
    if (room.hasPassword) askPassword(room.id);
    else app.join(room.id);
  }

  function askPassword(roomId: string): void {
    if (passwordDialog) return;
    const input = h('input', { type: 'password', autocomplete: 'current-password', 'aria-label': 'Password', placeholder: 'Password', maxLength: 128 });
    const problem = h('p', { class: 'field-error', role: 'alert' });
    const submit = h('button', { class: 'button button-strong', type: 'submit' }, 'Join');
    const form = h('form', { class: 'dialog-form' }, input, problem, submit);
    form.onsubmit = (e) => {
      e.preventDefault();
      if (!input.value) {
        problem.textContent = 'Type the password first.';
        input.focus();
        return;
      }
      problem.textContent = '';
      app.join(roomId, input.value);
    };
    const dialog = openDialog({
      title: roomName(roomId),
      onClose: () => {
        passwordDialog = null;
        if (app.store.getState().phase === 'joining') app.leave();
      },
    });
    dialog.body.append(form);
    passwordDialog = {
      roomId,
      dialog,
      showError: (text) => {
        problem.textContent = text;
        input.select();
      },
      setBusy: (busy) => {
        submit.disabled = busy;
        setText(submit, busy ? 'Joining…' : 'Join');
      },
    };
    input.focus();
  }

  function openNewRoom(): void {
    if (needsName()) return;
    let size = MAX_ROOM_SIZE;
    const name = h('input', { maxLength: MAX_ROOM_NAME, placeholder: 'Movie night', dir: 'auto', autocomplete: 'off' });
    const password = h('input', { type: 'password', autocomplete: 'new-password', maxLength: 128, placeholder: 'Leave empty for an open room' });
    const count = h('output', {}, String(size));
    const step = (icon: 'minus' | 'plus', by: number, label: string) => {
      const button = h('button', { class: 'icon-button', type: 'button', 'aria-label': label, innerHTML: iconSvg(icon) });
      button.onclick = () => {
        size = Math.max(2, Math.min(MAX_ROOM_SIZE, size + by));
        count.textContent = String(size);
        fewer.disabled = size === 2;
        more.disabled = size === MAX_ROOM_SIZE;
      };
      return button;
    };
    const fewer = step('minus', -1, 'Fewer people');
    const more = step('plus', 1, 'More people');
    more.disabled = true;
    let hidden = false;
    const hide = toggle({
      label: 'Hidden room',
      hint: 'Not in the list. People get in with its link.',
      value: hidden,
      onChange: (on) => (hidden = on),
    });
    const problem = h('p', { class: 'field-error', role: 'alert' });
    const submit = h('button', { class: 'button button-strong', type: 'submit' }, 'Make room and join');
    const form = h(
      'form',
      { class: 'dialog-form' },
      h('label', {}, h('span', {}, 'Name'), name),
      h('label', {}, h('span', {}, 'Password'), password),
      h('div', { class: 'stepper', role: 'group', 'aria-label': 'People allowed in the room' }, h('span', {}, 'People allowed'), fewer, count, more),
      hide,
      problem,
      submit
    );
    form.onsubmit = async (e) => {
      e.preventDefault();
      const wanted = name.value.trim();
      if (!wanted) {
        problem.textContent = 'Give the room a name first.';
        name.focus();
        return;
      }
      problem.textContent = '';
      submit.disabled = true;
      const roomId = hidden ? hiddenRoomId(wanted) : wanted;
      const error = await app.createRoom(roomId, password.value, size);
      submit.disabled = false;
      if (error) {
        problem.textContent = error;
        return;
      }
      submit.disabled = true;
      setText(submit, 'Joining…');
      app.join(roomId, password.value || undefined);
    };
    newRoomDialog = openDialog({ title: 'New room', onClose: () => (newRoomDialog = null) });
    newRoomDialog.body.append(form);
    name.focus();
  }
  newRoom.onclick = openNewRoom;

  function createRow(first: RoomSummary) {
    let room = first;
    const label = roomName(room.id);
    const hidden = isHiddenRoom(room.id);
    const flag = h('span', { class: 'room-flag', 'aria-hidden': 'true' });
    const name = h('span', { class: 'room-name', dir: 'auto' }, label);
    const meta = h('span', { class: 'room-meta' });
    const lock = h('span', { class: 'room-lock', title: 'Needs a password', innerHTML: iconSvg('lock', 20) });
    const unseen = h('span', { class: 'room-lock', title: 'Hidden, only people with the link can find it', hidden: !hidden, innerHTML: iconSvg('hidden', 20) });
    const join = h('button', { class: 'room-join', type: 'button' }, flag, name, unseen, lock, meta);
    join.onclick = () => enter(room);
    const remove = h('button', { class: 'room-remove icon-button', type: 'button', 'aria-label': `Remove ${label}`, title: 'Remove room', innerHTML: iconSvg('trash', 20) });
    const el = h('li', { class: 'room-row' }, join, remove);

    // Someone else's hidden room is only ours to take off our own list.
    const forgets = () => hidden && !app.madeRoom(room.id);
    remove.onclick = () => {
      if (forgets()) {
        app.forgetRoom(room.id);
        return;
      }
      const yes = h('button', { class: 'button button-danger', type: 'button' }, 'Remove');
      const no = h('button', { class: 'button', type: 'button' }, 'Cancel');
      const ask = h('div', { class: 'room-confirm' }, h('span', { dir: 'auto' }, `Remove ${label}?`), no, yes);
      const back = () => {
        ask.replaceWith(join, remove);
        remove.focus();
      };
      no.onclick = back;
      yes.onclick = async () => {
        yes.disabled = no.disabled = true;
        const error = await app.removeRoom(room.id);
        if (!error) return;
        back();
        app.notify(error);
      };
      join.remove();
      remove.replaceWith(ask);
      no.focus();
    };

    const update = (next: RoomSummary, state: AppState) => {
      room = next;
      const busy = state.phase === 'joining' && state.roomId === room.id;
      const colors = room.colors ?? Array<number>(room.peerCount).fill(5);
      const key = colors.join();
      if (flag.dataset.key !== key) {
        flag.dataset.key = key;
        flag.replaceChildren(
          ...colors.map((color) => {
            const stripe = h('i');
            stripe.style.background = personColor(color).quiet;
            return stripe;
          })
        );
      }
      el.classList.toggle('occupied', colors.length > 0);
      el.classList.toggle('busy', busy);
      lock.hidden = !room.hasPassword;
      setText(meta, busy ? 'Joining…' : room.id === invited && room.peerCount === 0 ? 'You’re invited' : peopleText(room));
      join.disabled = state.phase === 'joining';
      join.setAttribute('aria-label', `Join ${label}, ${hidden ? 'hidden, ' : ''}${peopleText(room).toLowerCase()}${room.hasPassword ? ', needs a password' : ''}`);
      if (forgets()) {
        remove.hidden = !state.prefs.hiddenRooms.includes(room.id);
        remove.title = 'Take off my list';
        remove.setAttribute('aria-label', `Take ${label} off my list`);
      } else {
        remove.hidden = room.peerCount > 0 || !(room.unclaimed || app.madeRoom(room.id));
      }
    };
    return { el, update };
  }

  /** Busy rooms first, and the one you were invited to above everything. */
  function sortedRooms(state: AppState): RoomSummary[] {
    const all = [...state.rooms];
    if (invited && !all.some((room) => room.id === invited)) {
      all.push({ id: invited, peerCount: 0, hasPassword: false, maxUsers: MAX_ROOM_SIZE, colors: [] });
    }
    return all.sort(
      (a, b) => Number(b.id === invited) - Number(a.id === invited) || b.peerCount - a.peerCount || a.id.localeCompare(b.id)
    );
  }

  function updateRooms(state: AppState): void {
    const sorted = sortedRooms(state);
    const seen = new Set(sorted.map((room) => room.id));
    for (const [id, row] of rows) {
      if (seen.has(id)) continue;
      row.el.remove();
      rows.delete(id);
    }
    sorted.forEach((room, index) => {
      let row = rows.get(room.id);
      if (!row) {
        row = createRow(room);
        rows.set(room.id, row);
      }
      row.update(room, state);
      // Move a row only when it has to move, so it keeps focus while polling.
      if (list.children[index] !== row.el) list.insertBefore(row.el, list.children[index] ?? null);
    });

    status.hidden = sorted.length > 0 && !state.roomsError;
    status.classList.toggle('compact', sorted.length > 0);
    if (state.roomsError) setText(status, 'The server is not answering. Voxa keeps trying.');
    else setText(status, state.roomsLoaded ? 'No rooms yet. Make one, then send its link to your friends.' : 'Looking for rooms…');
  }

  let shownError: JoinError | null = null;
  function updateJoinError(state: AppState): void {
    if (state.joinError === shownError) return;
    shownError = state.joinError;
    alert.hidden = true;
    if (!shownError) return;
    if (shownError.code === 'wrong_password') {
      if (passwordDialog) passwordDialog.showError(shownError.text);
      else askPassword(shownError.roomId);
      return;
    }
    passwordDialog?.dialog.close();
    newRoomDialog?.close();
    alert.textContent = shownError.text;
    alert.hidden = false;
  }

  const micLabels: Partial<Record<AppState['mic'], string>> = {
    starting: 'Starting…',
    live: 'Stop checking',
    denied: 'Microphone blocked',
    missing: 'No microphone',
    failed: 'Try microphone again',
  };

  function update(state: AppState): void {
    if (state.phase === 'room') return; // Joined, and the room is on its way in.
    applyColor(me, state.prefs.color);
    (swatches.querySelectorAll('input')[state.prefs.color] as HTMLInputElement).checked = true;
    const live = state.mic === 'live';
    me.dataset.voice = live ? 'talk' : 'quiet';
    setIcon(micIcon, state.mic === 'denied' || state.mic === 'missing' ? 'micOff' : 'mic', 20);
    setText(micText, micLabels[state.mic] ?? 'Check microphone');
    updateRooms(state);
    updateJoinError(state);
    passwordDialog?.setBusy(state.phase === 'joining');
    updateStrip.hidden = !state.applyUpdate;
    if (live) wake();
  }

  // ── The voice shape. It opens once as a greeting, then follows the microphone.
  let frame = 0;
  let greetingUntil = motionAllowed() ? performance.now() + 500 : 0;
  function animate(now: number): void {
    const { mic } = app.store.getState();
    const level = Math.max(mic === 'live' ? app.voiceLevel('self') : 0, impulse, now < greetingUntil ? 0.9 : 0);
    impulse = Math.max(0, impulse - 0.03);
    const moving = fan.tick(level, now);
    frame = moving || mic === 'live' || now < greetingUntil ? requestAnimationFrame(animate) : 0;
  }
  function wake(): void {
    if (!frame) frame = requestAnimationFrame(animate);
  }
  wake();

  const el = h('main', { class: 'lobby' }, me, rooms);
  fit();
  if (!invited) showRoomInAddress(null);
  app.startRoomPolling();

  return {
    el,
    update,
    refit: fit,
    destroy() {
      cancelAnimationFrame(frame);
      greetingUntil = 0;
      passwordDialog?.dialog.close();
      newRoomDialog?.close();
    },
  };
}
