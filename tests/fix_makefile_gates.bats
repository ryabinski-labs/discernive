#!/usr/bin/env bats
# Verifies the fix-makefile-gates acceptance criteria:
#   Makefile `gates` recipe runs inside backend/, the header records the
#   permitted exception, docs/CONVENTIONS.md matches character for
#   character, and no root go.mod was introduced.
#
# Run with: bats tests/fix_makefile_gates.bats
# No absolute paths, no live network calls, no dependency on this host's
# environment beyond `bats`, `make` and `grep`, all invoked relative to the
# repository root so the suite is portable across machines.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- 1. Makefile `gates` recipe runs inside backend/ ---------------------

@test "Makefile gates recipe is exactly 'cd backend && go run ./cmd/harness'" {
  recipe=$(awk '/^gates:/{found=1; next} found && /^\t/{print; exit} found && /^[a-zA-Z]/{exit}' Makefile | sed -E 's/^\t//')
  [ "$recipe" = "cd backend && go run ./cmd/harness" ]
}

@test "no occurrence of 'go run ./backend/cmd/harness' remains in Makefile" {
  ! grep -Fq 'go run ./backend/cmd/harness' Makefile
}

@test "no occurrence of 'go run ./backend/cmd/harness' remains in docs/CONVENTIONS.md" {
  ! grep -Fq 'go run ./backend/cmd/harness' docs/CONVENTIONS.md
}

@test "make -n gates cd's into backend and runs go run ./cmd/harness" {
  run make -n gates
  [ "$status" -eq 0 ]
  echo "$output" | grep -Eq 'cd backend'
  echo "$output" | grep -Fq './cmd/harness'
}

# Written when backend/cmd/harness had no sources yet, so it asserted only
# that `make gates` got far enough to fail on *missing code* rather than on
# module resolution. The harness has since landed, so the recipe now
# succeeds — and asserting a non-zero exit turned this into a test that
# fails precisely because the thing it guards started working.
@test "make gates resolves the backend module (no go.mod resolution failure)" {
  run make gates
  # The old bug failed with "go.mod file not found" because go run resolved
  # against a module rooted at the repo root, which has no go.mod. That
  # error string must never reappear.
  # if/return rather than `! echo ... | grep`: a negated pipeline is exempt
  # from `set -e`, and this is not the last line, so the one string this
  # test exists to catch was never actually being checked.
  if echo "$output" | grep -qi 'go.mod file not found'; then
    echo "make gates failed with the original module-resolution error: $output" >&2
    return 1
  fi
  [ "$status" -eq 0 ] || { echo "make gates failed for a reason other than module resolution: $output" >&2; return 1; }
}

# --- 2. Makefile header records the permitted exception ------------------

@test "Makefile header names this task as the one permitted exception to the no-later-edits rule" {
  grep -qE '^# EXCEPTION:.*fix-makefile-gates' Makefile
}

@test "Makefile header states the no-later-edits rule otherwise still holds" {
  grep -qiE 'no-later-edits rule otherwise still holds|rule above.*otherwise still holds|otherwise still holds' Makefile
}

# --- 3. docs/CONVENTIONS.md table row matches the Makefile recipe --------

@test "docs/CONVENTIONS.md gates table row command matches the Makefile recipe character for character" {
  makefile_recipe=$(awk '/^gates:/{found=1; next} found && /^\t/{print; exit} found && /^[a-zA-Z]/{exit}' Makefile | sed -E 's/^\t//')
  docs_cmd=$(grep -E '^\| `gates`' docs/CONVENTIONS.md | sed -E 's/^\| `gates` \| `([^`]*)`.*/\1/')
  [ -n "$docs_cmd" ]
  [ "$docs_cmd" = "$makefile_recipe" ]
}

# --- 4. No root go.mod ----------------------------------------------------

@test "no go.mod file exists at the repository root" {
  [ ! -f go.mod ]
}

# --- 5. make help target set is unchanged ---------------------------------

# This task changed only the `gates` recipe's working directory, so it must
# not have touched the target set. tests/repo_scaffold.bats owns the
# canonical list and the "every extra target has an EXCEPTION block" rule;
# this is the narrower guard that `gates` itself is still one of them and
# arrived without dragging a new target in.
@test "make help still lists gates and the rest of the original scaffold target set" {
  run make help
  [ "$status" -eq 0 ]
  got=$(echo "$output" | awk '{print $1}' | sort)
  for target in up down test test-go test-runner test-web lint generate record gates seed; do
    echo "$got" | grep -qx "$target" \
      || { echo "make help no longer lists '$target'" >&2; return 1; }
  done
}
