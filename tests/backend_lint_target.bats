#!/usr/bin/env bats
# Pins docs/adr/0002-backend-lint-golangci.md: the `lint` target's backend
# recipe line must invoke golangci-lint (on top of go vet + gofmt), not just
# the pre-golangci-lint subset. Regresses if a future edit quietly drops
# golangci-lint back out of the backend line.
#
# Run with: bats tests/backend_lint_target.bats
# No absolute paths, no live network calls — invoked relative to the
# repository root, same convention as tests/repo_scaffold.bats.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

@test "backend/.golangci.yml exists" {
  [ -f backend/.golangci.yml ]
}

@test "make -n lint's backend recipe line invokes golangci-lint run" {
  run make -n lint
  [ "$status" -eq 0 ]
  backend_line=$(echo "$output" | grep -E '^cd backend')
  [ -n "$backend_line" ]
  echo "$backend_line" | grep -q 'golangci-lint run'
}

@test "make -n lint's backend recipe line still runs go vet and gofmt" {
  run make -n lint
  [ "$status" -eq 0 ]
  backend_line=$(echo "$output" | grep -E '^cd backend')
  echo "$backend_line" | grep -q 'go vet ./...'
  echo "$backend_line" | grep -q 'gofmt -l'
}

@test "the backend lint checks are &&-chained, not independent lines that swallow failures" {
  run make -n lint
  [ "$status" -eq 0 ]
  backend_line=$(echo "$output" | grep -E '^cd backend')
  # Exactly one recipe line for backend, three checks joined by &&, so a
  # failure in go vet or gofmt short-circuits before golangci-lint runs
  # (and `make lint` fails the whole target either way).
  [ "$(echo "$backend_line" | grep -o '&&' | wc -l | tr -d ' ')" -ge 2 ]
}

@test "golangci-lint run ./... is clean against backend/.golangci.yml" {
  if ! command -v golangci-lint >/dev/null 2>&1; then
    skip "golangci-lint not installed on this host"
  fi
  run bash -c 'cd backend && golangci-lint run ./...'
  [ "$status" -eq 0 ]
}

@test "go vet and gofmt pass standalone (the subset golangci-lint superset must not regress)" {
  run bash -c 'cd backend && go vet ./... && test -z "$(gofmt -l .)"'
  [ "$status" -eq 0 ]
}
