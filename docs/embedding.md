# Voxa in your own app

Give your app voice rooms without running any of it yourself. One script adds
`Voxa` to your page and nothing else: no styles, no key handlers, and no sound
or microphone prompt until you ask for them. You draw everything; Voxa carries
the voices.

- Up to 16 people in a room. Rooms are private: only people your app lets in can
  join, and they never show up in Voxa's own list.
- Your app decides who is who. Nobody can pass for another player or for the host.
- A reload, a dropped line or a change of network doesn't cost anyone their place.

## A whole page

The first tab opens a room and shows a link; open it in another tab to join.

```html
<!doctype html>
<meta charset="utf-8">
<title>Table 5</title>
<ul id="people"></ul>
<button id="talk">Join voice</button> <button id="mute">Mute</button>
<p><a id="link" hidden>Link for the next player</a> <voxa-badge></voxa-badge></p>
<script src="https://voxa.example.com/embed/v1/voxa.js"></script>
<script>
  const invite = new URLSearchParams(location.hash.slice(1));
  let v;

  if (invite.has('ticket')) {
    v = Voxa.connect({ room: invite.get('room'), ticket: invite.get('ticket'), user: 2, name: 'Lina' });
  } else {
    // The host. Keeping the secret means a reload brings them back as the host.
    const secret = sessionStorage.secret ??= Voxa.newSecret();
    v = Voxa.connect({ secret, user: 1, name: 'Omar' });
    Promise.all([Voxa.roomFor(secret), Voxa.ticket(secret, 2)]).then(([room, ticket]) => {
      link.href = '#' + new URLSearchParams({ room, ticket });
      link.target = '_blank';
      link.hidden = false;
    });
  }

  v.on('change', (state) => {
    talk.textContent = state.inVoice ? 'Leave voice' : 'Join voice';
    mute.textContent = state.muted ? 'Unmute' : 'Mute';
    people.replaceChildren(...state.people.map((p) => {
      const li = document.createElement('li');
      li.textContent = p.name + (!p.inVoice ? '' : p.muted ? ' (muted)' : p.speaking ? ' (talking)' : ' (in voice)');
      return li;
    }));
    if (state.error) people.textContent = 'Not connected: ' + state.error;
  });
  talk.onclick = () => (v.state.inVoice ? v.stopVoice() : v.startVoice());
  mute.onclick = () => v.setMuted(!v.state.muted);
</script>
```

## Who gets in

One person's device is the host. It makes a **secret**, once per room, and keeps
it. From the secret come the room's name and a **ticket** for each of the others:

```js
const secret = Voxa.newSecret();              // host only, never sent to anyone
const room   = await Voxa.roomFor(secret);    // the same for everyone
const ticket = await Voxa.ticket(secret, 7);  // for user 7 alone
```

Send `room` and `ticket` to that one person over whatever your app already uses.
The host connects with the secret, everyone else with their ticket:

```js
Voxa.connect({ secret, user: 0, name: 'Omar' });
Voxa.connect({ room, ticket, user: 7, name: 'Lina' });
```

- `user` is your own name for someone: a player number, an account id. Use the
  same one every time. If the same user connects from a second page, that page
  takes over and the first closes with `replaced`.
- Anyone who has the secret is the host. Keep it out of links and messages. Store
  it if the host should still be the host after a reload.
- If the host isn't there yet, the others wait up to a minute for the room to open.
- When the host leaves, the call goes on, and nobody else becomes the host. An
  empty room is kept for 10 minutes, with its mutes and removals.

If your app has a server, it can hold the secrets instead and hand out tickets:
base64url of HMAC-SHA256 with the secret as key and the user as text.

## The connection

`Voxa.connect(options)` returns right away. Options: `user`, `name`, and either
`secret` or `room` and `ticket`. Optional: `title`, what the lock screen calls
the call (your page's title otherwise), and `hostChat`, see Chat. Phones list the
call there as long as it lasts, because that is what keeps it going while the
page is out of sight. Computers don't list it.

On Android, browsers lose the microphone as soon as the page is out of sight.
People still hear the others, `mic` becomes `held`, and it comes back with the
page.

| Call | What it does |
|---|---|
| `startVoice()` | Join the voices. **Call it from a tap**; it asks for the microphone. If that is refused, they still hear the others. Right after `connect()` is fine, there's no need to wait. |
| `stopVoice()` | Leave the voices and let go of the microphone. The connection stays. |
| `setMuted(bool)` | My own microphone. Mute before `startVoice()` to come in muted. |
| `setDeafened(bool)` | Stop hearing the others. |
| `setVolume(user, 0…2)` | How loud someone is, for me. 1 is as they are. |
| `level(user)` | How loud their voice is right now, 0 to 1. Works for myself too. Cheap enough for every frame. |
| `muteFor(user, bool)` | Host only. Mutes them for everybody, on the server; a reload doesn't undo it. |
| `remove(user)` | Host only. Puts them out for good; their ticket stops working. |
| `leave()` | Hang up and let go of everything. Call `connect()` again for another room. |
| `state` | The latest state, below. |
| `on(event, fn)` | Listen to `change`, `message` or `problem`. Returns a function that stops listening. |

`change` comes with the whole new state whenever any of it changes:

| Field | |
|---|---|
| `status` | `connecting`, `connected`, `reconnecting` or `closed` |
| `error` | Why it is closed, below. `null` after `leave()` |
| `host` | Whether I am the host |
| `inVoice` | Whether I am among the voices |
| `mic` | `off`, `starting`, `live`, or why it isn't: `denied` (they said no), `missing`, `failed`, `held` (a phone call has it, or the phone took it because the page is out of sight), `lost` (unplugged) |
| `muted`, `mutedByHost` | `mutedByHost` can only be lifted by the host. Afterwards they are still `muted` until they unmute themselves |
| `deafened` | |
| `soundBlocked` | The browser wants another tap before it plays sound. Any tap on the page will do; say so |
| `people` | Everyone connected, me first: `user`, `name`, `me`, `inVoice`, `muted`, `mutedByHost`, `speaking`, `away` (line dropped, place kept for a minute) |

| `error` | |
|---|---|
| `unreachable` | Voxa can't be reached |
| `gone` | The host hasn't opened the room |
| `full` | 16 people are already in |
| `removed` | The host removed them |
| `replaced` | The same user connected from another page |
| `refused` | Wrong secret or ticket, or your site isn't allowed yet |
| `outdated` | Reload the page for the current script |

A closed connection stays closed. A dropped one reconnects by itself. `problem`
is something that didn't work while the connection goes on: `voice_full` (no
capacity for another voice), `chat_too_fast`, `host_only`.

## Chat

Optional. `say(text)` sends to everyone, and `message` comes with `user`, `name`,
`text`, `at` and `past`; your own messages come back the same way. Whoever joins
gets the last 50 with `past: true`. Texts are cut at 500 characters. They are
plain text: don't put them into your page as HTML.

If the host has to check messages first, a guessing game say, connect the host
with `hostChat: true`. Then only the host can post, and `say(text, { as: user })`
posts for someone else.

## Powered by Voxa

Put `<voxa-badge></voxa-badge>` where the voices are. It takes its font, size and
colour from the text around it:

```css
voxa-badge { font-size: 12px; color: #8a8a8a; }
```

## Allowing your site

A Voxa server only opens private rooms for sites it knows. Whoever runs it adds
the address of yours, without a path:

```bash
APP_ORIGINS=https://game.example.com,http://localhost:8000
```

If your site sends a Content-Security-Policy, allow the Voxa server under both
`script-src` and `connect-src` (as `https://` and `wss://`). Microphones only work
on `https`, or on `localhost`.

The address holds the version: `/embed/v1/` gets fixes and additions, and
anything that would break your page becomes `/embed/v2/`. Load it when it is
first needed, rather than on every visit.

## Trying it on your own machine

```bash
npm ci
npm run build
APP_ORIGINS=http://localhost:8000 RTC_ANNOUNCED_IP=127.0.0.1 npm start --prefix server
npm run preview --prefix web
```

The last two each keep a terminal. The script is then at
`http://localhost:4173/embed/v1/voxa.js`, for a page served from
`http://localhost:8000`.
