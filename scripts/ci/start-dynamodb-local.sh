#!/usr/bin/env bash
# Bring up DynamoDB Local for the Go suite and export a DYNAMODB_ENDPOINT that
# actually answers.
#
# This matters more than it looks: backend/internal/db/testhelpers_test.go
# *skips* rather than fails when DynamoDB Local is unreachable, so a wrong
# endpoint here does not turn CI red — it silently drops most of the Go suite
# and lets the job pass green on tests that never ran.
#
# Bound to an OS-assigned host port (`0:8000`), never a fixed one, so
# concurrent jobs on a shared runner cannot collide.
#
# The host published port is not always reachable as `localhost` from inside
# the job: `localhost` may resolve to ::1 while docker publishes on IPv4 only,
# and if the runner itself is containerised with a mounted docker socket then
# published ports land on the *outer* host and are not on the job's loopback at
# all. Rather than assume any one of those, probe the candidates and use
# whichever answers — and if none do, say why in enough detail to fix it
# instead of printing a bare timeout.
#
# For that containerised case there is a better address than any published
# port: join the compose network and ask for `dynamodb-local:8000` by name.
# That is tried first below, because it is the only candidate that does not
# depend on where a published port landed.
set -euo pipefail

if [ -z "${GITHUB_ENV:-}" ]; then
  echo "This script only makes sense inside a GitHub Actions job (GITHUB_ENV is unset)." >&2
  exit 1
fi

DYNAMODB_LOCAL_PORT=0 docker compose up -d dynamodb-local

mapping="$(docker compose port dynamodb-local 8000 | tail -1)"
port="${mapping##*:}"
if [ -z "$port" ]; then
  echo "::error::docker compose did not report a published port for dynamodb-local:8000 (got '$mapping')."
  exit 1
fi
echo "dynamodb-local published on $mapping"

cid="$(docker compose ps -q dynamodb-local)"
here="$(cd "$(dirname "$0")" && pwd)"

# Put this job on the compose network so the service name resolves. A no-op
# when the job is not itself containerised, and best-effort either way — the
# probe below decides what actually works, and its diagnostics quote this.
network="$(docker inspect -f \
  '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$cid" 2>/dev/null || true)"
if [ -n "$network" ]; then
  "$here/join-compose-network.sh" join "$network" || true
fi

# The container's own address on the compose network, used as a last resort
# when the published port is not on this job's loopback.
container_ip="$(docker inspect -f \
  '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' \
  "$cid" 2>/dev/null | tr -d '[:space:]' || true)"

# Service name first: it is correct whenever the join above worked, and it
# needs no published port at all.
candidates="http://dynamodb-local:8000 http://127.0.0.1:${port} http://localhost:${port}"
# An `[ -n ... ] && candidates=...` one-liner here would abort the whole script
# under `set -e` the moment the inspect above came back empty — the test is the
# last command, so its 1 is the line's exit status.
if [ -n "$container_ip" ]; then
  candidates="$candidates http://${container_ip}:8000"
fi

endpoint=""
for _ in $(seq 1 30); do
  for candidate in $candidates; do
    if curl -s -o /dev/null --max-time 2 "$candidate/"; then
      endpoint="$candidate"
      break 2
    fi
  done
  sleep 1
done

if [ -z "$endpoint" ]; then
  echo "::error::DynamoDB Local never answered on any of: $candidates"
  # Everything below is here because the previous version of this step failed
  # with nothing but a port number, which said only that something was wrong.
  echo "--- is this job itself running in a container? (published ports would land on the outer host) ---"
  [ -f /.dockerenv ] && echo "yes: /.dockerenv is present" || echo "no: /.dockerenv absent"
  echo "--- docker compose ps ---"
  docker compose ps || true
  echo "--- dynamodb-local logs ---"
  docker compose logs --tail=50 dynamodb-local || true
  echo "--- verbose probe ---"
  curl -sv --max-time 5 "http://127.0.0.1:${port}/" 2>&1 | tail -20 || true
  echo "--- networks this job's container is on ---"
  docker inspect --type container -f \
    '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}
{{end}}' "$(cat /etc/hostname)" 2>&1 | head -10 || true
  if [ -n "$network" ]; then
    "$here/join-compose-network.sh" leave "$network" || true
  fi
  docker compose down || true
  exit 1
fi

echo "DynamoDB Local answering at $endpoint"
echo "DYNAMODB_ENDPOINT=$endpoint" >> "$GITHUB_ENV"
