# Local toolchain verification — 2026-08-08

Task `verify-toolchain-cleanup`. No reviewer had run `make test`/`make lint` this
session. This records the actual observed pass/fail state, honestly, including
every failing test/lint rule by name — not a summary. See
`docs/adr/0013-clean-containers-target.md` for the fixes this drove
(`make clean-containers`, and moving `tests/e2e_offline_run.bats`'s cleanup from
a `trap ... EXIT` — which turned out not to work — to `teardown()`).

## Environment note (not a tracked change)

This host runs several concurrent checkouts of this repo at once. `docker-compose.yml`'s
committed port defaults (`21584`–`21599`) are shared across all of them, so a
plain `make up`/`make test` here collided with another checkout's live stack
("cannot bind tcp port ... address already in use", the same failure mode
described in this task). A local, **gitignored** `.env` (matches `.gitignore`'s
`.env` / `.env.*` pattern — never committed) remaps the platform stack to this
session's assigned port range instead:

```
DYNAMODB_LOCAL_PORT=21696
MAILHOG_UI_PORT=21697
MAILHOG_SMTP_PORT=21698
BACKEND_PORT=21699
FRONTEND_PORT=21700
VITE_PORT=21700
```

`runner/node_modules` was also missing (frontend's was already installed);
`cd runner && npm install` was run once before `make test` so `test-runner`
could execute at all — `node_modules/` is gitignored, this changed no tracked
file.

## `make test` — 2026-08-08, 13:19:38–13:20:42 UTC

Command: `make test` (repo root)

**Result: PASS.** Exit code `0`. All four sub-targets passed:

- `test-go` (`cd backend && go test ./...`): every package `ok` (25 packages;
  `cmd/gentransportvectors` and `internal/dbtest` report `[no test files]`, not
  failures).
- `test-runner` (`cd runner && npm test`): **47 test files, 417 tests — all
  passed.**
- `test-web` (`cd frontend && npm test && npm run type-check`): vitest **30
  test files, 249 tests — all passed**; `vue-tsc --noEmit` produced no output
  (clean).
- `test-bats` (`E2E_RUN_QA_LIVE=1 bats tests/e2e_offline_run.bats`): **7/7
  bats tests passed**, including the live scenario (test 7) — it built and
  brought up the real docker-compose stack, ran the auth → project → run →
  report/findings/events flow end to end, and tore it down again. Verified
  separately, twice, that after this run `docker ps -a` shows no
  `harness-verify-toolchain-cleanup-35d9-*` or `e2e-offline-run-target-api-*`
  container left behind (this session's compose project name, isolating it
  from other concurrent checkouts on the host — see `COMPOSE_PROJECT_NAME`).

No failing tests to name — all green.

## `make lint` — 2026-08-08, 13:20:56 UTC

Command: `make lint` (repo root)

**Result: FAIL.** Exit code `2` (`make: *** [lint] Error 1`). The Go stage
(`cd backend && go vet ./... && test -z "$(gofmt -l .)" && golangci-lint run
./...`) is a `&&` chain — it stopped at `golangci-lint`, so `npm run lint` for
`runner/` and `frontend/` **never ran** and their lint status is unverified
this session (unrelated to this task's scope — recorded here for honesty, not
fixed).

`go vet ./...` and `gofmt -l .` both passed cleanly (no output, no findings).
`golangci-lint run ./...` reported exactly **3 pre-existing issues**, none
touched by this task's changes (this task never edits `backend/`):

1. `backend/internal/routes/runs_test.go:801` — errcheck — `Error return
   value of 'resp.Body.Close' is not checked` (`defer resp.Body.Close()`).
2. `backend/internal/routes/runs_test.go:824` — errcheck — same rule, same
   pattern, second occurrence (`defer resp.Body.Close()`).
3. `backend/cmd/harness/gates.go:612` — staticcheck `QF1012` — `Use
   fmt.Fprintf(...) instead of WriteString(fmt.Sprintf(...))`
   (`b.WriteString(fmt.Sprintf(`).

Reproduced twice, identically, both runs. (golangci-lint's own diagnostic text
printed these three under a `../../fix-demo-fixture-allowlist/backend/...`
path prefix — a shared-`GOCACHE` artifact from another concurrent checkout on
this host compiling byte-identical source first, confirmed by `grep -n` at the
line numbers above inside *this* worktree's own files, which match exactly.
The findings are real; only the printed path prefix is cosmetic.)

Not fixed: out of this task's scope (verify + record honestly, and make
cleanup reliable — not a general lint sweep of `backend/`), and `Makefile`/
`backend/` changes need their own review, not a drive-by inside this task.

## Stray container cleanup

### `make clean-containers` (new Makefile target)

Removes containers/networks labeled with this repo's own compose project
names — `testing-platform` (`docker-compose.yml`), `testing-platform-samples`
(`docker-compose.samples.yml`), and `$COMPOSE_PROJECT_NAME` if set — and
nothing else. Verified idempotent: run twice in a row, both runs print
`clean-containers: done` and exit `0`. Verified it removes only its own
project's resources: containers with no `com.docker.compose.project` label
(e.g. ad hoc containers from manual debugging) and other checkouts' compose
projects (different `com.docker.compose.project` labels, e.g. other
`harness-<slug>` sessions on this same host) were left untouched in a live
before/after check.

### Manual cleanup (only needed for containers outside any compose project)

`make clean-containers` is deliberately scoped to compose-project-labeled
resources only — it will not touch a container started with a bare `docker
run --name ...`, since removing by name pattern instead of by label risks
matching another task's unrelated container on a shared host. The four
containers this task started from (already cleaned up by hand before this
session, per `docs/m0-verdict.md`) are exactly that case. If they (or
similarly-named ones) reappear, remove them explicitly:

```sh
docker rm -f qa-verify-ddb-27300 qa-ci-verify-ddb qa-hc-backend e2e-offline-run-target-api-3301 2>/dev/null || true
podman rm -f qa-verify-ddb-27300 qa-ci-verify-ddb qa-hc-backend e2e-offline-run-target-api-3301 2>/dev/null || true
```

### bats teardown

`tests/e2e_offline_run.bats`'s live scenario originally used `trap cleanup
EXIT` set inside the `@test` body. **That does not reliably fire under
bats-core 1.13**: `bats-exec-test` installs its own `EXIT` trap around every
test process and reinstalls it immediately after the test function returns on
the normal pass/fail path, silently clobbering whatever trap the test itself
set — verified directly by running the live scenario and checking `docker ps
-a` immediately after: the trap version left all six platform containers plus
the throwaway target container running. Fixed by moving cleanup into
`teardown()` — the hook bats-core itself always calls (pass, fail, or
skipped) — via `tests/lib/compose_cleanup.bash`'s `compose_cleanup_teardown`.
Re-verified after the fix: `docker ps -a` shows nothing left, twice in a row.
`tests/bats_teardown_reliability.bats` demonstrates this holds even when the
test that set up `engine`/`target_container` fails an assertion partway
through, by running a throwaway fixture through a **nested** `bats` process
(so the intentional inner failure doesn't fail the outer suite) and asserting
the fake engine's log shows both `rm -f <target>` and `compose down` ran.

## Not verified this session

- `runner`/`frontend` lint (`npm run lint`) — blocked by the Go lint failure
  in the same `&&` chain; status unknown.
- `make gates` — not run (outside this task's scope; last verified per
  `docs/m0-verdict.md`).

## Gate-docs truth check (task `ci-gate-docs-guard`)

Run `scripts/check-gate-docs.sh` locally any time to check README.md and
`docs/m0-gates.md`'s gate-status prose against `runner/fixtures/pipeline/**/meta.json`'s
actual `capture` modes before pushing — it's the same check CI's `docs-truth` step runs.

## TDD scenario-status truth check

Run `scripts/check-tdd-refs.sh` locally any time to check that every
`status: green` scenario in `tdd/*.tdd.yaml` names a test that exists and still
carries that title, that no red scenario claims a passing test, and that the
rendered `.tdd.md` shows the same statuses as its YAML — it's the same check
CI's second `docs-truth` step runs. POSIX sh, awk and grep only: no YAML
parser, so it behaves the same on every runner in the pool.
