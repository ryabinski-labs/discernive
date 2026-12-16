# 0018 — `make qa-e2e`, recorded retroactively

Status: accepted

## Context

The `Makefile` is frozen: "every target name and the command path it invokes
are fixed here. No later task edits this file." Five amendments have been
made since, each recorded as a numbered `EXCEPTION` block in the Makefile
header and (for four of them) an ADR.

`qa-e2e` is a sixth amendment that was never recorded. It landed in commit
`41d647b`, which added the target and `scripts/qa-e2e.mjs` alongside two
unrelated fixes. The commit message describes the harness at length, so the
change was deliberate and reviewed — but the Makefile header was not
updated, no ADR was written, and `tests/repo_scaffold.bats`'s target-set
assertion was not updated either.

That last point is why this went unnoticed for so long. The assertion pins
`make help` to the original eleven scaffold targets, so it had already been
failing since `test-bats` landed under EXCEPTION 2. A tripwire that is
always red cannot distinguish an authorised amendment from an unauthorised
edit; `qa-e2e` arrived into a suite that was already failing for a different
reason and added no new signal.

## Decision

Record `qa-e2e` as EXCEPTION 6 in the Makefile header and keep the target.

The target itself is not in question: `scripts/qa-e2e.mjs` drives 29
end-to-end UI scenarios against a running local stack in a real browser, and
a documented entrypoint for it is worth having. What was missing is the
paperwork the freeze contract requires, and the remedy for missing paperwork
is to write it, not to remove working code.

Deliberately **not** wired into `make test`: `qa-e2e` needs a stack that is
already up and seeded, and `test-bats` tears the compose stack down.

`tests/repo_scaffold.bats` gains a companion assertion — every target beyond
the original scaffold set must be named by an `EXCEPTION` block in the
Makefile header. This is what makes the freeze self-enforcing rather than
dependent on a reviewer noticing: adding a target now fails the suite until
its exception is documented. It is the check that found this omission.

## Consequences

- The Makefile header gains an EXCEPTION 6 block. No recipe changes.
- `make help`'s target set is pinned again, at fourteen targets, and every
  one beyond the original eleven is traceable to an exception block.
- The next undocumented amendment fails `tests/repo_scaffold.bats` with the
  offending target named, instead of blending into a suite that was already
  red.
- `qa-e2e`'s help text says "27 end-to-end UI scenarios" while
  `scripts/qa-e2e.mjs` and commit `41d647b` both say 29. Left alone here —
  it is a copy fix, not a contract change, and this ADR is about the
  contract.
