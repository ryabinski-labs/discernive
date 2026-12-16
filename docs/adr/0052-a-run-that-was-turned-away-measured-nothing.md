# 0052 — A run that was turned away measured nothing

Status: accepted

## Context

Example reviewed run `e315b7bb…` (2026-08-27, 155 capabilities) and disproved
six of its claims. Four were one defect and are answered by ADR 0051. The
remaining two are also one defect, and it is a different one:

| What the run saw | What it filed |
|---|---|
| `429` with a `Retry-After`, from an API doing exactly what a rate limiter is for | a High-severity functional defect |
| a flow it never authenticated its way into | a **Critical** |

Neither response says anything about the product. Both were scored as though
they did.

From inside a testing session a refusal and a failure look identical: the
request went out, nothing usable came back, and the capability's acceptance
criteria are unmet. The producer has no way to tell "this endpoint is broken"
from "this endpoint declined to talk to *me*, correctly", so it writes up the
first — with a mechanism, a severity and a recommendation, in the same
confident register it uses for a real 500.

The cost is not the wasted turns, though there are plenty of those. A
Critical anchors its dimension at 0 (`scoring/weights.go`, PRD §6.2). So one
refusal the run mistook for a failure moves the customer's Product Score, and
the customer is the one who has to disprove it.

### The trap in the obvious fix

Removing the false finding is not the fix. `anchorScore` returns **5** for a
dimension with no findings. So a rule that only demoted the finding would
replace a fabricated defect with a fabricated *pass* — a perfect functional
score for a capability the target never let the run near.

That is the worse of the two errors. A reader can argue with a defect they can
see; nothing on the report would say the 5 was unearned. Hard invariant 6
exists for exactly this: absence must never read as passing.

## Decision

**A response that refused this run is not evidence about the product, and a
dimension whose findings were all such responses is a coverage gap.**

Two statuses qualify, and the narrowness is the point:

- **`429`, whatever the auth mode.** A throttle refuses a recognised caller as
  readily as an anonymous one.
- **`401`/`403` where the call carried no session.** The target correctly
  refused an anonymous caller.

An **authenticated** `401`/`403` is the opposite finding — a product turning
away an identity it issued itself — and is untouched. So is every `5xx`.

### Read from the record, not from the prose

The check reads `db.EvidenceCall`: method, path, status and auth mode, written
by the runner at the point it performs the call and never by the model (hard
invariant 10). This is the platform reading its own record, which is the same
standing `causeIsSupported` has, in the same function, for the same reason.

`EvidenceCall.Authenticated` is a `*bool`, so "the call carried no session"
and "this runner never recorded the auth mode" stay different facts. An
older hand-off that records neither is left alone rather than guessed at.

### Both halves, or neither

1. A scored finding whose cited artifacts are **all** refusals becomes
   `source: unconfirmed` — still reported, no longer scored (FR-3.3).
2. A dimension result that scores and whose findings were **all** demoted by
   (1) becomes `blocked`, with a `rate_limited:` or `identity_not_sent:`
   reason.

(2) is not tidying up after (1); it is the half that stops the anchor-at-5
trap above. A dimension that still holds one real finding is anchored by that
finding and is left alone.

### What it deliberately will not do

**It will not read an artifact it cannot check.** A screenshot, a doc excerpt
or a captured log has no recorded status, and may well show a broken page on
its own. A finding citing one is left alone, as is a finding citing a ref the
hand-off does not carry. Demoting on evidence nobody looked at would be this
same mistake pointed the other way: the platform deciding the product is fine
from something it never read.

**It cannot see `Retry-After`.** `EvidenceCall` carries no headers, on purpose
— request headers hold the run's session and its injected credentials and are
rendered verbatim rather than redacted. So the `429` rule does not require the
header, and the small real cost is that "this API throttles without saying
when to come back" stops being a scored finding and becomes an unconfirmed
observation. The runner sees the header at the point of the call and says so.

### Three layers, none redundant

| Layer | What only it can do |
|---|---|
| `runner/src/tools/http-capture.ts` | Quote the actual `Retry-After`. The control plane cannot see it. |
| `runner/src/phases/testing.ts` (`REFUSAL_POLICY`) | Turn the refusal into a **retry**. A capability retested after a backoff beats one correctly reported as unmeasured. |
| `backend/internal/runs/turned_away.go` | Hold regardless of runner version, model, or prompt. |

The prompt block is unconditional, unlike every other policy in that phase:
every target can refuse a caller, and nothing about the product's shape
changes the answer.

## Consequences

A run whose target throttles it now reports coverage gaps instead of defects,
and the two new reason codes are grouped under their own causes on the Report
screen rather than landing in "Other" — `rate_limited` was matching nothing,
and `identity_not_sent` was matching `credentials`, which is close enough to
be misleading: the run may hold a perfectly good credential and simply have
called without it.

Both codes are disclosable, so their text reaches the customer verbatim. That
is safe here and not in general: `internal/runs` writes both sentences, where
`testing_phase_failed` carries an arbitrary caught exception.

Coverage goes **down** on a rate-limited target, and that is the correct
direction. The run did not measure those capabilities.

A genuine finding can be demoted by this rule: a 401 that really is wrong,
filed citing only the anonymous call that produced it. Its own evidence does
not support it either way, so it lands as an unconfirmed observation — visible,
unscored, and recoverable by a run that sends the session.
