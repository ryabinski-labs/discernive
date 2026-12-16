#!/usr/bin/env bash
# Force the runner's fixture-replay mode for the rest of the CI job.
#
# On a GitHub-hosted runner the job environment was born empty, so "no model
# credential is set" was free and CI spending zero API credit (docs/CONVENTIONS.md
# Testing: "No test makes a live model call") held by construction. A self-hosted
# runner is a persistent machine whose service environment somebody may have
# exported a model credential into, for entirely good reasons. That environment
# is inherited by every step of this job — including `make test-runner` and the
# docker-compose stack `make test-bats` brings up — and runner/src decides replay
# vs. live purely on whether the credential is set:
#
#   run-command.ts:195
#   replayMode = forceReplay || apiKey === undefined || apiKey.trim().length === 0
#
# So a credential leaking in from the host silently flips CI from replaying
# fixtures to driving live model runs: real money, non-deterministic results, and
# a hard invariant broken with nothing in the log saying so. Emptying the values
# here is enough — the check above treats empty exactly as unset, so this pins
# replay rather than merely detecting the problem.
#
# This lives in a script rather than inline in ci.yml on purpose: the credential
# env var names must not appear anywhere in that file (tests/check_gate_docs.bats
# "ci.yml never references ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN"), and
# that guard is worth keeping intact.
set -euo pipefail

if [ -z "${GITHUB_ENV:-}" ]; then
  echo "This script only makes sense inside a GitHub Actions job (GITHUB_ENV is unset)." >&2
  exit 1
fi

# Every credential that can put the runner into live mode, not just the
# Anthropic one. `RUNNER_MODEL_PROVIDER` defaults to gemini, so a self-hosted
# host exporting GEMINI_API_KEY — the common case now, since it is the key a
# developer needs locally — is exactly what this script exists to neutralise.
# A list that lags the provider set fails silently and expensively: CI goes on
# reporting green while spending real credit on non-deterministic live runs.
for var in ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN GEMINI_API_KEY; do
  # Never echo the value, only whether there was one. A self-hosted host
  # carrying a credential is a finding worth seeing in the log.
  if [ -n "${!var:-}" ]; then
    echo "::warning::$var was set in this self-hosted runner's environment. Emptying it for this job so tests replay fixtures instead of spending API credit. Consider removing it from the runner service environment."
  fi
  echo "$var=" >> "$GITHUB_ENV"
done

echo "Runner pinned to fixture-replay mode for every subsequent step."
