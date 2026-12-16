#!/bin/sh
# check-tdd-refs.sh — cross-checks every `status: green` scenario in the TDD
# artifacts under tdd/*.tdd.yaml against the test that is claimed to prove it.
#
# POSIX sh only, and awk/grep only — no YAML parser. CI runs this as
# `scripts/check-tdd-refs.sh` on a self-hosted fleet whose hosts do not all
# carry the same interpreters; a check that imports a YAML library is a check
# that passes or fails depending on which runner picked up the job.
#
# The regression this guards: tdd/mobile-app-surface.tdd.yaml carried 31
# scenarios marked `green` and not one line saying which test made them green.
# `green` is a claim about the suite, and an unverifiable claim about the suite
# is the same failure this platform reports about products — absence rendered
# as completeness. Six of those scenarios turned out to assert something
# narrower than they stated, and nothing could have shown that.
#
# Rules enforced:
#   1. A scenario with `status: green` must carry a `test_ref`.
#   2. A scenario without `status: green` must NOT carry one — a red scenario
#      pointing at a passing test is the same lie in the other direction.
#   3. Every `test_ref` is `<path>::<test title>`. The path must exist and must
#      contain that title verbatim, so a renamed or deleted test breaks the
#      build instead of quietly leaving a dead reference behind.
#   4. The rendered `<feature>.tdd.md` beside each artifact shows the same
#      status for each scenario as the YAML does. The .md is what a human
#      reads, and it spent this whole feature saying `red` for 31 scenarios
#      that were green — a stale render is a false report, not a cosmetic lag.
#   5. A scenario that is not green states its `gap` — what is actually
#      missing. Rules 1-3 make a green claim checkable and say nothing about a
#      red one, so a red scenario was free to mean anything: not built yet,
#      blocked on a fixture that does not exist, or quietly superseded by a
#      decision made elsewhere. SC-M08-a was the last: its `then` asked the
#      comprehension prompt to state that Android and iOS builds of one feature
#      are ONE capability, which ADR 0041 had already reversed and
#      docs/CONVENTIONS.md carries as hard invariant 18. Nothing could report
#      that, because an unverified scenario asserts nothing — the divergence
#      survived by sitting red. A gap is not documentation: it is the only
#      thing standing between "we know what is missing" and "nobody has looked".
#   6. The rendered Coverage table's counts match the YAML — per level, per
#      status, and the total. Rules 4 and 5 walk scenarios one at a time and
#      never read a summary, so the table was free to claim a coverage the
#      artifact does not declare while every per-scenario check passed. A total
#      is a claim about coverage, and this repository's whole subject is
#      unchecked claims about coverage.
#
# Usage: sh scripts/check-tdd-refs.sh   (no arguments; run from anywhere)
# Exit status: 0 if every green scenario is backed by a test that exists and
# every scenario that is not green says what is missing; 1 otherwise.

set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"

tmp=$(mktemp) || exit 1
trap 'rm -f "$tmp"' EXIT INT TERM

fail=0
checked=0
refs=0

for artifact in tdd/*.tdd.yaml; do
  [ -e "$artifact" ] || continue

  # One record per scenario ("S<TAB>id<TAB>status<TAB>ref-count<TAB>has-gap<TAB>level")
  # and one per
  # reference ("R<TAB>id<TAB>path::title"). Scenario keys sit at 8 spaces and
  # scenario ids at 6, which is what makes this parseable without a library.
  awk '
    function flush() {
      if (id != "") printf "S\t%s\t%s\t%d\t%d\t%s\n", id, status, nref, hasgap, level
      id = ""
    }
    /^      - id: SC-/ { flush(); id = $3; status = "none"; nref = 0; inref = 0; hasgap = 0; level = ""; next }
    id == "" { next }
    /^        status: / { status = $2; inref = 0; next }
    /^        level: / { level = $2; inref = 0; next }
    # Both spellings: `gap: text` on one line and `gap: >-` with the text
    # folded beneath it. Only the key is looked for — this check is that an
    # explanation was written, not a judgement of what it says.
    /^        gap:/ { hasgap = 1; inref = 0; next }
    /^        test_ref: "/ {
      line = $0
      sub(/^        test_ref: "/, "", line)
      sub(/"[ \t]*$/, "", line)
      nref++
      printf "R\t%s\t%s\n", id, line
      inref = 0
      next
    }
    /^        test_ref:[ \t]*$/ { inref = 1; next }
    inref == 1 && /^          - "/ {
      line = $0
      sub(/^          - "/, "", line)
      sub(/"[ \t]*$/, "", line)
      nref++
      printf "R\t%s\t%s\n", id, line
      next
    }
    /^        [a-z_]+:/ { inref = 0; next }
    /^      - / { flush(); next }
    END { flush() }
  ' "$artifact" > "$tmp"

  rendered=${artifact%.yaml}.md

  while IFS='	' read -r kind id field extra hasgap level; do
    case "$kind" in
      S)
        checked=$((checked + 1))
        if [ -f "$rendered" ]; then
          badge=$(grep -m1 "^#### $id — " "$rendered" | sed -n 's/.*`\([a-z]*\)`[ 	]*$/\1/p')
          if [ -z "$badge" ]; then
            echo "check-tdd-refs: $rendered has no rendered entry for $id — re-render it from $artifact." >&2
            fail=1
          elif [ "$badge" != "$field" ]; then
            echo "check-tdd-refs: $rendered shows $id as '$badge' but $artifact says '$field' — the rendered artifact is stale." >&2
            fail=1
          fi
        fi
        if [ "$field" = "green" ] && [ "$extra" = "0" ]; then
          echo "check-tdd-refs: $artifact $id is green with no test_ref — nothing says which test proves it." >&2
          fail=1
        fi
        if [ "$field" != "green" ] && [ "$extra" != "0" ]; then
          echo "check-tdd-refs: $artifact $id is '$field' but carries a test_ref — a scenario that is not green must not claim a passing test." >&2
          fail=1
        fi
        if [ "$field" != "green" ] && [ "$hasgap" = "0" ]; then
          echo "check-tdd-refs: $artifact $id is '$field' with no gap — say what is missing, or a reader cannot tell an unbuilt feature from a superseded scenario." >&2
          fail=1
        fi
        ;;
      R)
        refs=$((refs + 1))
        path=${field%%::*}
        title=${field#*::}
        if [ "$path" = "$field" ] || [ -z "$title" ]; then
          echo "check-tdd-refs: $artifact $id test_ref is not <path>::<test title>: $field" >&2
          fail=1
        elif [ ! -f "$path" ]; then
          echo "check-tdd-refs: $artifact $id names a test file that does not exist: $path" >&2
          fail=1
        elif ! grep -qF -- "$title" "$path"; then
          echo "check-tdd-refs: $artifact $id names a test that $path does not contain: $title" >&2
          fail=1
        fi
        ;;
    esac
  done < "$tmp"

  # A scenario deleted from the YAML but left in the render is the same drift
  # in the other direction: the .md keeps reporting coverage nothing declares.
  if [ -f "$rendered" ]; then
    in_yaml=$(grep -c '^S	' "$tmp" || true)
    in_md=$(grep -c '^#### SC-' "$rendered" || true)
    if [ "$in_yaml" != "$in_md" ]; then
      echo "check-tdd-refs: $rendered renders $in_md scenarios but $artifact declares $in_yaml — re-render it." >&2
      fail=1
    fi

    # Rule 6. The Coverage table is the only part of the render most readers
    # ever look at, and rules 4 and 5 both walk scenarios one at a time —
    # neither reads a summary. So the table could say `35 green` over a YAML
    # that says 33 and every per-scenario check would still pass. It is the
    # same failure mode as the one rule 4 was written for, moved up one level
    # of aggregation: a total is a claim about coverage, and an unchecked
    # total is the shape of claim this repository keeps finding in products.
    #
    # Recomputed from the YAML rather than parsed loosely: every level, every
    # status, and the total row, each compared as a number.
    if ! awk -v rendered="$rendered" -v artifact="$artifact" '
      FNR == NR {
        if ($1 == "S") {
          lvl = ($6 == "" ? "(no level)" : $6)
          n[lvl]++
          seen[lvl] = 1
          c[lvl "/" $3]++
          total++
          ct[$3]++
        }
        next
      }
      /^## Coverage/ { intable = 1; next }
      intable && /^## / { intable = 0 }
      intable && /^\| / {
        line = $0
        gsub(/\*\*/, "", line)
        split(line, col, /[ \t]*\|[ \t]*/)
        lvl = col[2]
        if (lvl == "" || lvl == "Level" || lvl ~ /^-+:?$/) next
        rows[lvl] = 1
        istotal = (lvl == "total")
        want = istotal ? total : n[lvl]
        if (!istotal && !(lvl in seen)) {
          printf "check-tdd-refs: %s Coverage table has a `%s` row that %s declares no scenario at.\n", rendered, lvl, artifact > "/dev/stderr"
          bad = 1
          next
        }
        if (col[3] + 0 != want + 0) {
          printf "check-tdd-refs: %s Coverage table says %s has %s scenarios; %s declares %d.\n", rendered, lvl, col[3], artifact, want > "/dev/stderr"
          bad = 1
        }
        split("red green blocked obsolete", sts, " ")
        for (i = 1; i <= 4; i++) {
          expect = istotal ? ct[sts[i]] : c[lvl "/" sts[i]]
          if (col[3 + i] + 0 != expect + 0) {
            printf "check-tdd-refs: %s Coverage table says %s/%s is %s; %s declares %d.\n", rendered, lvl, sts[i], col[3 + i], artifact, expect > "/dev/stderr"
            bad = 1
          }
        }
      }
      END {
        # A level the YAML has and the table omits is the same drift as a wrong
        # number, and reads as a smaller feature rather than a stale render.
        for (lvl in seen)
          if (!(lvl in rows)) {
            printf "check-tdd-refs: %s declares %d `%s` scenario(s) that the %s Coverage table has no row for.\n", artifact, n[lvl], lvl, rendered > "/dev/stderr"
            bad = 1
          }
        if (!intable && !length(rows)) {
          printf "check-tdd-refs: %s has no Coverage table to check against %s.\n", rendered, artifact > "/dev/stderr"
          bad = 1
        }
        exit bad ? 1 : 0
      }
    ' "$tmp" "$rendered"; then
      fail=1
    fi
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "check-tdd-refs: FAILED — a TDD artifact claims coverage the test suite does not back, or leaves a red scenario unexplained." >&2
  exit 1
fi

echo "check-tdd-refs: OK — $checked scenarios, $refs test references, every green scenario backed by a test that exists."
