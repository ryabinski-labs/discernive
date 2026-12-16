#!/usr/bin/env bash
# Tear down the stack scripts/ci/start-dynamodb-local.sh brought up.
#
# The one thing this does that a bare `docker compose down` does not: take this
# job's own container back off the compose network first. Docker will not
# remove a network that still has an endpoint attached, so on a containerised
# runner — where the start script joins that network to reach the service by
# name — `docker compose down` fails with "has active endpoints" and leaves the
# network behind for the next run on the same host to collide with.
#
# Runs under `if: always()`, so it must not fail a job that is otherwise green:
# a stack that never came up is not an error here.
set -uo pipefail

network="$(docker inspect -f \
  '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' \
  "$(docker compose ps -q dynamodb-local 2>/dev/null)" 2>/dev/null || true)"

if [ -n "$network" ]; then
  "$(cd "$(dirname "$0")" && pwd)/join-compose-network.sh" leave "$network" || true
fi

docker compose down
