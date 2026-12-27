#!/usr/bin/env bash
# Regenerates every rasterised Voxa icon from the master SVGs in web/brand/.
# Run from anywhere: ./web/scripts/build-icons.sh
# Requires: rsvg-convert (librsvg), magick (ImageMagick 7).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
web="$(dirname "$here")"
brand="$web/brand"
pub="$web/public"
res="$web/android/app/src/main/res"

for bin in rsvg-convert magick; do
  command -v "$bin" >/dev/null || { echo "missing dependency: $bin" >&2; exit 1; }
done

png() { rsvg-convert -w "$2" -h "$2" "$1" -o "$3"; }

echo "→ web icons"
mkdir -p "$pub"
cp "$brand/icon.svg" "$pub/icon.svg"
png "$brand/icon.svg" 512 "$pub/icon-512.png"
png "$brand/icon.svg" 192 "$pub/icon.png"
# iOS applies its own corner mask to a full-bleed square, so ship the square lockup.
png "$brand/icon-square.svg" 180 "$pub/apple-touch-icon.png"

# Maskable PWA icon: full-bleed background, mark inside the central 80% safe zone.
cat > "$brand/.maskable.svg" <<'EOF'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48">
  <rect width="48" height="48" fill="#141415"/>
  <g stroke-width="1.2" stroke-linejoin="round" transform="translate(24,24) scale(0.58) translate(-24,-24.4)">
    <path fill="#ffb348" stroke="#ffb348" d="M4.6 6.6 L14 6.6 L22.8 42.2 L21.5 42.2 Z"/>
    <path fill="#2fc8fe" stroke="#2fc8fe" d="M43.4 6.6 L34 6.6 L25.2 42.2 L26.5 42.2 Z"/>
  </g>
</svg>
EOF
png "$brand/.maskable.svg" 512 "$pub/icon-maskable-512.png"
rm -f "$brand/.maskable.svg"

echo "→ favicon.ico"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
for s in 16 32 48; do png "$brand/icon.svg" "$s" "$tmp/f$s.png"; done
magick "$tmp/f16.png" "$tmp/f32.png" "$tmp/f48.png" -strip "$pub/favicon.ico"

echo "→ android legacy launcher icons"
sed 's/<rect width="48" height="48"/<circle cx="24" cy="24" r="24"/' "$brand/icon-square.svg" > "$tmp/round.svg"
declare -A dpi=( [mdpi]=48 [hdpi]=72 [xhdpi]=96 [xxhdpi]=144 [xxxhdpi]=192 )
for d in "${!dpi[@]}"; do
  mkdir -p "$res/mipmap-$d"
  png "$brand/icon-square.svg" "${dpi[$d]}" "$res/mipmap-$d/ic_launcher.png"
  png "$tmp/round.svg"         "${dpi[$d]}" "$res/mipmap-$d/ic_launcher_round.png"
done

echo "→ android adaptive foreground (mark only, inside the 72dp safe zone)"
# Canvas is 108dp; the launcher mask may crop everything outside the central 72dp
# circle, so the mark is scaled to 52dp wide and optically centred.
cat > "$brand/.foreground.svg" <<'EOF'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108" width="108" height="108">
  <g stroke-width="1.2" stroke-linejoin="round" transform="translate(54,54) scale(1.3) translate(-24,-24.4)">
    <path fill="#ffb348" stroke="#ffb348" d="M4.6 6.6 L14 6.6 L22.8 42.2 L21.5 42.2 Z"/>
    <path fill="#2fc8fe" stroke="#2fc8fe" d="M43.4 6.6 L34 6.6 L25.2 42.2 L26.5 42.2 Z"/>
  </g>
</svg>
EOF
declare -A fg=( [mdpi]=108 [hdpi]=162 [xhdpi]=216 [xxhdpi]=324 [xxxhdpi]=432 )
for d in "${!fg[@]}"; do
  mkdir -p "$res/mipmap-$d"
  png "$brand/.foreground.svg" "${fg[$d]}" "$res/mipmap-$d/ic_launcher_foreground.png"
done
rm -f "$brand/.foreground.svg"

echo "→ android splash screens"
# -strip drops the PNG tIME chunk so re-running the script is a no-op in git.
splash() { # width height out
  local w=$1 h=$2 out=$3
  local mark_w=$(( w < h ? w / 4 : h / 4 ))
  rsvg-convert -w "$mark_w" "$brand/mark.svg" -o "$tmp/mark-$mark_w.png"
  magick -size "${w}x${h}" "xc:#000000" \
    "$tmp/mark-$mark_w.png" -gravity center -composite \
    -strip -define png:exclude-chunk=time "$out"
}
declare -A port=( [mdpi]="320 480" [hdpi]="480 800" [xhdpi]="720 1280" [xxhdpi]="960 1600" [xxxhdpi]="1280 1920" )
declare -A land=( [mdpi]="480 320" [hdpi]="800 480" [xhdpi]="1280 720" [xxhdpi]="1600 960" [xxxhdpi]="1920 1280" )
for d in "${!port[@]}"; do
  mkdir -p "$res/drawable-port-$d" "$res/drawable-land-$d"
  splash ${port[$d]} "$res/drawable-port-$d/splash.png"
  splash ${land[$d]} "$res/drawable-land-$d/splash.png"
done
mkdir -p "$res/drawable"
splash 480 320 "$res/drawable/splash.png"

echo "✓ icons regenerated"
