#!/usr/bin/env bash
# Tear down the stack scripts/ci/start-stack-for-qa-e2e.sh brought up.
#
# Same reasoning as scripts/ci/stop-dynamodb-local.sh: take this job's own
# container back off the compose network first. Docker will not remove a
# network that still has an endpoint attached, so on a containerised runner
# `docker compose down` fails with "has active endpoints" and strands the
# network for the next run on the same host to collide with.
#
# Runs under `if: always()`, so it must not fail a job that is otherwise green:
# a stack that never came up is not an error here.
set -uo pipefail

for service in backend frontend mailhog dynamodb-local; do
  cid="$(docker compose ps -q "$service" 2>/dev/null || true)"
  [ -n "$cid" ] || continue
  network="$(docker inspect --type container \
    -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}
{{end}}' "$cid" 2>/dev/null | grep -v '^sample-targets$' | grep -v '^$' | head -1 || true)"
  if [ -n "$network" ]; then
    "$(cd "$(dirname "$0")" && pwd)/join-compose-network.sh" leave "$network" || true
    break
  fi
done

docker compose down
