#!/usr/bin/env bash
#
# Regenerates the raster icons in frontend/public/ from the SVG sources next to
# this script. The SVGs are the source of truth; the PNG and ICO are build
# products that happen to be committed, because the browser asks for
# /favicon.ico before any JavaScript runs and CI does not rasterize.
#
# Not wired into `npm run build` on purpose: it needs librsvg and ImageMagick,
# which are developer-machine tools, not runner dependencies. Run it by hand
# when a source SVG or the accent token changes.
#
#   brew install librsvg imagemagick
#   frontend/scripts/icons/generate.sh
#
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
public="$(cd "$here/../../public" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

for tool in rsvg-convert magick; do
  command -v "$tool" >/dev/null || { echo "missing $tool — brew install librsvg imagemagick" >&2; exit 1; }
done

# favicon.ico carries three layers and the 16px one is different artwork.
# See the comment in mark-16.svg: the dial ring dissolves at that size, so the
# smallest layer drops it rather than shipping a smudge.
rsvg-convert -w 16 -h 16 "$here/mark-16.svg"      -o "$work/16.png"
rsvg-convert -w 32 -h 32 "$public/favicon.svg"    -o "$work/32.png"
rsvg-convert -w 48 -h 48 "$public/favicon.svg"    -o "$work/48.png"
magick "$work/16.png" "$work/32.png" "$work/48.png" "$public/favicon.ico"

# iOS home screen. 180px is the largest size current iPhones ask for; iOS
# downsamples it for every smaller slot itself.
rsvg-convert -w 180 -h 180 "$here/mark-fullbleed.svg" -o "$work/apple.png"
magick "$work/apple.png" -background '#0a6b7c' -alpha remove -alpha off "$public/apple-touch-icon.png"

echo "wrote $public/favicon.ico and $public/apple-touch-icon.png"
