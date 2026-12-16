#!/usr/bin/env bats
# Verifies the fix-recorder acceptance criteria at the shell level (AC4):
#   `make record PROJECT=samples/target-api FIXTURE=target-api` (the
#   documented argument form) reaches the SDK call path rather than exiting
#   on a usage error, and `make record` with no arguments still fails fast
#   on a clear usage error instead of ever reaching the SDK call path.
#
# Run with: bats tests/fix_recorder.bats
# No absolute paths, no live network calls (every model credential is
# explicitly unset for every invocation here, so the SDK call path fails
# immediately on its own config check rather than spending API credit), no
# dependency on this host's environment beyond `bats`, `make`, `npm`/`tsx`
# and `grep`, all invoked relative to the repository root so the suite is
# portable across machines.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# Unsetting *every* provider credential, not just the one the default
# provider reads. `make record` drives a real recording: a developer whose
# shell holds a key for the other provider would otherwise have this suite
# spend credit and overwrite runner/fixtures/pipeline/target-api. Unsetting
# only ANTHROPIC_API_KEY was safe when it was the only credential and stopped
# being safe the moment a second provider existed.
no_model_credentials() {
  env -u ANTHROPIC_API_KEY -u GEMINI_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN "$@"
}

# --- 1. `make record` with no PROJECT/FIXTURE fails on a usage error, ----
# --- before ever reaching the SDK call path -------------------------------

@test "make record with no arguments fails fast with a usage message, never invoking npm/tsx" {
  run no_model_credentials make record
  [ "$status" -ne 0 ]
  echo "$output" | grep -qF 'Usage: make record PROJECT=<path-to-project> FIXTURE=<fixture-id>'
  # The old bug's failure mode (a CLI usage error from record-command.ts's
  # own required-flag parsing) must not be how this fails anymore — it
  # should never get far enough to invoke the CLI at all.
  ! echo "$output" | grep -qF 'npm run cli'
}

@test "make record with only PROJECT set (no FIXTURE) still fails on the Makefile usage guard" {
  run no_model_credentials make record PROJECT=samples/target-api
  [ "$status" -ne 0 ]
  echo "$output" | grep -qF 'Usage: make record PROJECT=<path-to-project> FIXTURE=<fixture-id>'
}

# --- 2. `make record PROJECT=... FIXTURE=...` reaches the SDK call path --
# --- (AC4) — it must fail only on the missing model credential, never on --
# --- argument parsing ------------------------------------------------------

@test "make record PROJECT=samples/target-api FIXTURE=target-api reaches the SDK call path, not a usage error" {
  run no_model_credentials make record PROJECT=samples/target-api FIXTURE=target-api
  [ "$status" -ne 0 ]
  # It must have actually invoked the CLI...
  echo "$output" | grep -qF 'npm run cli -- record --project ../samples/target-api --fixture target-api'
  # ...and the failure must be the SDK call path's own credential check,
  # never a --project/--fixture usage error (the old bug) and never the
  # Makefile's own guard message (that only fires when an argument is
  # missing, which it is not here).
  echo "$output" | grep -qi 'API_KEY is not set'
  # Each of these is written as an explicit if/return rather than
  # `! echo ... | grep -q ...`: under `set -e` a pipeline negated by a
  # leading `!` is exempt from the errexit check, so unless it happens to be
  # the last statement in the test body it asserts nothing at all. Two of
  # the three below were in exactly that position.
  if echo "$output" | grep -qF 'Usage: make record PROJECT=<path-to-project> FIXTURE=<fixture-id>'; then
    echo "make record printed the Makefile usage guard despite both arguments being supplied" >&2
    return 1
  fi
  if echo "$output" | grep -qi 'required option'; then
    echo "make record failed on a CLI required-option error (the original bug) rather than the credential check" >&2
    return 1
  fi
  if echo "$output" | grep -qi 'unknown option'; then
    echo "make record failed on a CLI unknown-option error (the original bug) rather than the credential check" >&2
    return 1
  fi
}

# The credential named must be the one the configured provider actually
# reads. A run configured for Gemini that fails with "ANTHROPIC_API_KEY is
# not set" sends the operator to set a key this run will never read — they
# set it, re-run, and get the identical error with no new information.
# `requireActiveModelApiKey` exists to prevent exactly that, and this is the
# test that would notice if a later change routed around it.

@test "make record names the credential the default provider reads, not a retired one" {
  run no_model_credentials make record PROJECT=samples/target-api FIXTURE=target-api
  [ "$status" -ne 0 ]
  echo "$output" | grep -qi 'GEMINI_API_KEY is not set'
  ! echo "$output" | grep -qi 'ANTHROPIC_API_KEY is not set'
}

# This used to assert the mirror case: RUNNER_MODEL_PROVIDER=anthropic named
# ANTHROPIC_API_KEY, proving the dispatch was on the configured provider
# rather than hard-coded. There is one provider now, so the mirror case is
# instead that `anthropic` is refused by name — which is the same property
# (the configured value is read and acted on) and additionally the thing an
# operator with a stale deployment config needs to see.
@test "make record refuses a retired provider by name instead of silently running another" {
  run no_model_credentials env RUNNER_MODEL_PROVIDER=anthropic \
    make record PROJECT=samples/target-api FIXTURE=target-api
  [ "$status" -ne 0 ]
  echo "$output" | grep -qi 'RUNNER_MODEL_PROVIDER must be one of gemini'
  ! echo "$output" | grep -qi 'ANTHROPIC_API_KEY is not set'
}

# --- 3. The removed --prompt flag is gone from the command surface -------

@test "record-command.ts no longer declares a --prompt flag" {
  ! grep -qE "name:\s*'prompt'" runner/src/record/record-command.ts
}
