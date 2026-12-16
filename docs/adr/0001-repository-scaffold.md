# ADR 0001 — Repository layout, Makefile contract, and CONVENTIONS doc

**Status:** Accepted
**Date:** 2026-08-05

## Context

Every subsequent task builds behind a fixed set of directories and tooling
entrypoints. If the Makefile's target names or the paths they invoke were left to
drift task-by-task, later tasks would either silently rename targets (breaking CI
and any documentation referencing them) or duplicate near-identical targets under
different names. The same risk applies to the top-level directory layout: if each
subsystem task picks its own package layout, cross-task naming (§ Naming in
`docs/CONVENTIONS.md`) and the DynamoDB single-table access patterns (§8.5 of
`docs/PRD.md`) become impossible to enforce consistently.

## Decision

1. **The directory layout is fixed now**, matching `docs/PRD.md` §8 and reproduced in
   `docs/CONVENTIONS.md` § Repository layout: `backend/{cmd/api,cmd/harness,internal/*,tests}`,
   `runner/src/{phases,schemas,transport,record,prompts}` + `fixtures/`,
   `frontend/src/{pages,components,composables,stores,router,api}`, `skills/`,
   `samples/{target-web,target-api,target-cli,ground-truth}`, `infra/terraform/`,
   `scripts/`. Directories that have no owning task yet are scaffolded with a
   `.gitkeep` and, where useful, a short `README.md` stating what will land there and
   which task owns it.

2. **The Makefile is written once, completely, by this task**, and no later task
   edits it. Every target name and the command path it invokes is part of this
   decision (see the table in `docs/CONVENTIONS.md` § Makefile contract). A target
   may fail — with a clear, non-silent error — until its owning subsystem lands;
   that failure is expected and is not a defect in the subsystem task.

3. **`docker-compose.yml` ships now with only foundational, cross-cutting
   dependencies** (DynamoDB Local, a mail catcher) because `backend/tests` (repo
   tests run against DynamoDB Local) and FR-2.4 (local mail-catcher auto-detection)
   need them immediately. The API, runner and frontend services are added by the
   tasks that own them. `docker-compose.samples.yml` is declared empty
   (`services: {}`, valid per `docker compose config`) until the
   reproducibility-harness task populates it.

4. **`scripts/seed-dynamo.sh` and `scripts/create-tables.sh` ship as stubs** that
   `exit 1` with a message pointing at the owning task, rather than being omitted —
   so `make seed` fails with an explicit, readable reason instead of "no such file or
   directory", consistent with the "never a bare status code" rule in the interface
   standard extended to CLI output.

## Consequences

- Any task that finds the fixed Makefile contract genuinely wrong for its subsystem
  (e.g. a different command path is required) must write a new ADR proposing the
  change and get it reviewed — it may not edit `Makefile` silently.
- `make help`, `make test`, `make gates`, `make record` and `make up` are stable
  contracts other tooling (CI, onboarding docs, other agents) can depend on from this
  point forward.

## Alternatives considered

- **Let each subsystem task add its own Makefile targets incrementally.** Rejected:
  guarantees inconsistent naming and duplicate/overlapping targets across tasks
  working in parallel, and removes the single place a reader can check the full
  tooling surface.
- **Omit the stub shell scripts and directory READMEs entirely.** Rejected for the
  scripts (a missing-file error is a worse failure mode than a stub's explicit one);
  kept minimal for the READMEs (one paragraph, not speculative design).
