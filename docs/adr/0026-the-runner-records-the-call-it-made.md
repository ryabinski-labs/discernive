# 0026 — The runner records the call it made

Status: accepted

## Context

`finding.reproduction_steps` is written by the model. The schema requires it
whenever `source: reproduced` (`minItems: 1`, enforced at the tool-call layer),
so every reproduced finding has steps — but "has steps" and "the steps are what
happened" are different claims, and nothing held a record that could tell them
apart.

This is the asymmetry [ADR 0025](0025-an-unevidenced-claim-is-inferred.md) closed
for `confidence`, one layer down. There, a run could report `tested` without
having observed anything; here, a run can narrate a request sequence it never
issued. Both are claims about the run, trusted because nothing compared them to
the run.

The record already existed and was being thrown away. `http-capture.ts` performs
each request itself and formats the method, path, status and auth mode into a
prose `summary` — `"GET /api/notes?page=2 → 200"` — which is stored as the
artifact's caption and is unparseable by anything downstream.

## Decision

**The runner records the call it performed as structure, at the point it
performs it, and the report shows it beside the run's own account.**

`CapturedEvidence` gains a `call` — method, path, status, and whether the run's
session was attached. `http-capture.ts` fills it from the resolved URL and the
real response; `browser.ts` fills the path from `page.url()`. Neither reads
anything the model supplied.

The report shows these under **What the run actually sent**, kept as a separate
field from **Reproduction steps** rather than merged into it. They are two
different kinds of statement, and merging them would let the stronger one lend
its authority to the weaker.

### Attribution is by citation, and it is real

Unlike ADR 0025's confidence rule, this is genuinely per-finding. A finding
cites `evidence[].ref`; `reconcile.ts` already verifies that the ref names
something captured; each captured artifact corresponds to exactly one call. The
citation is the join, and it is checked before this ever reaches a reader.

Nothing new is asked of the model. Asking it to declare which call belonged to
which finding would return the attribution to model-authored text, which is the
thing this exists because we cannot trust.

### What it deliberately does not carry

**No headers, and therefore no reconstructed `curl`.** The request headers hold
the run's session and its injected credentials. Unlike a captured body, these
fields are structure rendered verbatim — they do not pass through
`redactSecrets` or `redact.MustRedactBeforeWrite`, because they are not free
text and there is nothing to scan. `authenticated` is a boolean for exactly this
reason: it tells a reader a session was required without handing them the token
that satisfied it.

**No method or status for a screenshot.** A screenshot is of a rendered page;
the navigation that produced it may have been several redirects and interactions
earlier. The record carries the path and says nothing else, and the report names
it a page rather than leaving a bare path in a list of requests, where it reads
as a request whose verb went missing.

**No ordering claim.** The report lists calls in citation order and does not
number them. The run recorded no sequence, and numbering would assert one.

### A collapse withdraws the attribution

Evidence is content-addressed, so identical bytes become one artifact. An
`api_response` cannot reach this from two different calls — the stored exchange
begins with its own request line, so differing calls produce differing bytes —
but a screenshot can: two pages that render the same pixels hash the same.

When a second capture collapses onto a stored artifact whose call differs, the
call is **dropped** rather than kept. Keeping the first would attribute the
artifact to a page that may not have produced it. Absent means "this artifact
cannot name one call", which is true, and is a different fact from a call that
named no method.

## Consequences

The call travels with a *stored* artifact. `persistEvidence` writes the pointer
only after the bytes are stored, so an artifact whose PUT failed carries no call
either. This is deliberate: the alternative is a pointer that outlives the
object it points at, which is the invariant `retrievable` exists to hold.

A practical effect: with `EVIDENCE_BUCKET_NAME` unset — the local stack — no run
lists any evidence, so no recorded call is shown locally. That is the same gap
that makes every local finding read "Captured, not stored", and it is not
specific to this change.

## Alternatives rejected

**Ask the prompt for better steps.** The steps are already required and already
present. The defect is not that they are missing, it is that nothing checks
them. A prompt asking the model to be accurate about what it did is another
model-authored claim.

**Replace `reproduction_steps` with the recorded calls.** The narrative carries
things the record cannot: which value made the request interesting, what to look
for in the response, why the third call is the one that proves the defect. The
record is not a better version of the account; it is a different statement, and
both are worth having.

**Reconstruct a runnable `curl`.** The most useful-looking option and the one
that puts credentials on screen. See above.

**Record every tool action, not only the ones that captured.** A run-level
action log has no join to a finding, so it would answer "what did this run do"
rather than "what is this finding based on" — and the second is the question a
reader arrives with.

## Reversing this

Do not reverse it by adding headers to `EvidenceCall` so a `curl` can be
rebuilt. That is the change this ADR most expects a later agent to make, and it
puts the run's session and injected credentials into stored metadata and onto a
rendered page.
