#!/usr/bin/env bash
# Bring up the full compose stack for scripts/qa-e2e.mjs and export three base
# URLs that actually answer from inside this job.
#
# scripts/qa-e2e.mjs drives a real browser at the frontend, calls the control
# plane directly, and reads magic links out of MailHog's HTTP API. It never
# starts, seeds or stops the stack itself (see its header) — that is this
# script's job, and the paired stop-stack-for-qa-e2e.sh's.
#
# The addressing problem is the same one scripts/ci/start-dynamodb-local.sh
# already documents: this job runs inside a container with the host docker
# socket mounted, so `docker compose` talks to the *outer* daemon and every
# port it publishes lands on the outer host, not on this job's loopback.
# `http://localhost:21588` from a step is connection-refused even though the
# frontend is healthy. Joining the compose network and asking for `frontend`,
# `backend` and `mailhog` by name is the address that does not depend on where
# a published port landed, so it is tried first; the published ports remain as
# fallbacks for a runner that is not containerised.
#
# One asymmetry worth stating, because it looks like a bug and is not: the
# browser Playwright launches runs *in this job's container*, so it resolves
# those service names through the joined network exactly as curl does here.
# The frontend's dev-server proxy forwards /api to `backend:8080` inside the
# compose network, which is unaffected either way.
#
# Exports, for every later step in the job:
#   APP_BASE_URL       frontend origin  (qa-e2e --frontend-url default)
#   BACKEND_URL        control plane    (qa-e2e --backend-url default)
#   MAILHOG_URL        MailHog HTTP API (qa-e2e --mailhog-url default)
#   DYNAMODB_ENDPOINT  read by scripts/seed-dynamo.sh, which `make seed` runs
set -euo pipefail

if [ -z "${GITHUB_ENV:-}" ]; then
  echo "This script only makes sense inside a GitHub Actions job (GITHUB_ENV is unset)." >&2
  exit 1
fi

here="$(cd "$(dirname "$0")" && pwd)"

# `make seed` shells out to the AWS CLI (scripts/seed-dynamo.sh) and qa-e2e's
# defaults — demo-project, run_001 — are fixtures only that script writes. A
# missing binary would otherwise surface two steps later as an empty dashboard
# and a pile of scenario failures, so name it here instead.
if ! command -v aws >/dev/null 2>&1; then
  echo "::error::The AWS CLI is not installed on this runner. \`make seed\` (scripts/seed-dynamo.sh) writes the demo-project/run_001 fixtures qa-e2e drives through the AWS CLI against DynamoDB Local. Install awscli on the runner host."
  exit 1
fi

# Both files, for every `docker compose` in this script *and* in every later
# step of the job (the stop script reads it back out of the environment). The
# overlay drops the frontend's three host bind mounts, which the outer daemon
# would otherwise resolve against a checkout it cannot see — see
# docker-compose.ci.yml's header for the full reasoning.
export COMPOSE_FILE="docker-compose.yml:docker-compose.ci.yml"
if ! docker compose config --quiet >/dev/null 2>&1; then
  echo "::error::\`docker compose config\` rejects docker-compose.yml + docker-compose.ci.yml on this runner. The overlay uses the \`!reset\` tag, which needs Docker Compose v2.24 or newer:"
  docker compose version || true
  docker compose config --quiet || true
  exit 1
fi

# `make up`'s two steps, with `--build` added. The Makefile is frozen
# (docs/CONVENTIONS.md) and its `up` cannot grow a flag, but reusing whatever
# image this persistent runner happens to have from an earlier commit would
# test that commit's frontend instead of this one's — and with the bind mounts
# gone, the image is the only place the source comes from.
./scripts/ensure-sample-targets-network.sh
docker compose up -d --build

network=""
for service in backend frontend mailhog dynamodb-local; do
  cid="$(docker compose ps -q "$service" 2>/dev/null || true)"
  [ -n "$cid" ] || continue
  # A service may sit on more than one network (the runner service joins the
  # external `sample-targets` one too), so take the project's own default
  # rather than whichever the template happens to print first.
  network="$(docker inspect --type container \
    -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}
{{end}}' "$cid" 2>/dev/null | grep -v '^sample-targets$' | grep -v '^$' | head -1 || true)"
  [ -n "$network" ] && break
done

if [ -z "$network" ]; then
  echo "::error::The compose stack did not come up — no container found for backend/frontend/mailhog/dynamodb-local after \`docker compose up -d --build\`."
  docker compose ps || true
  exit 1
fi

# Best-effort, as in start-dynamodb-local.sh: a no-op on a non-containerised
# runner, and the probes below are what actually decide the addresses.
"$here/join-compose-network.sh" join "$network" || true

# published_port <service> <container-port> -> the host port, or empty.
published_port() {
  local mapping
  mapping="$(docker compose port "$1" "$2" 2>/dev/null | tail -1)"
  [ -n "$mapping" ] && echo "${mapping##*:}" || true
}

# resolve <label> <service> <container-port> <health-path> -> echoes the base
# URL that answered. Service name first; it needs no published port at all.
resolve() {
  local label="$1" service="$2" port="$3" health="$4"
  local host_port candidates candidate
  host_port="$(published_port "$service" "$port")"
  candidates="http://${service}:${port}"
  # Written as an `if` rather than `[ -n … ] && candidates=…` for the reason
  # start-dynamodb-local.sh spells out: as a one-liner the test is the last
  # command, so its 1 becomes the line's exit status the moment no port was
  # published — and this function's callers decide their own failure handling.
  if [ -n "$host_port" ]; then
    # Prefer the canonical `localhost` origin over 127.0.0.1: the compose
    # stack's WEBAUTHN_RP_ORIGINS defaults to localhost, so passkey scenarios
    # driven at 127.0.0.1 would fail the origin check on a hosted runner.
    candidates="$candidates http://localhost:${host_port} http://127.0.0.1:${host_port}"
  fi

  local found=""
  for _ in $(seq 1 60); do
    for candidate in $candidates; do
      if curl -s -o /dev/null --max-time 2 "${candidate}${health}"; then
        found="$candidate"
        break 2
      fi
    done
    sleep 2
  done

  if [ -z "$found" ]; then
    echo "::error::${label} never answered on any of: ${candidates}" >&2
    return 1
  fi
  echo "$found"
}

failed=""
APP_BASE_URL="$(resolve 'The frontend' frontend 21588 '/')" || failed="yes"
BACKEND_URL="$(resolve 'The control plane' backend 8080 '/healthz')" || failed="yes"
MAILHOG_URL="$(resolve 'MailHog' mailhog 8025 '/api/v2/messages')" || failed="yes"
# A bare GET returns 400 (MissingAuthenticationToken) once the JVM is serving,
# and curl without -f treats that as success — the same "is something
# answering HTTP here yet" probe docker-compose.yml's own healthcheck uses.
DYNAMODB_ENDPOINT="$(resolve 'DynamoDB Local' dynamodb-local 8000 '/')" || failed="yes"

if [ -n "$failed" ]; then
  # Same reasoning as start-dynamodb-local.sh's diagnostics: the previous
  # version of a step like this failed with a bare timeout, which said only
  # that something was wrong.
  echo "--- is this job itself running in a container? (published ports would land on the outer host) ---"
  { [ -f /.dockerenv ] || [ -f /run/.containerenv ]; } && echo "yes" || echo "no"
  echo "--- docker compose ps ---"
  docker compose ps || true
  echo "--- backend logs ---"
  docker compose logs --tail=50 backend || true
  echo "--- frontend logs ---"
  docker compose logs --tail=50 frontend || true
  echo "--- networks this job's container is on ---"
  docker inspect --type container -f \
    '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}
{{end}}' "$(cat /etc/hostname)" 2>&1 | head -10 || true
  "$here/join-compose-network.sh" leave "$network" || true
  docker compose down || true
  exit 1
fi

echo "frontend        $APP_BASE_URL"
echo "backend         $BACKEND_URL"
echo "mailhog         $MAILHOG_URL"
echo "dynamodb-local  $DYNAMODB_ENDPOINT"

{
  # So the stop step tears down the same two-file stack this brought up.
  echo "COMPOSE_FILE=$COMPOSE_FILE"
  echo "APP_BASE_URL=$APP_BASE_URL"
  echo "BACKEND_URL=$BACKEND_URL"
  echo "MAILHOG_URL=$MAILHOG_URL"
  # scripts/seed-dynamo.sh defaults this to the published host port, which on a
  # containerised runner is the one address that is not reachable from here.
  echo "DYNAMODB_ENDPOINT=$DYNAMODB_ENDPOINT"
} >> "$GITHUB_ENV"
