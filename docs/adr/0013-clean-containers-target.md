# ADR 0013 — `make clean-containers` target and bats teardown reliability

**Status:** Accepted
**Date:** 2026-08-08

## Context

No reviewer had verified the local toolchain (`make test`, `make lint`) this session.
While doing that verification, `make up` failed on this host with `cannot bind tcp
port :21585: address already in use`, and `docker ps -a` showed stale
`qa-verify-ddb-27300`, `qa-ci-verify-ddb`, `qa-hc-backend` and
`e2e-offline-run-target-api-3301` containers left over from earlier sessions
(`docs/m0-verdict.md` already records one prior manual cleanup of the same four
names before `make gates` could run).

`test-bats` (`docs/CONVENTIONS.md`'s Makefile contract, EXCEPTION 2) runs
`tests/e2e_offline_run.bats`'s live scenario, which brings up the real
`docker-compose.yml` stack (project name pinned to `testing-platform`) and a
throwaway `e2e-offline-run-target-api-$$` container, on this host's fixed
`.env.example` port defaults. The test's live scenario originally set
`trap cleanup EXIT` inside the `@test` body, before doing anything risky, on
the assumption that bats runs each `@test` body in its own process and a
failing assertion would trigger the trap correctly.

**That assumption is wrong, and the trap does not reliably fire.**
bats-core's `bats-exec-test` installs its own `trap "bats_teardown_trap
as-exit-trap" EXIT` before invoking the test function, and — on the ordinary
pass-or-fail-an-assertion path — explicitly reinstalls `trap "bats_exit_trap"
EXIT` immediately after the test function returns (bats-core 1.13,
`bats-exec-test` around line 362). That reinstall silently clobbers whatever
`trap ... EXIT` the test body itself set; nothing the test does afterward runs.
This was verified directly, not inferred: running the live scenario with the
`trap cleanup EXIT` version and checking `docker ps -a` immediately afterward
showed all six platform containers and the throwaway target container still
running, even though bats reported the test as passing. `docs/local-verification.md`
records the same finding with the reproduction steps.

Two problems followed from this:

1. The cleanup mechanism the test relied on didn't work at all, on either the
   pass or the fail path — every `make test` run leaked the full stack, not
   just failure runs. Nothing in the repo caught this because no test
   exercised teardown independently of the (broken) trap.
2. Even a correct teardown hook can't cover every case: a session killed (not
   exited) mid-test, e.g. by the harness's own timeout, runs no shutdown code
   of any kind — trap or otherwise. There was no supported recovery command
   for that case, or for the stale containers already found on this host
   (see below).
3. ADR 0001 pins the `Makefile` and forbids silent edits (`docs/adr/0001-repository-scaffold.md`).

This host also already had stale `qa-verify-ddb-27300`, `qa-ci-verify-ddb`,
`qa-hc-backend` and `e2e-offline-run-target-api-3301` containers left over
from earlier sessions when this task started (`docs/m0-verdict.md` already
records one prior manual cleanup of the same four names before `make gates`
could run), and `make up` failed with `cannot bind tcp port :21585: address
already in use` as a result.

## Decision

1. **Replace the broken trap with bats' `teardown()` hook**, which bats-core
   itself always calls after a test — pass, fail, or skipped — and which the
   reinstalled internal `EXIT` trap does not clobber (`teardown()` runs
   *before* the test process exits, driven by bats' own machinery, not a
   trap the test installs). The cleanup logic (remove the throwaway target
   container, then `compose down`) is extracted into
   `tests/lib/compose_cleanup.bash`'s `compose_cleanup_teardown()`, sourced by
   `tests/e2e_offline_run.bats`, whose `teardown()` calls
   `compose_cleanup_teardown "${engine:-}" "${target_container:-}"`. No
   `trap ... EXIT` remains in the test body.
2. **Add `tests/bats_teardown_reliability.bats`**, which proves
   `compose_cleanup_teardown()` runs even when the test that set it up fails:
   it runs a throwaway one-test `.bats` fixture (mirroring the real scenario's
   `source` + `teardown()` wiring) through a *nested* `bats` invocation against
   a fake `engine` script that just logs its own invocations, asserts the
   inner test failed as designed, and asserts the fake engine's log shows both
   `rm -f <target_container>` and `compose down` were called. This is a
   demonstration that survives edits to the real test body, without needing
   docker/podman or spending any time on a live build.
3. **Add `make clean-containers`** (Makefile EXCEPTION 5) as the documented
   recovery for cases `teardown()` genuinely can't cover — a killed session,
   or the stale containers already found on this host at the start of this
   task. It removes only containers/networks whose `com.docker.compose.project`
   label matches this repo's own project names — `testing-platform`
   (`docker-compose.yml`), `testing-platform-samples`
   (`docker-compose.samples.yml`), and `$COMPOSE_PROJECT_NAME` if the caller
   has overridden it — never a bare `docker system prune` or anything scoped
   by container name pattern, which would risk removing another
   concurrently-running checkout's containers on a shared host. It is
   idempotent: run twice, the second run finds nothing labeled with those
   projects and still exits 0.
4. **`docs/CONVENTIONS.md`'s Makefile contract table is updated to match**,
   listing `clean-containers` and recording this task as a named exception.
5. **Ad hoc containers started outside compose** (`qa-verify-ddb-27300`,
   `qa-hc-backend`, and similar names from manual debugging sessions, which
   carry no `com.docker.compose.project` label) are intentionally **not**
   touched by `clean-containers` — a label-scoped tool is safe to run
   unattended; a name-pattern-scoped one is not, since another task's
   container could coincidentally match. `docs/local-verification.md` records
   the manual `docker rm -f` command for that one-off case instead.

## Consequences

- `make test` (which always runs `test-bats`) now actually leaves no
  `testing-platform`-labeled container or network behind, on both the pass
  and fail paths — verified live, twice, by running `make test` and checking
  `docker ps -a` immediately after. Before this change it leaked on every run
  regardless of outcome, because the trap it relied on never fired.
  `tests/bats_teardown_reliability.bats` fails loudly if a future edit breaks
  `teardown()`-based cleanup under a failing test body.
- `make clean-containers` gives a human (or the next agent) a single safe command
  to run before `make up`/`make test` when a session was killed rather than
  exited (the one case `teardown()` still can't cover), or when stale
  containers are already on the host from before this fix existed — instead
  of hand-picking `docker rm`/`docker network rm` commands.
- The Makefile's no-later-edits rule (ADR 0001) is preserved as a process, not
  suspended: this ADR is the required paper trail, and the header names the
  exact exception.

## Alternatives considered

- **`docker system prune -af` in a Makefile target.** Rejected: removes anything
  unused on the host, including another concurrently-running task's stopped
  containers, images and networks — far outside this repo's blast radius on a
  shared machine.
- **Filter by container *name* prefix (`testing-platform-*`, `e2e-offline-run-*`)
  instead of the compose project label.** Rejected: name prefixes are easy to
  collide with another task's ad hoc container names (as the four stale names
  in this ADR's Context already show), where the compose-assigned
  `com.docker.compose.project` label is exact and set automatically by compose
  itself — no guessing required.
- **Keep the existing `trap cleanup EXIT` and add no recovery command.**
  Rejected outright, not just as insufficient hardening: the trap does not
  work under bats-core 1.13 at all (see Context) — it isn't a working
  best-effort mechanism that merely misses the `SIGKILL` case, it never fires
  on the ordinary pass/fail path either. Keeping it would have shipped
  `make clean-containers` as a workaround for a bug that should have been
  fixed directly. `teardown()` had to replace it before a recovery command
  was worth adding at all.
