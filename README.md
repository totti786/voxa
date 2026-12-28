# Voxa

Web-first, self-hosted, low-latency voice communication.

## Quick Start

1. Build and run with Docker Compose:
```bash
docker-compose up --build
```

2. Open `http://localhost` in your browser.

## Development

**Frontend:**
```bash
cd web
npm run dev
```

**Backend:**
```bash
cd server
npm install
npm run dev
```

**UI preview (no server needed):**

`http://localhost:5173/dev/preview.html` runs the real interface on a pretend
call, voices included. Options go in the address:

| Option | Values |
|---|---|
| `screen` | `lobby`, `room` |
| `people` | `0` to `9` others in the room |
| `rooms` | `some`, `empty`, `loading`, `error` |
| `theme` | `light`, `dark` |
| `name`, `color` | your name, and `0` to `7` |
| `owner`, `still` | run the room yourself, nobody talks |

## Using it

- Every room has a link, `/r/<room name>`, which the **Invite** button copies.
- A **hidden** room never shows in the list. Its link has a code in it that
  nobody can guess, so only people who get the link can join. The lobby keeps the
  hidden rooms you have been in, on your device only.
- Whoever makes a room runs it: they can mute people for everyone, remove them,
  and remove the room once it is empty. Someone removed can come back after 5
  minutes.
- Shortcuts in a room: `M` mute, `D` sound, `P` or space hold to talk, `C` chat.
- Hold to talk (Settings): hold the button, slide up to stay on, tap to stop. While muted, holding the button lets you say one thing.
- Calls go on in the background, with the screen off and across network changes. Android only lets a browser have the microphone while part of it is on screen: elsewhere you still hear the others, they see you muted, and you are told when you come back. To keep talking in other apps, open the floating window from the room's top bar. The server holds a dropped person's place for 60 seconds, so others don't see them leave. Someone who closes the browser and comes back gets that place too, whatever name they type.
- Settings, colour and the volume of each person are remembered on the device.

## In other apps

Other sites can use a Voxa server for their own voice rooms, with one script and
their own interface: see [docs/embedding.md](docs/embedding.md).

## Brand & icons

Icons are generated from the SVGs in `web/brand/` — see `web/brand/README.md`.
Change the SVG, then:

```bash
./web/scripts/build-icons.sh
```

## Configuration

Set environment variables in `docker-compose.yml` or create a `.env` file:

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | 7880 | Signaling server port |
| `RTC_MIN_PORT` | 10000 | mediasoup UDP min port |
| `RTC_MAX_PORT` | 10100 | mediasoup UDP max port |
| `RTC_ANNOUNCED_IP` | unset | Public IP or hostname announced to remote WebRTC peers |
| `LOG_LEVEL` | info | Server log level |
| `ALLOWED_ORIGINS` | unset | Comma-separated browser origins allowed to open WebSocket connections; set this in production, for example `https://voice.example.com` |
| `APP_ORIGINS` | unset | Comma-separated addresses of other sites that may open private rooms of their own, see [docs/embedding.md](docs/embedding.md). Without it none can |
| `TURN_ENABLED` | false | Enable TURN ICE server injection |
| `TURN_SERVER` | unset | TURN server URL or host:port |
| `TURN_USERNAME` | unset | TURN long-term credential username |
| `TURN_CREDENTIAL` | unset | TURN long-term credential password |

## TLS

For production, place an SSL-terminating reverse proxy (Caddy, Nginx, Traefik) in front of the `voxa-web` service. WebRTC requires HTTPS for microphone access.

Limits against flooding are counted per visitor address. The server takes that
address from `X-Forwarded-For`, and only when the request comes from a proxy on a
private network, so every proxy in front of it must pass the header on (the
included `nginx.conf` does). Behind Cloudflare the visitor's own address is read
from `CF-Connecting-IP`.
