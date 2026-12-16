#!/usr/bin/env bats
# Verifies the m0-auth-spike acceptance criteria:
#   docs/m0-auth-spike.md records the outcome, exact command, SDK version,
#   whether ANTHROPIC_API_KEY was unset, the quoted assistant text, the
#   observed non-zero total_cost_usd, and the total live spend (under $15);
#   and that the spike script runner/scripts/auth-spike.ts is never wired
#   into anything `make test` or CI would run.
#
# The spike script itself was deleted with `@anthropic-ai/claude-agent-sdk`.
# This suite is kept and still enforced for two reasons. The document is the
# only record of how the Anthropic-era corpus in docs/m0-verdict.md's
# before/after table was paid for, so the facts it must state are still facts
# worth pinning. And the "never wired into anything CI runs" assertions are
# now stronger, not weaker: they hold against the file's absence, and they are
# what would notice a live-spend script being reintroduced under the same
# name. The one test that required the script to exist is replaced below by
# one requiring that it does not.
#
# Run with: bats tests/m0_auth_spike.bats
# No absolute paths, no live network calls, no dependency on this host's
# environment beyond `bats` and `grep`, all invoked relative to the
# repository root so the suite is portable across machines.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- 1. docs/m0-auth-spike.md exists and records the required facts ------

@test "docs/m0-auth-spike.md exists" {
  [ -f docs/m0-auth-spike.md ]
}

@test "docs/m0-auth-spike.md records an outcome (SUCCESS or FAILURE)" {
  grep -qE 'Outcome:.*(SUCCESS|FAILURE)' docs/m0-auth-spike.md
}

@test "docs/m0-auth-spike.md records the exact command that was run" {
  grep -qF 'auth-spike.ts' docs/m0-auth-spike.md
  grep -qF 'npx tsx' docs/m0-auth-spike.md
}

@test "docs/m0-auth-spike.md records the SDK version" {
  grep -qE '0\.3\.[0-9]+' docs/m0-auth-spike.md
}

@test "docs/m0-auth-spike.md states whether ANTHROPIC_API_KEY was unset" {
  grep -qi 'ANTHROPIC_API_KEY' docs/m0-auth-spike.md
  grep -qi 'unset' docs/m0-auth-spike.md
}

# --- 2. On success: quoted assistant text + non-zero cost + auth flow ----

@test "docs/m0-auth-spike.md quotes the real assistant message text" {
  grep -qF 'AUTH SPIKE OK' docs/m0-auth-spike.md
}

@test "docs/m0-auth-spike.md documents a non-zero total_cost_usd" {
  grep -qE 'total_cost_usd.{0,40}0\.[0-9]*[1-9]' docs/m0-auth-spike.md
}

@test "docs/m0-auth-spike.md documents step by step how the runner authenticates on the host" {
  grep -qi 'keychain' docs/m0-auth-spike.md
  grep -qi 'must NOT be set' docs/m0-auth-spike.md
}

# --- 4. Total live spend is recorded and under the $15 budget ------------

@test "docs/m0-auth-spike.md records a total live spend under \$15" {
  run grep -iA2 'Total live spend' docs/m0-auth-spike.md
  [ "$status" -eq 0 ]
  amount=$(echo "$output" | grep -oE '\$[0-9]+\.[0-9]+' | head -1 | tr -d '$')
  [ -n "$amount" ]
  awk -v n="$amount" 'BEGIN { exit !(n < 15) }'
}

# --- 5. No committed test or CI step invokes the spike path --------------

@test "runner/package.json does not wire up the auth spike script" {
  ! grep -q 'auth-spike' runner/package.json
}

@test "Makefile does not wire up the auth spike script" {
  ! grep -q 'auth-spike' Makefile
}

@test "runner/vitest.config.ts does not reference the auth spike script" {
  ! grep -q 'auth-spike' runner/vitest.config.ts
}

@test "no GitHub Actions workflow references the auth spike script" {
  ! grep -rq 'auth-spike' .github/workflows/ 2>/dev/null
}

@test "no committed runner source or test file imports the auth spike script" {
  ! grep -rq 'auth-spike' runner/src/
}

@test "the auth spike script is gone, along with the SDK it exercised" {
  [ ! -f runner/scripts/auth-spike.ts ] \
    || { echo "runner/scripts/auth-spike.ts is back — it drives a live, billed model call and must not be committed" >&2; return 1; }
  ! grep -q '@anthropic-ai/claude-agent-sdk' runner/package.json \
    || { echo "runner/package.json still depends on @anthropic-ai/claude-agent-sdk" >&2; return 1; }
}

@test "docs/m0-auth-spike.md is marked historical so it is not read as current behaviour" {
  grep -qi 'HISTORICAL' docs/m0-auth-spike.md \
    || { echo "docs/m0-auth-spike.md describes a dependency the runner no longer has and does not say so" >&2; return 1; }
}
