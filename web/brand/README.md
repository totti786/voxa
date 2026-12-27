# Voxa brand assets

Every rasterised icon in the repo is generated from the SVGs in this folder.
**Never hand-edit the PNGs** — change the SVG and re-run the generator.

```bash
./web/scripts/build-icons.sh    # needs rsvg-convert (librsvg) + magick (ImageMagick 7)
```

## The mark

Two tapered arms meeting at a hairline gap: a **V** for Voxa, and two voices
almost touching. Each arm is one flat colour, because in Voxa a colour is a
person. The gap is legible from ~32px up and closes into a solid V at favicon
sizes. No gradients, glows or outlines.

| File | Use |
|---|---|
| `mark.svg` | The glyph on its own, in its two colours. Splash screens. |
| `mark-mono.svg` | The glyph in `currentColor`. Tight or single-colour placements. |
| `icon.svg` | Glyph on a flat rounded tile. Favicon and PWA. |
| `icon-square.svg` | Glyph on a full-bleed square. iOS and Android, where the OS applies its own corner mask. |

Inside the app the mark is alive: `web/src/ui/fan.ts` hinges the two arms at the
point and opens them with the loudness of a voice. At rest it is this V; its
blade geometry is in `web/src/ui/brand.ts`.

## Palette

| Colour | Value | Role |
|---|---|---|
| Marigold | `#ffb348` | Left arm. Also one of the eight people colours. |
| Sky | `#2fc8fe` | Right arm. Also one of the eight people colours. |
| Tile | `#141415` | Behind the glyph in every icon. |
| Page | `#000000` | Dark page and splash. Must match `manifest.json` and the `theme-color` meta in `index.html`. |

The eight people colours, each in a talking, listening and muted step, are in
`web/src/ui/palette.ts`. The neutral surfaces are at the top of
`web/src/ui/styles.css`.

## Android adaptive icons

The launcher applies its own mask, so the two layers are generated separately:

- `ic_launcher_foreground.png` — the **glyph only, on transparent**, scaled to
  52dp inside the 108dp canvas so it never crosses the 72dp safe circle.
- `ic_launcher_background.xml` — the flat tile colour, full bleed.
- `ic_launcher_monochrome.xml` — the same geometry as a vector drawable, for
  Android 13+ themed icons.

Legacy `ic_launcher.png` / `ic_launcher_round.png` are pre-masked rasters and do
not use the safe zone.
