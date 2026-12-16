#!/usr/bin/env bats
# Verifies the fix-session-persistence acceptance criteria that are
# properties of committed *text* rather than of a running stack:
#
#   1. Root README.md (not just frontend/README.md) documents that
#      localStorage token storage is a deliberate M1, single-tenant demo
#      choice, and that migrating to an httpOnly refresh cookie is
#      deferred.
#   2. frontend/src/stores/session.ts no longer claims a refresh cookie
#      exists (the httpOnly-cookie comment this task deleted must not
#      regress back in), and it actually persists to localStorage.
#   3. frontend/src/api/client.ts no longer sends the no-op
#      `credentials: 'include'`.
#   4. The ADR recording this decision exists.
#
# Run with: bats tests/fix_session_persistence.bats
# No absolute paths, no live network calls, no dependency on this host's
# environment beyond `bats` and `grep`, all invoked relative to the
# repository root so the suite is portable across machines.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- 1. Root README.md documents the localStorage/M1/deferred-httpOnly choice ---

@test "root README.md exists" {
  [ -f README.md ]
}

@test "root README.md mentions localStorage token persistence" {
  grep -qi 'localStorage' README.md
}

@test "root README.md states the localStorage choice is a deliberate M1 / single-tenant decision" {
  grep -qiE 'deliberate M1|M1, single-tenant|single-tenant demo choice' README.md
}

@test "root README.md states the httpOnly-cookie migration is deferred" {
  grep -qiE 'httpOnly.*(deferred|refresh cookie)|deferred.*httpOnly' README.md
}

@test "root README.md's session-persistence language is not confined to frontend/README.md" {
  # Regression guard for the specific QA rejection: an earlier iteration of
  # this task added the required language only to frontend/README.md, never
  # to the repo-root README.md that acceptance criterion 7 actually names.
  grep -qi 'localStorage' README.md
  grep -qiE 'deliberate M1|M1, single-tenant|single-tenant demo choice' README.md
}

# --- 2. session.ts: no false refresh-cookie claim, real persistence -----

@test "frontend/src/stores/session.ts does not claim a refresh httpOnly cookie exists" {
  ! grep -qiE 'refresh happens via an httpOnly cookie' frontend/src/stores/session.ts
}

@test "no comment under frontend/src claims a refresh cookie currently exists" {
  # Distinguishes a *current* claim ("refresh happens via ...") from this
  # task's own forward-looking references to a *future, deferred* migration
  # (e.g. "httpOnly-cookie migration this is deferring") by anchoring on the
  # present-tense phrasing the deleted comment used.
  ! grep -rqiE 'refresh happens via an? httpOnly cookie|refresh token as httpOnly' frontend/src
}

@test "frontend/src/stores/session.ts persists the access token to localStorage on setSession" {
  awk '/^[[:space:]]*setSession\(accessToken/{f=1} f{print} f && /^[[:space:]]*\},[[:space:]]*$/{exit}' frontend/src/stores/session.ts \
    | grep -q 'localStorage.setItem'
}

@test "frontend/src/stores/session.ts clears the access token from localStorage on clearSession" {
  awk '/^[[:space:]]*clearSession\(\) \{/{f=1} f{print} f && /^[[:space:]]*\},[[:space:]]*$/{exit}' frontend/src/stores/session.ts \
    | grep -q 'localStorage.removeItem'
}

# --- 3. client.ts: no-op credentials: 'include' removed ------------------

@test "frontend/src/api/client.ts does not send credentials: 'include'" {
  ! grep -q "credentials: 'include'" frontend/src/api/client.ts
}

# --- 4. ADR recording the decision exists ---------------------------------

@test "docs/adr records the localStorage-for-M1 / deferred-httpOnly-cookie decision" {
  ls docs/adr/*.md | xargs grep -liE 'localStorage' | xargs grep -liE 'httpOnly' >/dev/null
}
