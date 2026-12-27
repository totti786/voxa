import type { VoiceApp } from '../app.js';
import { openDialog } from './dialog.js';
import { h, setText } from './dom.js';
import { slider } from './fields.js';
import { applyColor } from './palette.js';

/** What you can do about one person: their volume for you and, for the owner, more. */
export function openPerson(app: VoiceApp, peerId: string): void {
  const find = () => app.store.getState().peers.find((p) => p.id === peerId);
  const person = find();
  if (!person) return;
  const name = person.display_name;

  const dialog = openDialog({ title: name, onClose: () => unsubscribe() });
  dialog.el.classList.add('person');
  applyColor(dialog.el, person.color);

  const volume = slider({
    label: 'Volume for you',
    min: 0,
    max: 200,
    step: 5,
    value: app.personVolume(name) * 100,
    format: (value) => (value === 0 ? 'Silent' : `${Math.round(value)}%`),
    onInput: (value) => {
      app.setPersonVolume(peerId, value / 100);
      labelSilence();
    },
  });
  const silence = h('button', { class: 'button', type: 'button' });
  const labelSilence = () => setText(silence, app.personVolume(name) === 0 ? 'Hear them again' : 'Silence for me');
  silence.onclick = () => {
    const next = app.personVolume(name) === 0 ? 1 : 0;
    app.setPersonVolume(peerId, next);
    volume.set(next * 100);
    labelSilence();
  };
  labelSilence();

  const muteAll = h('button', { class: 'button', type: 'button' });
  muteAll.onclick = () => app.forceMute(peerId, !find()?.force_muted);
  const remove = h('button', { class: 'button button-danger', type: 'button' }, 'Remove from room');
  const ownerActions = h('div', { class: 'dialog-actions' }, muteAll, remove);

  const main = [volume.el, h('div', { class: 'dialog-actions' }, silence), ownerActions];
  dialog.body.append(...main);

  remove.onclick = () => {
    dialog.setTitle(`Remove ${name}?`);
    const confirm = h('button', { class: 'button button-danger', type: 'button' }, 'Remove');
    const keep = h('button', { class: 'button', type: 'button' }, 'Cancel');
    confirm.onclick = () => {
      app.removePerson(peerId);
      dialog.close();
    };
    keep.onclick = () => {
      dialog.setTitle(name);
      dialog.body.replaceChildren(...main);
      remove.focus();
    };
    dialog.body.replaceChildren(
      h('p', {}, 'They leave the call now and can’t come back for 5 minutes.'),
      h('div', { class: 'dialog-actions' }, keep, confirm)
    );
    keep.focus();
  };

  const update = () => {
    const current = find();
    if (!current) {
      dialog.close();
      return;
    }
    ownerActions.hidden = !app.store.getState().localIsOwner;
    setText(muteAll, current.force_muted ? 'Let them speak' : 'Mute for everyone');
  };
  const unsubscribe = app.store.subscribe(update);
  update();
}
