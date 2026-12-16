#!/usr/bin/env bats
# Verifies the repository-scaffold acceptance criteria:
#   docs/CONVENTIONS.md, Makefile contract, README.md, .gitignore.
#
# Run with: bats tests/repo_scaffold.bats
# No absolute paths, no live network calls, no dependency on this host's
# environment beyond `bats`, `make`, `grep` and `awk`, all invoked relative
# to the repository root so the suite is portable across machines.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- 1. docs/CONVENTIONS.md sections -----------------------------------

@test "docs/CONVENTIONS.md exists" {
  [ -f docs/CONVENTIONS.md ]
}

@test "docs/CONVENTIONS.md has all required sections" {
  for heading in "Repository layout" "Naming" "Hard invariants" "Error handling" "Testing" "UI rules" "Working rules"; do
    grep -qE "^#+ ${heading}\$" docs/CONVENTIONS.md \
      || { echo "missing section: ${heading}" >&2; return 1; }
  done
}

# --- 2. `make help` lists exactly the required targets ------------------

# The scaffold's original target set, plus the three targets added by the
# Makefile's own documented EXCEPTION blocks. The Makefile is frozen — "no
# later task edits this file" — and this test is the tripwire proving it.
# A tripwire has to be updated when the freeze is *legitimately* amended,
# or it fails permanently and stops distinguishing an approved amendment
# from an unapproved edit, which is exactly what had happened here.
#
#   test-bats        EXCEPTION 2, task `ci-workflow` (operator-directed)
#   qa-e2e           see below
#   clean-containers EXCEPTION 5, docs/adr/0013-clean-containers-target.md
#
# Adding a target to this list without a corresponding EXCEPTION block in
# the Makefile header is the thing that must not pass review.
@test "make help lists exactly the required targets, nothing else" {
  run make help
  [ "$status" -eq 0 ]
  # first column of each output line is the target name
  got=$(echo "$output" | awk '{print $1}' | sort)
  want=$(printf '%s\n' up down test test-go test-runner test-web test-bats \
    lint generate record gates seed qa-e2e clean-containers | sort)
  [ "$got" = "$want" ]
}

@test "every target beyond the original scaffold set is covered by an EXCEPTION block in the Makefile header" {
  run make help
  [ "$status" -eq 0 ]
  original=" up down test test-go test-runner test-web lint generate record gates seed "
  header=$(awk '/^SHELL :=/{exit} {print}' Makefile)
  for target in $(echo "$output" | awk '{print $1}'); do
    case "$original" in *" $target "*) continue ;; esac
    echo "$header" | grep -Fq "$target" \
      || { echo "target '$target' is not named by any EXCEPTION block in the Makefile header — the freeze contract requires one" >&2; return 1; }
  done
}

@test "make help does not list help itself as a target" {
  run make help
  [ "$status" -eq 0 ]
  ! echo "$output" | awk '{print $1}' | grep -qx 'help'
}

# --- 3. `make test` invokes test-go, test-runner, test-web; no live/network flags ---

# test-bats joined this list under the Makefile's EXCEPTION 2 (task
# `ci-workflow`), so the offline end-to-end proof actually runs as part of
# `make test` rather than resting on its own README.
@test "make test depends on exactly test-go, test-runner, test-web, test-bats" {
  deps=$(awk -F: '/^test:[^-]/{print $2; exit}' Makefile | sed -E 's/##.*//' | xargs)
  [ "$deps" = "test-go test-runner test-web test-bats" ]
}

@test "make -n test passes no live/network flags to any subsystem" {
  run make -n test
  [ "$status" -eq 0 ]
  # Guard against a flag re-introducing a live/network call in any recipe
  # this target reaches. Case-insensitive: --live, --network, --record, etc.
  ! echo "$output" | grep -qiE -- '--(live|network|record)\b'
}

@test "make -n test-go, test-runner, test-web individually pass no live/network flags" {
  for t in test-go test-runner test-web; do
    run make -n "$t"
    [ "$status" -eq 0 ]
    if echo "$output" | grep -qiE -- '--(live|network|record)\b'; then
      echo "live/network flag found in 'make -n $t': $output" >&2
      return 1
    fi
  done
}

# --- 4. gates / record / up invoke the contracted commands --------------

@test "make -n gates invokes backend/cmd/harness" {
  run make -n gates
  [ "$status" -eq 0 ]
  echo "$output" | grep -q 'cd backend'
  echo "$output" | grep -q '\./cmd/harness'
}

@test "make -n record invokes the runner CLI record subcommand" {
  run make -n record
  [ "$status" -eq 0 ]
  echo "$output" | grep -Eq "runner.*record|record.*runner|npm run cli -- record"
}

@test "make -n up invokes docker compose up" {
  run make -n up
  [ "$status" -eq 0 ]
  echo "$output" | grep -Eq 'docker compose up'
}

@test "make -n down invokes docker compose down" {
  run make -n down
  [ "$status" -eq 0 ]
  echo "$output" | grep -Eq 'docker compose down'
}

# --- 5. README.md headings ----------------------------------------------

@test "README.md has all required headings" {
  for heading in "Stack" "Setup" "Environment variables" "Endpoints" "Running a live vs replayed run"; do
    grep -qE "^#+ ${heading}\$" README.md \
      || { echo "missing heading: ${heading}" >&2; return 1; }
  done
}

# --- 6. .gitignore patterns ----------------------------------------------

@test ".gitignore ignores node_modules" {
  grep -qE '(^|/)node_modules/?$' .gitignore
}

@test ".gitignore ignores dist" {
  grep -qE '(^|/)dist/?$' .gitignore
}

@test ".gitignore ignores .env" {
  grep -qxF '.env' .gitignore
}

@test ".gitignore ignores *.tfstate" {
  grep -qxF '*.tfstate' .gitignore
}

@test ".gitignore ignores *.tfstate.backup" {
  grep -qxF '*.tfstate.backup' .gitignore
}

@test ".gitignore ignores runner/.cache" {
  grep -qE '^runner/\.cache/?$' .gitignore
}

@test "git actually ignores a file under runner/.cache" {
  mkdir -p runner/.cache
  touch runner/.cache/probe.tmp
  run git check-ignore -q runner/.cache/probe.tmp
  status_code="$status"
  rm -f runner/.cache/probe.tmp
  rmdir runner/.cache 2>/dev/null || true
  [ "$status_code" -eq 0 ]
}
