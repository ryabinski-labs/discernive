# ADR 0002 — Add golangci-lint to the `lint` target's backend line

**Status:** Accepted
**Date:** 2026-08-05

## Context

ADR 0001 fixed the `Makefile` as a contract: "every target name and the
command path it invokes is part of this decision... no later task edits it,"
and any task that finds the contract "genuinely wrong for its subsystem...
must write a new ADR proposing the change and get it reviewed — it may not
edit `Makefile` silently."

The backend-scaffold task's acceptance criteria require `golangci-lint`
config (`backend/.golangci.yml`) and that "golangci-lint runs clean via
`make lint`." As written at the time ADR 0001 shipped, the `lint` target's
backend line was:

```
cd backend && go vet ./... && test -z "$$(gofmt -l .)"
```

`go vet` plus `gofmt -l` predates `golangci-lint` config existing at all —
there was nothing for it to invoke yet. Now that `backend/.golangci.yml`
exists and `golangci-lint run ./...` is clean (verified with golangci-lint
v2.12.2), the backend line under-covers what CI should actually gate on:
`go vet` and `gofmt` are a strict subset of what `golangci-lint`'s default
linter set already checks (govet is one of golangci-lint's own linters), so
running only the subset while a stricter config sits unused in the repo is a
gap, not a deliberate choice.

## Decision

Change the backend line of the `lint` target in `Makefile` from:

```
lint: ## Lint Go, runner and frontend sources
	cd backend && go vet ./... && test -z "$$(gofmt -l .)"
	cd runner && npm run lint
	cd frontend && npm run lint
```

to:

```
lint: ## Lint Go, runner and frontend sources
	cd backend && go vet ./... && test -z "$$(gofmt -l .)" && golangci-lint run ./...
	cd runner && npm run lint
	cd frontend && npm run lint
```

This is additive only:

- The target name (`lint`) is unchanged.
- The command path (`cd backend && ...`) is unchanged in shape — `go vet`
  and `gofmt -l` still run, in the same order, with the same failure
  semantics (`&&`-chained, so an earlier failure still short-circuits).
- `golangci-lint run ./...` is appended as one more `&&`-chained check.
  `golangci-lint`'s default linter set already includes `govet`, so this
  does not introduce a contradictory or redundant gate — it's a superset.
- Nothing about `runner` or `frontend`'s lines changes.

`golangci-lint` becomes a required local/CI tool for `make lint` to pass
(alongside `go`, `gofmt`, `node`, `npm`, `docker compose`, already implicit
dependencies of other targets). `backend/.golangci.yml` pins the linter set
so CI and local runs agree.

`tests/backend_lint_target.bats` pins this decision as a regression test:
it runs `make -n lint` and asserts the backend recipe line's text contains
`golangci-lint run`, so a future edit that silently drops it back to
`go vet`+`gofmt` fails the test suite rather than merging unnoticed.

## Consequences

- `make lint` now requires `golangci-lint` to be installed wherever it
  runs (CI image, local dev machine). This should be added to the CI
  image / `README.md` setup instructions by whichever task owns CI
  provisioning; it is out of scope for backend-scaffold itself, which only
  ships the config and the Makefile line.
- `make lint` today still fails on the `runner` line
  (`cd runner && npm run lint`) wherever `runner/package.json` doesn't
  define a `lint` script — for example a fresh backend-scaffold worktree
  has no `runner/package.json` at all. That is the runner-owning task's
  gap, not this ADR's — this ADR does not touch the `runner` or `frontend`
  lines, and `make lint` cannot be asserted to fully pass end-to-end until
  the runner task adds the script. Flagging here so it isn't mistaken for
  covered.

## Alternatives considered

- **Leave `go vet` + `gofmt` as the backend lint gate, run `golangci-lint`
  only via a separate ad hoc command.** Rejected: the acceptance criterion
  and the point of shipping `.golangci.yml` is for `make lint` to be the
  one command a developer or CI runs; a config file nobody's build ever
  invokes rots.
- **Add a new target (e.g. `lint-go-strict`) instead of changing `lint`'s
  backend line.** Rejected: duplicates/overlaps the existing `lint` target,
  which is exactly what ADR 0001 warns against ("removes the single place a
  reader can check the full tooling surface").
