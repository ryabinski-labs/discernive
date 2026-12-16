#!/usr/bin/env bash
# Put this job on a compose network, so it can address compose services by
# name — and take it back off again before the stack comes down.
#
# Why this exists: the CI job runs inside a container with the host's docker
# socket mounted (docker-outside-of-docker). `docker compose up` therefore
# talks to the *outer* docker daemon, and every port it publishes lands on the
# outer host — not on this job's loopback. `curl localhost:<published>` from a
# step gets connection-refused even though the service is healthy and its port
# is published, which is exactly how this pool failed the first time it ran CI:
#
#   DynamoDB Local never answered on any of:
#     http://127.0.0.1:32769 http://localhost:32769 http://172.18.0.2:8000
#
# The third address is the interesting one. It is the container's own IP on the
# compose network, and it was unreachable for the plain reason that this job's
# container was never *on* that network. Attaching it is the whole fix: from
# there, compose's own DNS resolves `dynamodb-local`, `backend`, `mailhog` on
# their real ports, and no published port is involved at all.
#
# `leave` is not optional politeness. Docker refuses to remove a network that
# still has an endpoint attached, so a `docker compose down` while this job is
# joined fails with "has active endpoints" and strands the network — and the
# next run on the same host then collides with it.
#
# On a runner that is not containerised this is a no-op in both directions:
# published ports are already on the job's loopback, and there is nothing to
# join or to strand.
set -euo pipefail

action="${1:-}"
network="${2:-}"
if [ "$action" != "join" ] && [ "$action" != "leave" ]; then
  echo "usage: $0 join|leave <docker-network>" >&2
  exit 2
fi
if [ -z "$network" ]; then
  echo "usage: $0 $action <docker-network>" >&2
  exit 2
fi

# /.dockerenv is docker's marker; podman writes /run/.containerenv instead, and
# this repo's bats suite runs under either engine (tests/e2e_offline_run.bats
# picks whichever is installed). Checking only the docker one would silently
# treat a podman-in-podman job as a plain host and skip the join it needs.
if [ ! -f /.dockerenv ] && [ ! -f /run/.containerenv ]; then
  echo "join-compose-network: this job is not containerised; published ports are already on its loopback. Nothing to $action."
  exit 0
fi

# Our own container id, from inside our own container. /etc/hostname is the
# container id on a default `docker run`, but an operator who passed
# --hostname breaks that, so fall back to matching every running container's
# configured hostname against ours.
me="$(cat /etc/hostname)"
self=""
if docker inspect --type container "$me" >/dev/null 2>&1; then
  self="$me"
else
  for id in $(docker ps -q); do
    if [ "$(docker inspect --type container -f '{{.Config.Hostname}}' "$id" 2>/dev/null)" = "$me" ]; then
      self="$id"
      break
    fi
  done
fi

if [ -z "$self" ]; then
  # Not fatal. The caller probes several addresses and one of the others may
  # still answer; if none do, its diagnostics report that with this line above
  # them, which together name the cause precisely.
  echo "join-compose-network: this job is containerised, but its own container could not be identified through the mounted docker socket (hostname '$me'). Cannot $action $network." >&2
  exit 0
fi

on_network() {
  docker inspect --type container \
    -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}
{{end}}' "$self" 2>/dev/null | grep -qx "$network"
}

if [ "$action" = "join" ]; then
  if on_network; then
    echo "join-compose-network: job container $self is already on $network."
  elif docker network connect "$network" "$self" 2>/dev/null; then
    echo "join-compose-network: attached job container $self to $network; compose service names now resolve from this job."
  else
    echo "join-compose-network: could not attach job container $self to $network." >&2
  fi
else
  if ! on_network; then
    exit 0
  fi
  if docker network disconnect "$network" "$self" 2>/dev/null; then
    echo "join-compose-network: detached job container $self from $network."
  else
    echo "join-compose-network: could not detach job container $self from $network; 'docker compose down' may fail to remove it." >&2
  fi
fi
