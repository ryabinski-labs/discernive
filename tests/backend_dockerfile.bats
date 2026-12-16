#!/usr/bin/env bats
# Verifies the backend-scaffold acceptance criterion:
#   "backend/Dockerfile builds a static binary and the container runs as a
#   non-root user."
#
# Run with: bats tests/backend_dockerfile.bats
# No absolute paths. Static checks run with no live/network calls, same
# convention as tests/repo_scaffold.bats and tests/backend_lint_target.bats.
# The one test that actually builds the image is opt-in (skips unless
# BACKEND_QA_DOCKER_BUILD=1 is set) because it pulls base images over the
# network, which the repo's zero-network-call test convention forbids by
# default.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

@test "backend/Dockerfile exists" {
  [ -f backend/Dockerfile ]
}

@test "backend/Dockerfile builds via a multi-stage build (build stage, separate run stage)" {
  run grep -cE '^FROM .+ AS ' backend/Dockerfile
  [ "$status" -eq 0 ]
  [ "$output" -ge 2 ]
}

@test "backend/Dockerfile's build stage produces a static binary (CGO_ENABLED=0)" {
  build_run=$(grep -E '^RUN .*go build' backend/Dockerfile)
  [ -n "$build_run" ]
  echo "$build_run" | grep -q 'CGO_ENABLED=0'
}

@test "backend/Dockerfile's build stage targets ./cmd/api" {
  grep -E '^RUN .*go build' backend/Dockerfile | grep -q './cmd/api'
}

@test "backend/Dockerfile does not declare a root USER and either sets a non-root USER or inherits a nonroot base image" {
  # A literal "USER root" (or a numeric UID 0) would defeat the criterion
  # even if a later line tries to fix it.
  run grep -iE '^USER\s+(root|0)(:.*)?\s*$' backend/Dockerfile
  [ "$status" -ne 0 ]

  # The image must actually end up non-root: either an explicit non-root
  # USER directive, or a final-stage base image that already defaults to
  # one (e.g. gcr.io/distroless/*:nonroot, which sets USER 65532:65532 in
  # its own image config).
  has_user_directive=$(grep -icE '^USER\s+' backend/Dockerfile || true)
  final_stage_base=$(grep -E '^FROM ' backend/Dockerfile | tail -n1)

  if [ "$has_user_directive" -eq 0 ]; then
    echo "$final_stage_base" | grep -qi 'nonroot' \
      || { echo "no USER directive and final base image isn't a *:nonroot variant: $final_stage_base" >&2; return 1; }
  fi
}

@test "backend/Dockerfile's final run stage does not reuse the build stage (keeps the Go toolchain out of the runtime image)" {
  final_stage_base=$(grep -E '^FROM ' backend/Dockerfile | tail -n1)
  ! echo "$final_stage_base" | grep -qiE 'golang|AS build'
}

@test "backend/.dockerignore exists and excludes test/doc sources from the build context" {
  [ -f backend/.dockerignore ]
  grep -q '_test.go' backend/.dockerignore
}

@test "building backend/Dockerfile and running the container serves GET /healthz as a non-root user (opt-in, network required)" {
  if [ "${BACKEND_QA_DOCKER_BUILD:-0}" != "1" ]; then
    skip "set BACKEND_QA_DOCKER_BUILD=1 to run the real image build/run (pulls base images over the network)"
  fi

  engine=""
  if command -v podman >/dev/null 2>&1; then
    engine="podman"
  elif command -v docker >/dev/null 2>&1; then
    engine="docker"
  else
    skip "neither podman nor docker is available on this host"
  fi

  tag="backend-dockerfile-bats-test:latest"
  container="backend-dockerfile-bats-test"
  port="${BACKEND_QA_DOCKER_PORT:-23099}"

  run "$engine" build -t "$tag" backend
  [ "$status" -eq 0 ]

  "$engine" rm -f "$container" >/dev/null 2>&1 || true
  run "$engine" run -d --name "$container" -p "${port}:8080" -e APP_ENV=test "$tag"
  [ "$status" -eq 0 ]

  user=$("$engine" inspect "$container" --format '{{.Config.User}}')

  body=""
  for _ in $(seq 1 20); do
    if body=$(curl -s -f "http://localhost:${port}/healthz" 2>/dev/null); then
      break
    fi
    sleep 0.5
  done

  "$engine" rm -f "$container" >/dev/null 2>&1 || true
  "$engine" rmi -f "$tag" >/dev/null 2>&1 || true

  [ -n "$user" ]
  echo "$user" | grep -viq '^0$\|^root$\|^root:'

  [ "$body" = '{"status":"ok"}' ]
}
