#!/usr/bin/env bats
# Covers scripts/ci/join-compose-network.sh and the two contracts around it.
#
# The bug being guarded: CI's self-hosted pool runs each job inside a container
# with the host docker socket mounted, so `docker compose` publishes ports on
# the *outer* host and `localhost:<published>` from a step is nothing. The job
# reaches the stack by joining the compose network and addressing services by
# name — and must leave again before `docker compose down`, because docker
# refuses to remove a network that still has an endpoint attached, so a
# forgotten detach turns `down` into a silent no-op that strands the network
# for the next run on the same host.
#
# Run with: bats tests/ci_compose_network.bats
# Static and hermetic: nothing here starts a container, reaches the network, or
# touches this host's docker state. The one behaviour that genuinely needs a
# container — the join itself — is exercised by CI running on the pool.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# --- 1. usage --------------------------------------------------------------

@test "join-compose-network rejects an unknown action" {
  run ./scripts/ci/join-compose-network.sh attach testing-platform_default
  [ "$status" -eq 2 ]
  echo "$output" | grep -qF 'usage:'
}

@test "join-compose-network rejects a missing network name" {
  run ./scripts/ci/join-compose-network.sh join
  [ "$status" -eq 2 ]
  echo "$output" | grep -qF 'usage:'
}

# --- 2. off a containerised runner it is a no-op, in both directions -------
# A developer's laptop and a plain VM runner both land here: published ports
# really are on the loopback, there is nothing to join, and nothing to strand.
# It must not fail the job, and must not touch docker at all.

@test "join is a silent no-op when this host is not containerised" {
  if [ -f /.dockerenv ] || [ -f /run/.containerenv ]; then
    skip "this host is itself containerised; the no-op path cannot be observed here"
  fi
  run ./scripts/ci/join-compose-network.sh join testing-platform_default
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'not containerised'
}

@test "leave is a silent no-op when this host is not containerised" {
  if [ -f /.dockerenv ] || [ -f /run/.containerenv ]; then
    skip "this host is itself containerised; the no-op path cannot be observed here"
  fi
  run ./scripts/ci/join-compose-network.sh leave testing-platform_default
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'not containerised'
}

# Podman writes /run/.containerenv where docker writes /.dockerenv, and
# tests/e2e_offline_run.bats runs under whichever engine is installed. Checking
# only docker's marker would treat a podman job as a plain host and skip the
# join it needs — which is silent, and shows up as an unreachable service much
# later.
@test "containerisation is detected under podman as well as docker" {
  grep -qF '/run/.containerenv' scripts/ci/join-compose-network.sh
  grep -qF '/.dockerenv' scripts/ci/join-compose-network.sh
}

# --- 3. every teardown detaches before it downs ----------------------------

@test "ci.yml tears the stack down through the stop script, never a bare compose down" {
  # A bare `docker compose down` here is the regression: it succeeds off the
  # pool and strands the network on it. Written as an explicit if/return
  # because a `!`-negated command is exempt from `set -e`, so in any position
  # but the last one in the body it would assert nothing.
  if grep -qE '^\s+run: docker compose down\s*$' .github/workflows/ci.yml; then
    echo ".github/workflows/ci.yml tears the stack down with a bare 'docker compose down'" >&2
    return 1
  fi
  [ "$(grep -cF 'run: scripts/ci/stop-dynamodb-local.sh' .github/workflows/ci.yml)" -eq 2 ]
}

@test "stop-dynamodb-local detaches before it downs" {
  # Code lines only — this file's header comment names both operations while
  # explaining why the order matters, and matching those would assert nothing.
  code="$BATS_TEST_TMPDIR/stop.code"
  grep -vE '^\s*#' scripts/ci/stop-dynamodb-local.sh > "$code"
  leave_line="$(grep -n 'join-compose-network.sh" leave' "$code" | head -1 | cut -d: -f1)"
  down_line="$(grep -n '^docker compose down' "$code" | head -1 | cut -d: -f1)"
  [ -n "$leave_line" ]
  [ -n "$down_line" ]
  [ "$leave_line" -lt "$down_line" ]
}

@test "stop-stack-for-qa-e2e detaches before it downs" {
  # The qa-e2e stack is the largest one CI brings up, so a forgotten detach
  # here strands the network with the most services still attached to it.
  code="$BATS_TEST_TMPDIR/stop-qa-e2e.code"
  grep -vE '^\s*#' scripts/ci/stop-stack-for-qa-e2e.sh > "$code"
  leave_line="$(grep -n 'join-compose-network.sh" leave' "$code" | head -1 | cut -d: -f1)"
  down_line="$(grep -n '^docker compose down' "$code" | head -1 | cut -d: -f1)"
  [ -n "$leave_line" ]
  [ -n "$down_line" ]
  [ "$leave_line" -lt "$down_line" ]
}

# The bats teardown is the other place a stack comes down, and it runs after
# every test — pass, fail or skip — so it is the one that decides whether a
# failed e2e leaves a stranded network behind for the next run.
@test "compose_cleanup_teardown detaches before it downs, in that order" {
  work="$BATS_TEST_TMPDIR/cleanup"
  mkdir -p "$work/scripts/ci" "$work/bin"

  # Stub the join script and the engine so the ordering is observable without
  # any real docker state.
  cat >"$work/scripts/ci/join-compose-network.sh" <<'STUB'
#!/usr/bin/env bash
echo "join-script $1 $2" >> "$ORDER_LOG"
STUB
  chmod +x "$work/scripts/ci/join-compose-network.sh"

  cat >"$work/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$ORDER_LOG"
STUB
  chmod +x "$work/bin/docker"

  cp tests/lib/compose_cleanup.bash "$work/"
  export ORDER_LOG="$work/order.log"
  : > "$ORDER_LOG"

  (
    cd "$work"
    PATH="$work/bin:$PATH"
    # shellcheck disable=SC1091
    source ./compose_cleanup.bash
    compose_cleanup_teardown docker throwaway-target testing-platform_default
  )

  run cat "$ORDER_LOG"
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'join-script leave testing-platform_default'
  echo "$output" | grep -qF 'docker compose down'

  leave_at="$(grep -n 'join-script leave' "$ORDER_LOG" | head -1 | cut -d: -f1)"
  down_at="$(grep -n 'compose down' "$ORDER_LOG" | head -1 | cut -d: -f1)"
  [ "$leave_at" -lt "$down_at" ]
}

@test "compose_cleanup_teardown still works when no network was ever joined" {
  # Most callers pass nothing here; an empty network must not turn into a
  # `leave ""` or skip the down.
  work="$BATS_TEST_TMPDIR/nonet"
  mkdir -p "$work/bin"
  cat >"$work/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$ORDER_LOG"
STUB
  chmod +x "$work/bin/docker"
  cp tests/lib/compose_cleanup.bash "$work/"
  export ORDER_LOG="$work/order.log"
  : > "$ORDER_LOG"

  (
    cd "$work"
    PATH="$work/bin:$PATH"
    # shellcheck disable=SC1091
    source ./compose_cleanup.bash
    compose_cleanup_teardown docker "" ""
  )

  run cat "$ORDER_LOG"
  echo "$output" | grep -qF 'docker compose down'
  ! echo "$output" | grep -qF 'leave'
}

# --- 4. the service name is what the probe tries first ---------------------

@test "start-dynamodb-local prefers the compose service name over any published port" {
  # The published-port candidates are the ones that fail on the pool, so the
  # service name has to be reached first or the job waits out the timeout on
  # addresses that cannot work.
  name_at="$(grep -n 'http://dynamodb-local:8000' scripts/ci/start-dynamodb-local.sh | head -1 | cut -d: -f1)"
  port_at="$(grep -n 'http://127.0.0.1:\${port}' scripts/ci/start-dynamodb-local.sh | head -1 | cut -d: -f1)"
  [ -n "$name_at" ]
  [ -n "$port_at" ]
  [ "$name_at" -le "$port_at" ]
}

@test "the e2e stack test joins the compose network before it probes for the backend" {
  join_at="$(grep -n 'join-compose-network.sh join' tests/e2e_offline_run.bats | head -1 | cut -d: -f1)"
  probe_at="$(grep -n 'http://backend:8080' tests/e2e_offline_run.bats | head -1 | cut -d: -f1)"
  [ -n "$join_at" ]
  [ -n "$probe_at" ]
  [ "$join_at" -lt "$probe_at" ]
  # And it must not have gone back to assuming a published port answers.
  ! grep -qE '^\s+base="http://localhost:\$\{backend_port\}"\s*$' tests/e2e_offline_run.bats
}

# --- 5. one job per commit, so the stack has no sibling to collide with ----

@test "ci.yml does not start a push job and a pull_request job for the same PR commit" {
  # A bare `push:` starts a second job for every commit on a PR branch, and the
  # concurrency group keys on the event name so the two never cancel each
  # other. They then run `docker compose` against one shared daemon, one pinned
  # project name and one set of fixed published ports — whichever reaches
  # `compose up` second collides, and a `compose down` in either tears down the
  # other's stack mid-test. That is how both runs of bcb44f1 failed.
  push_branches="$(awk '/^  push:/{f=1;next} f&&/^  [a-z_]+:/{exit} f&&/branches:/{print;exit}' .github/workflows/ci.yml)"
  [ -n "$push_branches" ] \
    || { echo "ci.yml's push: trigger is unscoped, so every PR-branch commit also starts a push job that competes with the pull_request job for the same docker daemon" >&2; return 1; }
  echo "$push_branches" | grep -q 'main'
}

# --- 6. no host bind mount reaches a daemon that cannot see this checkout --

@test "the e2e stack test starts no service that bind-mounts a host path" {
  # A bind mount is resolved by whichever daemon runs the container. On a
  # containerised runner that is the outer daemon, so ./frontend/index.html is
  # looked up on the outer host — where this job's checkout does not exist.
  # Docker creates a directory in its place and the container dies with
  # "not a directory". Same root cause as the published ports this suite
  # already works around: paths, like ports, belong to the daemon's host.
  grep -qE 'compose up -d --build backend runner' tests/e2e_offline_run.bats \
    || { echo "the e2e test no longer names its services, so a bare 'up' starts frontend and its host bind mounts" >&2; return 1; }

  # And frontend is still the service that carries them — if that ever stops
  # being true, the reasoning above needs revisiting rather than the grep.
  mounts="$(python3 - <<'PY'
import re
svc = None
for line in open('docker-compose.yml'):
    m = re.match(r'^  ([a-z0-9-]+):\s*$', line)
    if m:
        svc = m.group(1)
    elif re.match(r'^\s+- \.{1,2}/', line):
        print(svc)
PY
)"
  [ -n "$mounts" ]
  for svc in $mounts; do
    [ "$svc" = "frontend" ] \
      || { echo "service '$svc' now bind-mounts a host path too; the e2e test starts backend+runner and must not pull it in" >&2; return 1; }
  done
}
