#!/usr/bin/env bats
# Verifies the "reconcile-gate-docs" task's acceptance criteria that the
# other suites in this directory don't already cover:
#
#  1. README.md's "M0 gates" section is at most 25 lines.
#  2. README.md states the fixture corpus under runner/fixtures/pipeline is
#     live-captured (30 fixtures, three archetypes) and that capture used
#     CLAUDE_CODE_OAUTH_TOKEN, not an API key.
#  3. docs/m0-gates.md no longer contains the sentence claiming the table
#     "still prints the literal word UNMEASURED ... wherever an archetype
#     has too few paired live runs" — the half of the former
#     self-contradiction that lived in "How these numbers were measured".
#  4. docs/m0-gates.md's affirmative "every gate is a computed number"
#     claim no longer coexists with that removed phrase in the same
#     document (the actual self-contradiction the task fixed).
#  5. docs/m0-gates.md's NFR-9/NFR-14 figures agree with docs/m0-verdict.md's.
#
# Run with: bats tests/m0_gates_docs_reconcile.bats
# No absolute paths, no live network calls, no dependency on this host's
# environment beyond `bats`, `grep`, `awk`, invoked relative to the
# repository root so the suite is portable across machines.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- 1. README's M0 gates section stays within the 25-line budget -------

@test "README.md's M0 gates section is at most 25 lines" {
  count=$(awk '
    /^## M0 gates: measured status$/ { f=1; next }
    /^## / { if (f) exit }
    f { c++ }
    END { print c+0 }
  ' README.md)
  [ "$count" -gt 0 ]
  [ "$count" -le 25 ]
}

# --- 2. README states the corpus is live-captured and names its model ---

@test "README.md's M0 gates section states the corpus is 30 live-captured fixtures across three archetypes" {
  # Joined onto one line first: the section wraps prose across multiple
  # source lines, and the figures being asserted here can straddle a line
  # break (e.g. "...is live-captured: 30\n\`capture:\"live\"\` fixtures...").
  gates_section=$(awk '/^## M0 gates: measured status$/{f=1} f{print} f && /^## Running a live vs replayed run/{exit}' README.md | tr '\n' ' ')
  echo "$gates_section" | grep -qF 'runner/fixtures/pipeline' \
    || { echo "README.md's M0 gates section never names runner/fixtures/pipeline" >&2; return 1; }
  echo "$gates_section" | grep -qE '30 .{0,40}fixtures' \
    || { echo "README.md's M0 gates section never states the 30-fixture corpus size" >&2; return 1; }
  echo "$gates_section" | grep -qi 'three .*archetypes\|three reference archetypes' \
    || { echo "README.md's M0 gates section never states the corpus spans three archetypes" >&2; return 1; }
}

@test "README.md's M0 gates section names the model the current corpus was recorded on" {
  # The corpus was re-recorded on Gemini; naming the model in the same
  # section as the gate figures is what stops a reader attributing a
  # Gemini-corpus number to the Anthropic corpus that preceded it. The
  # model string must be the one the fixtures actually carry, not a
  # family name typed independently of them.
  gates_section=$(awk '/^## M0 gates: measured status$/{f=1} f{print} f && /^## Running a live vs replayed run/{exit}' README.md | tr '\n' ' ')
  model=$(grep -o '"model": "[^"]*"' runner/fixtures/pipeline/target-web/comprehension/meta.json | cut -d'"' -f4)
  echo "$gates_section" | grep -qF "$model" \
    || { echo "README.md's M0 gates section never names $model, the model target-web's fixtures were recorded on" >&2; return 1; }
}

@test "README.md's M0 gates section still records that the retired corpus used OAuth, not a funded API key" {
  # The Anthropic corpus's capture credential is a historical fact worth
  # keeping: it is why that corpus cost what it did. Losing it on the
  # migration would erase the only record that those numbers were not
  # bought with a funded API key.
  gates_section=$(awk '/^## M0 gates: measured status$/{f=1} f{print} f && /^## Running a live vs replayed run/{exit}' README.md | tr '\n' ' ')
  echo "$gates_section" | grep -qF 'CLAUDE_CODE_OAUTH_TOKEN' \
    || { echo "README.md's M0 gates section no longer names CLAUDE_CODE_OAUTH_TOKEN as the retired corpus's capture credential" >&2; return 1; }
  echo "$gates_section" | grep -qi 'not .*\(a \)\?\(funded \)\?API key' \
    || { echo "README.md's M0 gates section never states that capture did NOT use a funded API key" >&2; return 1; }
}

# --- 3/4. docs/m0-gates.md's self-contradiction is actually gone --------

@test "docs/m0-gates.md no longer claims the table still prints UNMEASURED for under-captured archetypes" {
  # This is the literal phrase that used to sit in "How these numbers were
  # measured" claiming the table prints the UNMEASURED placeholder whenever
  # an archetype has too few paired live runs. A reappearance of this
  # phrase alongside the affirmative "computed number" claim below is
  # exactly the regression this test exists to catch.
  # A loop, not two `! grep ...` lines: a negated command is exempt from
  # `set -e`, so the first phrase could reappear in the doc without this
  # test noticing.
  while IFS= read -r phrase; do
    if grep -qF "$phrase" docs/m0-gates.md; then
      echo "docs/m0-gates.md has regained the retired UNMEASURED-placeholder phrase: $phrase" >&2
      return 1
    fi
  done <<'PHRASES'
still prints the literal word
wherever an archetype has too few paired live repeat runs
PHRASES
}

@test "docs/m0-gates.md's 'every gate is a computed number' claim does not coexist with the removed UNMEASURED-placeholder phrase" {
  # The former self-contradiction was these two claims appearing together
  # in the same file: one saying the table still prints UNMEASURED for
  # under-captured archetypes, the other saying every gate is a computed
  # number. Guard that they never both appear again at once.
  grep -qiE 'every m0 gate below is a computed number' docs/m0-gates.md \
    || { echo "docs/m0-gates.md no longer states every gate is a computed number" >&2; return 1; }
  ! grep -qF 'not the unmeasured placeholder this section otherwise describes' docs/m0-gates.md
}

# --- 5. docs/m0-gates.md and docs/m0-verdict.md cite the same numbers ---

# These six literals are a representative slice of the generated Gates
# table, not the whole of it: target-api's NFR-9 step@1, target-web's NFR-9
# continuous@1 and step@1, and all three archetypes' normalized NFR-14
# Jaccard. They are deliberately hand-maintained rather than scraped from
# docs/m0-gates.md, because the failure these tests exist to catch is
# exactly "the harness was re-run and regenerated its own table, but the
# two prose documents that quote it were not updated to match" — and a
# test that derives its expectations from the regenerated file cannot
# catch that. Re-recording the fixture corpus therefore requires editing
# this list by hand, and the test failing loudly until that is done is the
# intended behaviour, not friction to route around.
#
# Previous values, for the Anthropic (`claude-sonnet-5`) corpus these
# replaced: 6.24, 14.20, 0.06, 0.25, 0.53.
#
# The three NFR-14 figures moved again — 0.38/0.18/0.13 to 0.92/0.61/0.87 —
# without any fixture being re-recorded, when the measurement was given a
# defect-level identity (docs/adr/0021-nfr14-measures-defect-identity.md).
# The NFR-9 figures are untouched by that change and are the same literals
# the Gemini corpus published.
#
# target-web's NFR-14 figure moved once more — 0.61 to 0.57 — again with no
# fixture re-recorded, when ADR 0033 split ground truth across the api and web
# surfaces. Defect resolution is unchanged at 4/7/5/6/7; what changed is that
# findings which used to collapse into one identity, because ground truth
# spelled a feature's api and web halves as a single capability, are now two.
# The figure got worse and more honest in the same edit.
M0_PUBLISHED_FIGURES="4.07 5.74 11.89 0.92 0.57 0.87"

@test "docs/m0-gates.md's NFR-9/NFR-14 figures match docs/m0-verdict.md's" {
  for f in $M0_PUBLISHED_FIGURES; do
    grep -qF "$f" docs/m0-gates.md \
      || { echo "docs/m0-gates.md is missing figure $f" >&2; return 1; }
    grep -qF "$f" docs/m0-verdict.md \
      || { echo "docs/m0-verdict.md is missing figure $f" >&2; return 1; }
  done
}

@test "README.md and docs/m0-gates.md cite the same NFR-9/NFR-14 figures" {
  for f in $M0_PUBLISHED_FIGURES; do
    grep -qF "$f" README.md \
      || { echo "README.md is missing figure $f" >&2; return 1; }
    grep -qF "$f" docs/m0-gates.md \
      || { echo "docs/m0-gates.md is missing figure $f" >&2; return 1; }
  done
}
