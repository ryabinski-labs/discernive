# ADR 0007 — `make gates` runs inside `backend/`

**Status:** Accepted
**Date:** 2026-08-06

## Context

`docs/adr/0001-repository-scaffold.md` fixed the `Makefile` contract, including the
`gates` recipe: `go run ./backend/cmd/harness`, run from the repository root. The only
Go module in the repository is `backend/go.mod` (per `docs/adr/0001-repository-scaffold.md`
§ Decision 1, `backend/` owns its own module). Running `go run` for a package under
`backend/` from outside that module fails with `go.mod file not found`, because `go run`
resolves the target package relative to the module rooted at the current working
directory, not relative to the package path given. `make gates` has therefore never
worked as written.

ADR 0001's own Consequences section anticipates this: "Any task that finds the fixed
Makefile contract genuinely wrong for its subsystem ... must write a new ADR proposing
the change and get it reviewed — it may not edit `Makefile` silently." This is that ADR.

## Decision

1. **`make gates` now runs `cd backend && go run ./cmd/harness`.** This is a working-
   directory fix, not a change to what the target does or the binary it invokes — the
   harness at `backend/cmd/harness` is unchanged.
2. **`docs/CONVENTIONS.md` § Makefile contract is updated to match**, character for
   character, so the table never drifts from the recipe it documents.
3. **The `Makefile` header is updated** to record task `fix-makefile-gates` as the one
   named exception to the "no later task edits this file" rule, and to state that the
   rule otherwise still holds — so a future reader sees why the contract changed and
   knows it is not now open season on the file.
4. **No root `go.mod` is introduced.** `backend/` remains the only Go module, matching
   the repository layout fixed in ADR 0001; the fix is scoped to the recipe's working
   directory, not the module layout.

## Consequences

- `make gates` runs successfully once `backend/cmd/harness` exists, instead of always
  failing with a Go tooling error regardless of the harness's own state.
- Every other Makefile target name and command path is unchanged; this ADR does not
  reopen the rest of the contract.
- Future tasks still may not edit `Makefile` without following this same process (new
  ADR, explicit named exception recorded in the header).

## Alternatives considered

- **Add a root `go.mod` that requires `backend`.** Rejected: introduces a second Go
  module boundary purely to satisfy one recipe's working directory, contradicts the
  fixed repository layout in ADR 0001, and does not match how `test-go` and `lint`
  already invoke Go (`cd backend && go ...`).
- **Leave the recipe as `go run ./backend/cmd/harness` and add a root-level shim
  package.** Rejected: more moving parts than necessary; every other Go-invoking target
  already `cd`s into `backend` first, so this makes `gates` consistent with the rest of
  the contract instead of a special case.
