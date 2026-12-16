#!/usr/bin/env bats
# Verifies the samples-compose task's acceptance criteria:
#   1. `docker compose --profile samples up -d` (against
#      docker-compose.samples.yml) starts target-api, reachable from a
#      container on its network by service name and from the host on 7102.
#   2. `docker compose up` (the plain docker-compose.yml, no profile)
#      starts no target container, and no platform service declares a
#      depends_on on a target.
#   3. The dev allowlist (backend/internal/safety) contains target-web,
#      target-api and target-cli.
#   4. docker-compose.samples.yml's header stays an accurate index of the
#      file: it names every target service defined below it, and explains
#      the samples-profile opt-in and the default-stack isolation. (The
#      original AC read "...documents that target-web and target-cli are
#      added by their own, later tasks"; those tasks have landed.)
#   5. README.md documents both compose files, the profile flag, and why
#      targets are network-isolated from the platform.
#
# Static checks (grep/config-parse) always run, no daemon required. The
# checks that actually build+run containers are opt-in via
# SAMPLES_COMPOSE_QA_LIVE=1, same convention as tests/target_api_sample.bats
# and tests/backend_dockerfile.bats, because they pull/build images.
#
# Run with: bats tests/samples_compose.bats

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- static: docker-compose.samples.yml shape ----------------------------

@test "docker-compose.samples.yml exists and defines target-api" {
  [ -f docker-compose.samples.yml ]
  grep -qE '^  target-api:' docker-compose.samples.yml
}

@test "target-api carries profiles: [\"samples\"]" {
  block=$(awk '/^  target-api:/{f=1;next} f&&/^  [a-z]/{f=0} f{print}' docker-compose.samples.yml)
  echo "$block" | grep -q 'profiles' \
    || { echo "target-api has no profiles: entry — it would start on a bare 'docker compose up'" >&2; return 1; }
  echo "$block" | grep -q 'samples' \
    || { echo "target-api's profiles: entry does not name 'samples'" >&2; return 1; }
}

@test "target-api publishes port 7102 to the host (default, overridable)" {
  block=$(awk '/^  target-api:/{f=1;next} f&&/^  [a-z]/{f=0} f{print}' docker-compose.samples.yml)
  echo "$block" | grep -qE '7102[}"]?:7102' \
    || { echo "target-api's ports: entry does not default to 7102:7102" >&2; return 1; }
}

@test "target-api is on its own network, not the platform's default network" {
  block=$(awk '/^  target-api:/{f=1;next} f&&/^  [a-z]/{f=0} f{print}' docker-compose.samples.yml)
  echo "$block" | grep -q 'networks:' \
    || { echo "target-api declares no explicit networks: — it would join the compose default network" >&2; return 1; }
  grep -qE '^networks:' docker-compose.samples.yml \
    || { echo "docker-compose.samples.yml declares no top-level networks:" >&2; return 1; }
}

@test "docker-compose.samples.yml declares no depends_on outside of comments (targets never depend on platform services or each other)" {
  hit=$(grep -vE '^\s*#' docker-compose.samples.yml | grep 'depends_on' || true)
  [ -z "$hit" ] \
    || { echo "docker-compose.samples.yml declares a depends_on — targets must not depend on platform services" >&2; return 1; }
}

# Originally: "the header documents that target-web and target-cli are added
# by their own, later tasks". Those tasks have since landed and all three
# targets are defined here, so the scaffolding-era wording is gone and the
# assertion that looked for it could never pass again. The durable property
# underneath it is that the header stays an accurate index of the file: every
# target the file actually defines is named up top, and the header still
# explains why none of them join the default stack.
@test "docker-compose.samples.yml's header names every target service the file defines, and why none join the default stack" {
  header=$(head -n 60 docker-compose.samples.yml)
  for service in $(grep -oE '^  target-[a-z]+:' docker-compose.samples.yml | tr -d ' :'); do
    echo "$header" | grep -qi "$service" \
      || { echo "docker-compose.samples.yml defines '$service' but its header does not name it" >&2; return 1; }
  done
  echo "$header" | grep -qiE 'profiles|profile samples' \
    || { echo "header does not explain the samples profile opt-in" >&2; return 1; }
  echo "$header" | grep -qiE 'not part of the default|never will be|isolat' \
    || { echo "header does not explain that targets stay out of the default stack" >&2; return 1; }
}

# --- static: docker-compose.yml never references a target ---------------

@test "docker-compose.yml declares no depends_on on any target-* service" {
  # There was a `! grep -qE 'depends_on:\s*$' docker-compose.yml || true`
  # here. It was dead twice over — a `!`-negated command is exempt from
  # `set -e`, and the trailing `|| true` discarded the status again — and it
  # was also wrong on its face: the platform stack legitimately declares
  # depends_on between its own services, so a bare match on that key says
  # nothing about targets either way. The `refs` check below is the real
  # assertion and covers every form of reference, not just depends_on.
  #
  # A platform service referencing a target by name at all (build context,
  # depends_on, or otherwise) would show up here; only comments should.
  refs=$(grep -vE '^\s*#' docker-compose.yml | grep -E 'target-web|target-api|target-cli' || true)
  [ -z "$refs" ] || { echo "docker-compose.yml references a target outside of comments: $refs" >&2; return 1; }
}

# --- static: dev allowlist has all three hostnames -----------------------

@test "backend/internal/safety/rulesdata/default_rules.yaml's dev_hosts allowlist contains target-web, target-api and target-cli" {
  f=backend/internal/safety/rulesdata/default_rules.yaml
  [ -f "$f" ]
  for host in target-web target-api target-cli; do
    grep -qE "^\s*-\s*${host}\s*\$" "$f" \
      || { echo "dev_hosts is missing ${host}" >&2; return 1; }
  done
}

@test "hostname rejection hint references the correct port for each sample target" {
  f=backend/internal/safety/hostname.go
  grep -q 'target-web:7101' "$f"
  grep -q 'target-api:7102' "$f"
  grep -q 'target-cli:7103' "$f"
}

# --- static: README documents both compose files -------------------------

@test "README.md documents docker-compose.samples.yml, the --profile flag, and network isolation" {
  grep -q 'docker-compose.samples.yml' README.md
  grep -q -- '--profile samples' README.md
  grep -qiE 'isolat' README.md
}

# --- live: actually bring the stack up and prove reachability -----------

@test "docker compose --profile samples up starts target-api, reachable by service name and from the host on 7102; plain docker compose up starts none" {
  if [ "${SAMPLES_COMPOSE_QA_LIVE:-0}" != "1" ]; then
    skip "set SAMPLES_COMPOSE_QA_LIVE=1 to build+run the real stack"
  fi

  engine=""
  if command -v podman >/dev/null 2>&1; then
    engine="podman"
  elif command -v docker >/dev/null 2>&1; then
    engine="docker"
  else
    skip "neither podman nor docker is available on this host"
  fi

  cleanup() {
    $engine compose -f docker-compose.samples.yml --profile samples down >/dev/null 2>&1 || true
  }
  trap cleanup EXIT

  run $engine compose -f docker-compose.samples.yml --profile samples up -d --build
  [ "$status" -eq 0 ]

  up=0
  for _ in $(seq 1 30); do
    if curl -s -f "http://localhost:7102/healthz" >/dev/null 2>&1; then
      up=1
      break
    fi
    sleep 0.5
  done
  [ "$up" -eq 1 ]

  run $engine run --rm --network sample-targets curlimages/curl:latest -s -f http://target-api:7102/healthz
  [ "$status" -eq 0 ]
  [[ "$output" == *'"status":"ok"'* ]]

  # A bare `docker compose up` (no -f, no --profile) against the platform
  # file alone must not reference or start a target.
  run $engine compose config --services
  [ "$status" -eq 0 ]
  [[ "$output" != *"target-api"* ]]
}
