# ADR 0010: `sample-targets` is `external: true` in both compose files; MailHog's UI port moves off 21585

## Status

Accepted.

## Context

Two defects were observed running `docker compose up -d` (`make up`) against
this repo's compose stack:

1. **Network ownership warning.** `docker-compose.yml` owned the
   `sample-targets` network (no `external:` key, just a fixed `name:`),
   while `docker-compose.samples.yml` referenced the same fixed name as
   `external: true`, expecting `docker-compose.yml` to have created it
   first. Compose stamps every network it creates with a
   `com.docker.compose.project` label. The moment a *second* compose
   project — a different worktree/checkout of this repo with its own pinned
   `COMPOSE_PROJECT_NAME`, or the samples stack started before the platform
   stack — touched the same fixed network name, `docker compose up` printed:

   ```
   a network with name sample-targets exists but was not created for
   project "testing-platform"
   ```

   Reproduced directly in this environment: a sibling task's compose
   project had already created `sample-targets`; bringing this project's
   stack up against the unmodified `docker-compose.yml` printed exactly
   this warning (non-fatal, but exactly the defect this task exists to fix).

2. **MailHog port collision.** `mailhog`'s web UI/API port defaulted to host
   port 21585 (`MAILHOG_UI_PORT`). A container set from an earlier `up` (or
   a sibling checkout of this repo also using the unmodified default) still
   holding that port made a fresh `docker compose up -d` fail outright:
   `cannot bind tcp port :21585: address already in use`.

## Decision

1. **`sample-targets` is now `external: true` in both `docker-compose.yml`
   and `docker-compose.samples.yml`.** Neither file creates it any more.
   An external network is only ever checked for existence, never claimed by
   a project label, so the "not created for project ..." warning cannot
   occur regardless of which project or worktree happens to create the
   network first.

   Because an external network has to exist before compose will attach a
   service to it, and `docker-compose.yml`'s `runner` service (not behind a
   profile) is always attached to `sample-targets`, something outside
   compose has to guarantee it exists before `up` runs. `make up` now runs
   `scripts/ensure-sample-targets-network.sh` first — idempotent, creates
   the network only if it's missing, tolerant of a concurrent create by a
   sibling `make up` racing it. This is `Makefile` EXCEPTION 3 (see its
   header comment): `docker compose up -d` is still the only command that
   brings the stack up; the added line only satisfies a precondition
   compose itself can no longer create on its own now that the network is
   external.

2. **`MAILHOG_UI_PORT`'s default moves from 21585 to 21589** — the first
   unassigned port in this environment's 21584-21599 range (21584
   dynamodb-local, 21586 MailHog SMTP, 21587 backend, 21588 frontend were
   already taken). This is a deterministic relocation, not a runtime
   reclaim: nothing in `make up` inspects or removes another container's
   port binding, so a stale container — this project's own from an earlier
   run, or a sibling checkout's — can never collide with the *new* default,
   and `make up` never has to touch a container it didn't start to succeed.
   `MAILHOG_SMTP_PORT` (21586) and every other service's published port are
   unchanged.

## Consequences

- `docker compose config` renders `sample-targets` as `external: true` with
  no ownership warning, from either compose file, regardless of invocation
  order or which project created the network.
- `make up` succeeds from a clean checkout even when a previously-started
  container set (this project's own leftover from a crash, or a sibling
  checkout's) is present, printing no `address already in use` error for
  MailHog. `make up && make down && make up` succeeds twice in a row —
  `down` removes this project's own containers cleanly (and never removes
  the `sample-targets` network, since compose doesn't own/manage external
  networks), and the next `up` recreates them the same way.
- Every developer/script hardcoding MailHog's old URL
  (`backend/README.md`, `scripts/ui-screenshot.mjs`) and `.env.example`
  were updated to 21589 in lockstep with `docker-compose.yml`; README's
  port table matches the ports `docker-compose.yml` actually publishes.
- A developer who runs `docker compose -f docker-compose.samples.yml
  --profile samples up` before ever running `make up` still gets a clear
  "network sample-targets declared as external, but could not be found"
  error (documented in that file's header comment) — `make up`, or
  `scripts/ensure-sample-targets-network.sh` directly, must run first. This
  is unchanged from before: the samples stack was never meant to be
  started standalone before the platform stack in the normal demo order.
