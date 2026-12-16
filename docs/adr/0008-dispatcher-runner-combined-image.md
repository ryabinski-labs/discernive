# ADR 0008: The dispatcher and runner CLI ship in one combined container image

## Status

Accepted.

## Context

The run path needed a long-lived worker that (1) atomically claims queued
runs off the GSI2 queue — `RunRepository.Claim`, a Go call against
DynamoDB — and (2) executes the claimed run by driving the runner CLI's
phase pipeline (`runner run --project ... --run-id ...`), a Node/TypeScript
process. These two responsibilities are implemented in different language
toolchains (`backend/internal/dispatch`, Go; `runner/src/cli`, TypeScript),
and `docker-compose.yml` has exactly one service slot this needs to fill:
the existing `runner` service, which acceptance criterion 5 requires to run
"the long-lived worker entrypoint" — not a newly-invented, separately-named
service.

Three options were considered:

1. **Two services** (`dispatcher` + `runner`, communicating over HTTP or a
   shared volume). Clean language separation, but invents an internal
   protocol this task has no other need for, and doesn't satisfy "the
   `runner` service runs the long-lived worker entrypoint" literally — the
   thing polling the queue would be a different service.
2. **Reimplement claim logic in TypeScript**, calling DynamoDB directly
   from the runner package. Rejected: `RunRepository`/`apperr.ErrConflict`
   and the atomic conditional-update semantics they wrap already exist,
   tested, in Go (`internal/db`, `internal/repository`); duplicating that
   in a second language is exactly the kind of drift
   `docs/CONVENTIONS.md`'s "one interface per seam" rule exists to prevent.
3. **One image, two toolchains** — a multi-stage Dockerfile (build context:
   repo root) that compiles the Go dispatcher binary in one stage and the
   TypeScript runner CLI in another, then combines both into a single
   `node:22-alpine` runtime stage. The dispatcher binary is the
   `ENTRYPOINT`; it shells out to `node dist/index.js run ...` (the exact
   same invocation a human operator uses locally) via
   `internal/dispatch.ExecRunExecutor`, an injected seam
   (`internal/dispatch.RunExecutor`) so the concurrent-claim test never
   spawns a real subprocess.

## Decision

Option 3. `backend/cmd/dispatcher/Dockerfile` is the new Dockerfile
`docker-compose.yml`'s `runner` service builds from
(`build.context: .` at the repo root, `build.dockerfile:
backend/cmd/dispatcher/Dockerfile`), replacing the old `./runner`-context
build. The service's `command`/`restart` change from the one-shot
`heartbeat` smoke test (`restart: "no"`) to nothing (the dispatcher binary
*is* the long-lived entrypoint) with `restart: unless-stopped`.

## Consequences

- `backend/internal/dispatch` (`Dispatcher`, `RunExecutor`,
  `ExecRunExecutor`) is the only place run-claiming logic lives — it is
  fully unit/integration tested against DynamoDB Local
  (`dispatch_test.go`'s `TestDispatcher_ConcurrentDispatchersClaimExactlyOnce`)
  independent of the container image, so nothing about this ADR's
  packaging choice is load-bearing for that test passing.
- The combined image is slightly larger than either half alone (a Go
  toolchain's output plus a full `node_modules`), which is an acceptable
  trade for not inventing a second internal protocol.
- `RUNNER_COMMAND`/`RUNNER_ENTRYPOINT` env vars (defaults `node` /
  `/app/runner/dist/index.js`) keep the exec seam's real command
  overridable without a rebuild — e.g. a future deployment that installs
  the runner CLI globally as `runner` on `PATH` sets `RUNNER_COMMAND=runner`
  and leaves `RUNNER_ENTRYPOINT` empty.
- If the dispatcher and runner ever need independent scaling (e.g. many
  runner workers behind one dispatcher, or vice versa), this ADR's choice
  should be revisited — nothing here prevents splitting them into two
  services later; `ExecRunExecutor`'s `Command`/`EntryPoint` fields would
  simply point at a different target (e.g. `docker exec` into a sibling
  container, or an HTTP call to a runner-execution service) instead of a
  local subprocess.
