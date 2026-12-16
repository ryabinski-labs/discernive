# 0027 — A browser that never rendered a page blocks the capabilities it was there to see

Status: accepted

## Context

`runner/src/tools/browser.ts` answers a failed launch the way a tool should: it
catches, and hands the model a sentence.

```ts
return outcome(`The browser could not be started: ${message}`, true);
```

Throwing there would be wrong. A single page that will not load is a finding
about the product, and taking out the phase for it would cost the run every
capability the batch still had to reach over `http_request`.

But that sentence was the whole record. The pipeline's degrade path —
`phase_degraded`, `DegradedPhase{phase, reason}`, capabilities `blocked` with a
reason — is reachable only from a thrown phase error, so a browser that failed
on *every* call looked, from `pipeline.ts`'s side, exactly like a phase that
completed. Whether the failure was mentioned at all came down to whether the
model chose to write it into `testing_notes`: model-authored prose, which is
the class of claim ADR 0025 and ADR 0026 exist to stop trusting.

Two production runs are what that cost. Run `dd0d91df` (2026-08-13) lost every
screenshot and both JS-rendered dimensions when the ADR-0008 image swap dropped
the chromium install. Run `923aa872` (2026-08-14) lost 13 capabilities the same
way — Crashpad refusing to start on a read-only rootfs — **and reported grade
A**. Both launch faults are fixed (issue #149). This is about the next one.

## Decision

> **A configured web surface plus a browser that never rendered a page is a
> degraded phase, not a note.**

`BrowserSession` records why it could not produce a page and whether it ever
produced one; `BrowserRuntime.launchFailure()` exposes that to the phase, which
reads it after the batch. When it is set, `runTestingPhase` returns
`status: 'degraded'` with a `browser_unavailable:` reason and re-states every
capability whose `surface` is `web` as `blocked` with that reason.

Nothing new is invented downstream. `pipeline.ts` already turns a degraded
batch into a `phase_degraded` event and a `DegradedPhase`, and hard invariant 6
already excludes `blocked` from scores and reports it as a coverage gap. The
grade stops claiming ground the run never covered because the ground stops
being counted.

Three boundaries are load-bearing:

**The whole of `BrowserSession.current()` is the failure, not `launch()`.** The
fault this exists for did not come from `launch()`: Crashpad kills Chromium
between the launch resolving and `newContext`, which Playwright reports as
`Target page, context or browser has been closed`. Keying on the literal launch
call would miss the exact run that motivated this.

**A failure followed by a success is not a failure.** `launchFailure()` returns
`null` once any page has been rendered. A transient fault the session recovered
from must not leave a phase amber — the same distinction the `phase_retry`
event type exists to keep in `pipeline.ts`.

**Scope is the capability's surface.** A capability whose surface is the
interface cannot have been assessed by a run that never saw the interface,
whatever else the batch reached over HTTP. An `api` or `cli` capability sharing
the batch keeps its result; a batch with no web surface is never offered a
browser at all, so there is nothing to fail and nothing to degrade.

## What this deliberately does not do

**It does not retry or repair the launch.** If Chromium cannot start, it cannot
start. Making the run survive that is `defaultLaunchOptions()`'s job and issue
#149's.

**It does not degrade a page that failed to load.** A browser that started and
then hit a 500 is the run working. Conflating the two would degrade a phase for
the defect it was there to find.

**It does not drop the batch's findings.** A finding produced over
`http_request` is still a finding. What is withdrawn is the *assessment* of a
web capability, not the evidence the run genuinely captured.

**It replaces the model's `rationale` on a blocked result rather than keeping
it alongside.** That sentence describes an assessment of a rendered page and no
page was rendered; leaving "the checkout form validates correctly" under a
`blocked` verdict puts the exact claim this exists to stop in front of a reader.
`scenarios_run` is left as the model reported it — whatever the batch did over
HTTP, it did.

## Alternatives rejected

**Throw from the browser tool on a launch failure.** This reaches the existing
degrade path with no new plumbing, and it is wrong twice: the model is never
told what happened, and one bad page takes out capabilities the batch could
still have tested over HTTP. The tool's string stays; this adds a second,
structural record beside it.

**Downgrade to `inferred` instead of blocking, as ADR 0025 does.** 0025 rejected
blocking for the run it was about, and correctly: that run *could* have
exercised the product and chose to read the source instead, so a weaker reading
was still a real input. This is the opposite case. The run could not exercise
the product, and there is no source-derived reading behind a `tested` verdict on
a page that was never fetched — `inferred` at 0.6 weight would score a claim
with nothing at all behind it.

**Leave it to `downgradeUnevidencedResults` (ADR 0025).** That check is
run-wide: one artifact captured anywhere keeps every other capability's `tested`
claim. A batch that screenshots nothing but records twenty `http_request`
exchanges passes it, which is precisely the run this is about.

**Block every capability in the batch, not just the web ones.** An API
capability has no browser to lose. Blocking it would report a coverage gap the
run does not have.

## Reversing this

Delete the `browserFailure` read and the `blockSurface(..., 'web', ...)` call
in `runner/src/phases/testing.ts`'s `finalize`. (`blockWebSurfaces` was renamed
and parameterised by ADR 0040, which extends this rule to the mobile surface —
the filter here was per surface, and `mobile` fell through it.) Do not reverse it by keeping the
degrade and dropping the `blocked` results — a `phase_degraded` chip beside a
full set of passing dimension results is the shape `923aa872` already had, and
the chip is not what the score reads.
