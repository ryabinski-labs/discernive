#!/usr/bin/env bash
# Ensures the `sample-targets` Docker network exists before the platform
# compose stack starts (`make up`).
#
# docker-compose.yml and docker-compose.samples.yml both reference this
# network as `external: true` (docs/adr/0010-compose-stack-external-network-and-mailhog-port.md)
# — neither compose file creates it anymore. That is what makes
# `docker compose config`/`up` stop warning "a network with name
# sample-targets exists but was not created for project ..." when a second
# compose project (a different worktree of this repo, or the samples stack)
# touches the same fixed network name: an `external` network is only ever
# checked for existence, never claimed by a project label. But an `external`
# network also has to exist before compose will start a service attached to
# it (the `runner` service always is — see docker-compose.yml's comment on
# it), so something outside compose has to create it first. This is that
# something.
#
# Idempotent: exits 0 immediately if the network already exists (created by
# this script on an earlier `make up`, by a sibling checkout of this repo,
# or by `docker compose -f docker-compose.samples.yml --profile samples up`
# run first) — never errors, never recreates it, never removes anyone else's
# containers from it.
set -euo pipefail

NETWORK_NAME="${SAMPLE_TARGETS_NETWORK:-sample-targets}"

if docker network inspect "$NETWORK_NAME" >/dev/null 2>&1; then
	echo "ensure-sample-targets-network.sh: network '$NETWORK_NAME' already exists — nothing to do." >&2
	exit 0
fi

echo "ensure-sample-targets-network.sh: creating network '$NETWORK_NAME' ..." >&2

# Race-tolerant: if another `make up` (a sibling checkout/worktree, or a
# concurrent invocation) creates the network between the inspect above and
# this create, docker/podman reports "already exists" — treat that as
# success rather than failing this script.
if ! docker network create "$NETWORK_NAME" >/dev/null 2>&1; then
	if docker network inspect "$NETWORK_NAME" >/dev/null 2>&1; then
		echo "ensure-sample-targets-network.sh: network '$NETWORK_NAME' was created concurrently — nothing to do." >&2
		exit 0
	fi
	echo "ensure-sample-targets-network.sh: failed to create network '$NETWORK_NAME'." >&2
	exit 1
fi

echo "ensure-sample-targets-network.sh: network '$NETWORK_NAME' created." >&2
