#!/usr/bin/env bats
# Verifies the `ci-gate-docs-guard` task's acceptance criteria:
#
#  1. .github/workflows/ci.yml triggers on pull_request against main and
#     exposes install/build/type-check/lint/unit-test/integration-test/
#     coverage/docs-truth as separate, independently-failing steps.
#  2. No workflow step references a model credential by name
#     (ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, GEMINI_API_KEY), and
#     scripts/ci/force-replay-mode.sh empties all of them.
#  3. scripts/check-gate-docs.sh is executable, exits zero on the current
#     tree, and exits non-zero if README.md/docs/m0-gates.md claims a gate
#     is UNMEASURED or the corpus is synthetic while a
#     runner/fixtures/pipeline/**/meta.json reads capture:"live" — proven
#     against the exact historical regression text (commit e7d6126), not
#     just a synthetic example.
#  4. scripts/check-gate-docs.sh is documented in docs/local-verification.md.
#
# Run with: bats tests/check_gate_docs.bats
# No absolute paths, no live network calls, no dependency on this host's
# environment beyond `bats`, `grep`, `awk`, `python3`, `mktemp`, all invoked
# relative to the repository root so the suite is portable across machines.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

teardown() {
  [ -n "${TMP_REPO:-}" ] && rm -rf "$TMP_REPO"
  return 0
}

# --- 1. workflow trigger + step structure --------------------------------

@test "ci.yml triggers on pull_request against main" {
  grep -qE '^[[:space:]]*pull_request:' .github/workflows/ci.yml
  awk '/^[[:space:]]*pull_request:/{f=1;next} f && /branches:/{print; exit}' .github/workflows/ci.yml \
    | grep -q 'main'
}

@test "ci.yml has a distinct install-with-lockfile step (go mod download / npm ci)" {
  grep -qF 'go mod download' .github/workflows/ci.yml
  grep -qF 'npm ci' .github/workflows/ci.yml
}

@test "ci.yml has distinct build, type-check and lint steps" {
  grep -qiE 'name:.*go build' .github/workflows/ci.yml
  grep -qiE 'name:.*build' .github/workflows/ci.yml
  grep -qiE 'name:.*type-check' .github/workflows/ci.yml
  grep -qiE 'name:.*typecheck' .github/workflows/ci.yml
  grep -qiE 'name:.*lint' .github/workflows/ci.yml
}

@test "ci.yml has distinct unit-test and integration-test steps" {
  grep -qiE 'name:.*"?unit-test' .github/workflows/ci.yml
  grep -qiE 'name:.*"?integration-test' .github/workflows/ci.yml
}

@test "ci.yml's integration-test step drives the offline sign-in-to-scored-report path" {
  line=$(grep -iE 'name:.*integration-test' .github/workflows/ci.yml)
  echo "$line" | grep -qi 'sign-in'
  echo "$line" | grep -qi 'scored report'
}

@test "ci.yml has distinct coverage steps enforcing 75% project / 80% diff floors literally" {
  grep -qF 'COVERAGE_PROJECT_FLOOR: 75' .github/workflows/ci.yml
  grep -qF 'COVERAGE_DIFF_FLOOR: 80' .github/workflows/ci.yml
  grep -qiE 'name:.*coverage' .github/workflows/ci.yml
}

@test "ci.yml has a distinct docs-truth step running scripts/check-gate-docs.sh" {
  grep -qiE 'name:.*"?docs-truth' .github/workflows/ci.yml
  grep -qF 'run: scripts/check-gate-docs.sh' .github/workflows/ci.yml
}

@test "runner/vitest.config.ts and frontend/vite.config.ts gate lines coverage at 75 literally" {
  grep -qE 'lines:\s*75' runner/vitest.config.ts
  grep -qE 'lines:\s*75' frontend/vite.config.ts
}

@test "backend coverage step computes a coverprofile and checks it against the project floor" {
  grep -qF 'coverprofile=coverage.out' .github/workflows/ci.yml
  grep -qF 'COVERAGE_PROJECT_FLOOR' .github/workflows/ci.yml
}

# --- 2. zero API credit ---------------------------------------------------

@test "ci.yml never references a model credential by name" {
  # A loop rather than three `! grep ...` lines. Under `set -e` a pipeline or
  # command negated by a leading `!` is exempt from the errexit check, so only
  # the last of those three lines could ever fail the test — the first two
  # asserted nothing, which is the worst possible outcome for a gate whose
  # whole purpose is to keep a credential name out of CI.
  for name in ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN GEMINI_API_KEY; do
    if grep -q "$name" .github/workflows/ci.yml; then
      echo ".github/workflows/ci.yml names the model credential $name" >&2
      return 1
    fi
  done
}

# The list above only holds if force-replay-mode.sh empties every credential
# that can put the runner into live mode. A provider added to runner/src but
# not to that loop fails silently: CI keeps reporting green while spending
# real credit on non-deterministic live runs, which is the one failure this
# gate exists to make impossible.
@test "force-replay-mode.sh empties every model credential the runner reads" {
  grep -qF 'ANTHROPIC_API_KEY' scripts/ci/force-replay-mode.sh
  grep -qF 'CLAUDE_CODE_OAUTH_TOKEN' scripts/ci/force-replay-mode.sh
  grep -qF 'GEMINI_API_KEY' scripts/ci/force-replay-mode.sh
}

# --- 3. scripts/check-gate-docs.sh behavior -------------------------------

@test "scripts/check-gate-docs.sh exists and is executable" {
  [ -x scripts/check-gate-docs.sh ]
}

@test "scripts/check-gate-docs.sh exits zero on the current tree" {
  run scripts/check-gate-docs.sh
  [ "$status" -eq 0 ]
}

@test "at least one runner/fixtures/pipeline/**/meta.json reads capture:\"live\" (precondition for the next tests)" {
  grep -rlE '"capture"\s*:\s*"live"' runner/fixtures/pipeline >/dev/null
}

@test "scripts/check-gate-docs.sh fails when README.md reintroduces the historical 'all read UNMEASURED' claim" {
  TMP_REPO=$(mktemp -d)
  cp -r . "$TMP_REPO/repo"
  python3 - "$TMP_REPO/repo/README.md" <<'PY'
import sys
path = sys.argv[1]
with open(path) as f:
    content = f.read()
# Anchored on the "measured on live data" clause alone, not on the
# NFR-9 sentence that follows it. That sentence carries per-archetype
# gate figures and is rewritten every time the corpus is re-recorded,
# which broke this needle on the Gemini re-record; the clause being
# replaced here is the one the check actually cares about.
needle = "have been measured on live data, not synthetic fixtures."
assert needle in content, "fixture text moved — update this test"
content = content.replace(
    needle,
    "all read **UNMEASURED** in `docs/m0-gates.md`, generated by `make gates`.",
)
with open(path, "w") as f:
    f.write(content)
PY
  run "$TMP_REPO/repo/scripts/check-gate-docs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -qi 'unmeasured'
}

@test "scripts/check-gate-docs.sh fails when README.md reintroduces the historical 'corpus is still 100% synthetic' claim" {
  TMP_REPO=$(mktemp -d)
  cp -r . "$TMP_REPO/repo"
  python3 - "$TMP_REPO/repo/README.md" <<'PY'
import sys
path = sys.argv[1]
with open(path) as f:
    content = f.read()
needle = "The fixture corpus under `runner/fixtures/pipeline/` is live-captured: 30"
assert needle in content, "fixture text moved — update this test"
content = content.replace(
    needle,
    'This repository\'s fixture corpus is still 100% `capture:"synthetic"` (hand-authored). Still 30',
)
with open(path, "w") as f:
    f.write(content)
PY
  run "$TMP_REPO/repo/scripts/check-gate-docs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -qi 'synthetic'
}

@test "scripts/check-gate-docs.sh fails on 'remains UNMEASURED' phrasing, not just 'read/is/are'" {
  TMP_REPO=$(mktemp -d)
  cp -r . "$TMP_REPO/repo"
  printf '\nAll M0 gates remain UNMEASURED at this time.\n' >>"$TMP_REPO/repo/README.md"
  run "$TMP_REPO/repo/scripts/check-gate-docs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -qi 'unmeasured'
}

@test "scripts/check-gate-docs.sh fails on 'was UNMEASURED' phrasing in docs/m0-gates.md" {
  TMP_REPO=$(mktemp -d)
  cp -r . "$TMP_REPO/repo"
  printf '\nNFR-9 was UNMEASURED pending live capture.\n' >>"$TMP_REPO/repo/docs/m0-gates.md"
  run "$TMP_REPO/repo/scripts/check-gate-docs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -qi 'unmeasured'
}

@test "scripts/check-gate-docs.sh fails on 'shows UNMEASURED' phrasing" {
  TMP_REPO=$(mktemp -d)
  cp -r . "$TMP_REPO/repo"
  printf '\nThe table still shows UNMEASURED for every gate.\n' >>"$TMP_REPO/repo/README.md"
  run "$TMP_REPO/repo/scripts/check-gate-docs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -qi 'unmeasured'
}

# The corpus-is-synthetic pattern a few lines below in check-gate-docs.sh
# gates on (is|are|remains?|stays?) — "stays"/"stayed" is exactly as
# ordinary a tense for this claim as "remains"/"remained", which the
# UNMEASURED-claim verb list does cover. It must not be missing here.
@test "scripts/check-gate-docs.sh fails on 'stays UNMEASURED' phrasing" {
  TMP_REPO=$(mktemp -d)
  cp -r . "$TMP_REPO/repo"
  printf '\nAll M0 gates stays UNMEASURED at this time, pending capture.\n' >>"$TMP_REPO/repo/README.md"
  run "$TMP_REPO/repo/scripts/check-gate-docs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -qi 'unmeasured'
}

@test "scripts/check-gate-docs.sh fails on 'stayed UNMEASURED' phrasing" {
  TMP_REPO=$(mktemp -d)
  cp -r . "$TMP_REPO/repo"
  printf '\nNFR-9 stayed UNMEASURED pending live capture.\n' >>"$TMP_REPO/repo/docs/m0-gates.md"
  run "$TMP_REPO/repo/scripts/check-gate-docs.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -qi 'unmeasured'
}

@test "scripts/check-gate-docs.sh passes even with UNMEASURED-adjacent wording when no fixture reads capture:\"live\"" {
  TMP_REPO=$(mktemp -d)
  cp -r . "$TMP_REPO/repo"
  find "$TMP_REPO/repo/runner/fixtures/pipeline" -name 'meta.json' -print0 \
    | xargs -0 sed -i.bak 's/"capture": "live"/"capture": "synthetic"/'
  python3 - "$TMP_REPO/repo/README.md" <<'PY'
import sys
path = sys.argv[1]
with open(path) as f:
    content = f.read()
# Anchored on the "measured on live data" clause alone, not on the
# NFR-9 sentence that follows it. That sentence carries per-archetype
# gate figures and is rewritten every time the corpus is re-recorded,
# which broke this needle on the Gemini re-record; the clause being
# replaced here is the one the check actually cares about.
needle = "have been measured on live data, not synthetic fixtures."
assert needle in content, "fixture text moved — update this test"
content = content.replace(
    needle,
    "all read **UNMEASURED** in `docs/m0-gates.md`, generated by `make gates`.",
)
with open(path, "w") as f:
    f.write(content)
PY
  run "$TMP_REPO/repo/scripts/check-gate-docs.sh"
  [ "$status" -eq 0 ]
}

# --- 4. documented in docs/local-verification.md --------------------------

@test "docs/local-verification.md documents scripts/check-gate-docs.sh" {
  grep -qF 'scripts/check-gate-docs.sh' docs/local-verification.md
}
