#!/usr/bin/env bats

# The app shipped with no favicon of any kind: no <link rel="icon">, no
# public/ directory, nothing at /favicon.ico. A browser asks for that path
# unprompted on first paint, got a 404 from CloudFront, and fell back to its
# generic placeholder — so every open Discernive tab was unidentifiable in a
# tab strip, which is precisely where a dashboard people leave open all day is
# recognised. These are static checks: no build, no browser, no credentials.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# Extract the value of a <meta name="theme-color"> whose media attribute
# matches the given scheme. Written against the one-attribute-order the file
# actually uses rather than a general HTML parser — a reordering should fail
# loudly here and be fixed in both places, not be silently tolerated.
theme_color_for() {
  grep -oE "<meta name=\"theme-color\" content=\"#[0-9a-fA-F]{6}\" media=\"\(prefers-color-scheme: $1\)\" />" \
    frontend/index.html | grep -oE '#[0-9a-fA-F]{6}'
}

# The value of --color-bg from the light (bare :root) or dark
# (prefers-color-scheme) block of tokens.css.
token_bg_for() {
  if [ "$1" = light ]; then
    # First occurrence: the bare :root block leads the file.
    grep -oE -- '--color-bg: #[0-9a-fA-F]{6}' frontend/src/styles/tokens.css | head -n1 | grep -oE '#[0-9a-fA-F]{6}'
  else
    grep -oE -- '--color-bg: #[0-9a-fA-F]{6}' frontend/src/styles/tokens.css | sed -n '2p' | grep -oE '#[0-9a-fA-F]{6}'
  fi
}

@test "index.html declares an icon for every surface that asks for one" {
  grep -q '<link rel="icon" href="/favicon.ico"' frontend/index.html
  grep -q '<link rel="icon" href="/favicon.svg" type="image/svg+xml" />' frontend/index.html
  grep -q '<link rel="apple-touch-icon" href="/apple-touch-icon.png" />' frontend/index.html
}

@test "every icon href in index.html resolves to a file vite will publish" {
  # Vite copies public/ to the root of dist/, and the deploy syncs dist/ to
  # S3 — so a root-absolute href is served iff the file sits in public/.
  hrefs=$(grep -oE '<link rel="(icon|apple-touch-icon)"[^>]*href="/[^"]+"' frontend/index.html \
    | grep -oE 'href="/[^"]+"' | grep -oE '/[^"]+')
  [ -n "$hrefs" ]
  while read -r href; do
    [ -f "frontend/public${href}" ] || { echo "index.html links ${href} but frontend/public${href} does not exist" >&2; return 1; }
  done <<< "$hrefs"
}

@test "favicon.ico exists at the path browsers request without being told" {
  # Nothing has to link this for a browser to fetch it, so its absence is a
  # 404 in the access log even when every <link> above is correct.
  [ -f frontend/public/favicon.ico ]
}

@test "favicon.ico is a real multi-size icon, not a renamed PNG" {
  # ICO header: 2 bytes reserved (0), 2 bytes type (1 = icon), 2 bytes image
  # count, all little-endian. Three layers are expected — 16, 32 and 48 — and
  # the 16 is separate artwork (see scripts/icons/mark-16.svg), so a
  # regeneration that collapses to one layer has lost that art direction.
  header=$(od -An -tu1 -N6 frontend/public/favicon.ico | tr -s ' ')
  read -r reserved_lo reserved_hi type_lo type_hi count_lo _ <<< "${header# }"
  [ "$reserved_lo" -eq 0 ] && [ "$reserved_hi" -eq 0 ]
  [ "$type_lo" -eq 1 ] && [ "$type_hi" -eq 0 ]
  [ "$count_lo" -ge 3 ]
}

@test "the favicon carries both accent pairs, not one baked colour" {
  # A favicon is its own document: it cannot read tokens.css and no
  # [data-theme] stamp reaches it, so prefers-color-scheme is the only hook.
  # Both accent pairs from tokens.css must appear literally, or the mark
  # renders one theme's ink on the other theme's tile.
  grep -q 'prefers-color-scheme: dark' frontend/public/favicon.svg
  grep -q '#0a6b7c' frontend/public/favicon.svg   # --color-accent, light
  grep -q '#ffffff' frontend/public/favicon.svg   # --color-accent-contrast, light
  grep -q '#2bd4ec' frontend/public/favicon.svg   # --color-accent, dark
  grep -q '#04222a' frontend/public/favicon.svg   # --color-accent-contrast, dark
}

@test "theme-color declares both schemes and matches --color-bg exactly" {
  # These two values drifted once already: index.html carried #f7f7f5 long
  # after tokens.css moved to #f6f5f1, and had no dark value at all, so
  # mobile browser chrome painted paper above a graphite page. Pinning them
  # to the token turns the next drift into a failing test.
  for scheme in light dark; do
    declared=$(theme_color_for "$scheme")
    token=$(token_bg_for "$scheme")
    [ -n "$declared" ] || { echo "no theme-color for prefers-color-scheme: $scheme" >&2; return 1; }
    [ -n "$token" ] || { echo "could not read the $scheme --color-bg from tokens.css" >&2; return 1; }
    [ "$declared" = "$token" ] || { echo "$scheme theme-color is $declared but --color-bg is $token" >&2; return 1; }
  done
}

@test "the icon sources and their generator are committed alongside the rasters" {
  # The PNG and ICO are build products that happen to be committed, because
  # the browser asks for them before any JavaScript runs. Without the sources
  # and the exact commands, the next accent change cannot regenerate them.
  [ -f frontend/scripts/icons/generate.sh ]
  [ -x frontend/scripts/icons/generate.sh ]
  [ -f frontend/scripts/icons/mark-16.svg ]
  [ -f frontend/scripts/icons/mark-fullbleed.svg ]
}
