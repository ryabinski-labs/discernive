#!/bin/sh
# check-gate-docs.sh — cross-checks gate-status prose in README.md and
# docs/m0-gates.md against the actual capture mode of the fixtures under
# runner/fixtures/pipeline/**/meta.json.
#
# POSIX sh only — CI (and this repo's own completion probe) invoke this as
# `sh scripts/check-gate-docs.sh`, which ignores the shebang and interprets
# the file with /bin/sh (dash on most Linux runners). No arrays, no `[[`,
# no process substitution, no `local`, no `read -d`, no `set -o pipefail`.
#
# The regression this guards: README.md and docs/m0-gates.md both said the
# M0 gates were UNMEASURED and that the fixture corpus was still
# 100% `capture:"synthetic"`, after a live capture had already landed 30
# `capture:"live"` fixtures under runner/fixtures/pipeline/ — a docs-drift
# bug no test caught because nothing cross-checked prose against fixture
# state (see commit e7d6126, "docs: replace false README gate-status
# section, fix m0-gates.md self-contradiction").
#
# Logic:
#   1. If no runner/fixtures/pipeline/**/meta.json reads capture:"live",
#      there is nothing to contradict — exit 0.
#   2. Otherwise, scan README.md and docs/m0-gates.md for a *positive
#      current-state claim* that a gate is UNMEASURED or that the fixture
#      corpus is synthetic. Known negated/safe phrasings (e.g. "none reads
#      UNMEASURED", "not synthetic fixtures", the harness's own `--strict`
#      flag description) are scrubbed first so they don't trip the guard —
#      each one lifted from a real sentence in these two files.
#
# Usage: sh scripts/check-gate-docs.sh   (no arguments; run from anywhere)
# Exit status: 0 if the docs agree with the fixture corpus, 1 otherwise.

set -eu

repo_root=$(CDPATH="" cd "$(dirname "$0")/.." && pwd)
cd "$repo_root"

FIXTURES_DIR="runner/fixtures/pipeline"

# --- 1. Does the fixture corpus actually contain a live capture? ---------

has_live=0
if [ -d "$FIXTURES_DIR" ]; then
  if find "$FIXTURES_DIR" -name 'meta.json' -exec grep -lE '"capture"[[:space:]]*:[[:space:]]*"live"' {} \; 2>/dev/null | grep -q .; then
    has_live=1
  fi
fi

if [ "$has_live" -eq 0 ]; then
  echo "check-gate-docs: no $FIXTURES_DIR/**/meta.json reads capture:\"live\" — nothing to cross-check against; passing."
  exit 0
fi

# --- 2. Scan doc prose for a stale UNMEASURED / synthetic-corpus claim ---

fail=0

# $1 = file to check. Flattens the file to one lowercase string (wrapped
# prose spans several ~79-char physical lines, so joining first — then
# scoping matches by sentence via the period-bounded patterns below, not by
# physical line — is what makes this robust to the file's own line-wrap
# width), scrubs known-safe negated phrasings, then tests for a stale
# positive claim. No "local": this function is only ever called
# sequentially for two fixed files, so reusing globals is safe.
check_file() {
  file=$1
  [ -f "$file" ] || return 0

  text=$(tr '\n' ' ' <"$file" | tr '[:upper:]' '[:lower:]')

  # Phrasings that mention "unmeasured"/"synthetic" but are *not* a claim
  # that a gate is currently unmeasured or the corpus is currently
  # synthetic — each a real, negated sentence fragment from README.md /
  # docs/m0-gates.md. Scrubbed (replaced with a space) before the
  # positive-claim checks below run, so they can never false-positive.
  text=$(printf '%s' "$text" | sed -E \
    -e 's/none reads? unmeasured/ /g' \
    -e 's/never (renders?|marks?)[^.]*unmeasured/ /g' \
    -e 's/not[[:space:]]+(a[[:space:]]+)?synthetic/ /g' \
    -e 's/no longer[^.]*synthetic/ /g' \
    -e 's/exits non-zero while any gate reads unmeasured/ /g' \
    -e 's/in place of unmeasured/ /g')

  # "read(s)/is/are/remains/was/shows/... UNMEASURED" as a standalone verb
  # phrase — the subject (almost always "gate(s)" in these two files) can
  # sit arbitrarily far away across a long parenthetical, so this
  # deliberately does not require "gate" to appear nearby; every
  # currently-safe "verb + unmeasured" phrasing is already scrubbed above.
  # Verb list matches the corpus-is-synthetic pattern below (is|are|
  # remains?|stays?), plus the other ordinary tenses this claim shows up
  # in: remained, was/were, shows/shown.
  match=$(printf '%s' "$text" | grep -oE '(^| )(read|reads|is|are|remains?|remained|was|were|shows?|shown|stays?|stayed)[[:space:]]+\*{0,4}unmeasured\b' || true)
  if [ -n "$match" ]; then
    echo "check-gate-docs: $file claims a gate is UNMEASURED, but $FIXTURES_DIR has capture:\"live\" fixtures:" >&2
    echo "  matched: \"$match\"" >&2
    fail=1
  fi

  match=$(printf '%s' "$text" | grep -oE '\|[[:space:]]*unmeasured[[:space:]]*\|' || true)
  if [ -n "$match" ]; then
    echo "check-gate-docs: $file has an UNMEASURED table cell, but $FIXTURES_DIR has capture:\"live\" fixtures:" >&2
    echo "  matched: \"$match\"" >&2
    fail=1
  fi

  # Bounded by [^.]{0,N} so a match never crosses a sentence boundary (a
  # period) — this is what keeps unrelated mentions of "fixtures" and
  # "synthetic" elsewhere in the same file from matching each other.
  match=$(printf '%s' "$text" | grep -oE '(corpus|fixtures?)[^.]{0,100}(is|are|remains?|stays?)[^.]{0,100}synthetic' || true)
  if [ -n "$match" ]; then
    echo "check-gate-docs: $file claims the fixture corpus is synthetic, but $FIXTURES_DIR has capture:\"live\" fixtures:" >&2
    echo "  matched: \"$match\"" >&2
    fail=1
  fi
}

check_file README.md
check_file docs/m0-gates.md

if [ "$fail" -ne 0 ]; then
  echo "check-gate-docs: FAILED — gate-status prose disagrees with the fixture corpus's actual capture modes." >&2
  exit 1
fi

echo "check-gate-docs: OK — README.md docs/m0-gates.md agree with $FIXTURES_DIR's capture modes."
exit 0
