# 0055 — The console is the target speaking about itself

Status: accepted

## Context

`models.EvidenceKind` once declared seven media a finding could cite. Two had
a producer. `har`, `trace`, `log`, `test_output` and `email` were enum values
nothing in the runner could emit, so a dimension whose only honest evidence was
a HAR or a log excerpt could not be evidenced at all — and `finding.schema.json`
requires at least one evidence item, so such a finding was not merely weaker,
it was dropped. `scoring.anchorScore` returns 5 for a dimension with no
findings, which makes an absent medium a guaranteed *perfect* score rather than
a missing way to phrase a defect.

#212 closed most of that the honest way: build the path or delete the value.
`har` and `trace` were deleted — across 36 recorded runs neither was ever cited
once, because nothing could produce one. `doc` and `email` were added back with
`doc-capture.ts` and `mail-capture.ts` in the same change that named them.
`test_output` got `cli-capture.ts`.

`log` was left as the single exception, and it was left for a good reason. It
had no producer either, but unlike the other three it *is* cited by real runs —
13 times across the corpus. Removing it would have made those findings
schema-invalid and dropped 14 of them, moving the NFR-9/14/15 figures in
`docs/m0-gates.md` for a reason that has nothing to do with any product being
measured. That is the circularity ADR 0033 forbids, arriving through the
vocabulary instead of through an alias table. So it stayed, on the condition
that it acquire a producer or the corpus stop depending on it.

The stated plan was to wait for Mode A (#199) — an environment provider that
owns the target's process and can therefore read its stdout and stderr.

## The wait was for the wrong thing

A web target driven through a real Chromium has been emitting its process
output the whole time, into a stream this runner has had a handle on since
`browser.ts` was written and never once read. `page.on('console')` and
`page.on('pageerror')` were unreferenced anywhere in `runner/src` outside
`env/self-provisioned.ts`, which uses `pageerror` for provisioning diagnostics
and stores nothing.

That output is the product speaking about its own execution: an uncaught
`TypeError`, a promise rejection nobody caught, a subresource that 404s, a CSP
violation. It is precisely what separates a `log` from an `api_response` — the
latter is a call this runner went and made, the former is the target's own
account of what happened inside it. It is the same distinction that kept
`email` from being folded into `api_response`.

The missing artifact was never the whole defect, either. Because nothing
listened, the model never *saw* these errors. A page that threw while
submitting reached it as a rendering that had not changed, and the write-up
that followed described the symptom and invented a cause — the failure mode
where a finding's reproduction is true and its explanation is not.

## Decision

`runner/src/tools/console-capture.ts` buffers the page's error output and
stores it as `log` evidence. Every citable evidence kind now has a producer,
and `finding.schema.json`'s list and `handoff.schema.json`'s are the same list.

**It is not a tool.** There is no `browser_console` for the model to call. The
capture is a side effect of every page-driving call in `BrowserRuntime`, and
the reason is the success metric #212 wrote for itself: *"If HAR and trace never
get cited once they exist, the constraint was never the capture path."* A tool
the model must think to call fails in exactly the case that matters most,
because not knowing an error happened is the defect. The notice is appended to
the tool result, quoting the first error inline and carrying the `evidence_id`,
so the model is told what happened and handed the id in the same breath.

**It is wrapped, not inlined.** The drain happens around each runtime method
rather than at each `outcome(...)` site, because the console has to come back
from a *refusal* as much as from a success: a click that was refused, or one
that timed out because the page threw, is where the error is the entire answer,
and those paths return early from a dozen places.

**A device log is a `log` too.** `device-capture.ts` stored logcat output under
`test_output`, which was only ever true in the sense that no better kind
existed. `test_output` is the bytes a test command the runner executed printed
(`cli-capture.ts`); logcat is the app's own process output. A crash filed under
the kind meaning "we ran a test" tells a reader the wrong thing about where it
came from, so it now records as `log`. This also makes the enum comment's old
justification — that `log` awaits an environment provider that owns the process
— visibly stale on the mobile path, where the runner boots the emulator and
launches the app itself.

## What is deliberately dropped

`error` and `warning` console messages and every uncaught page error are kept.
`console.log`, `info` and `debug` are not: they are unbounded application
chatter with no evidentiary value, and a run that stored them would be
recording a product's telemetry rather than its defects.

The residue is real and is stated rather than papered over. A product that
reports its own failures at `info`, or through a logger that never reaches the
console, is invisible here — **this module's silence is not evidence that a page
ran clean.**

Lines are capped three ways, and every ceiling is reported into the artifact
rather than silently applied: 1000 characters per line, 500 lines buffered, 50
distinct lines per artifact. Identical lines collapse with a count, because one
re-render loop would otherwise fill an artifact and push out the error worth
reading.

The artifact carries no timestamp. Evidence is content-addressed, so a body
that changed on every capture would store the same page's same error as a new
artifact each time it was seen, and a report would show a reader six artifacts
where there was one defect.

An error thrown after a batch's last tool call is lost. `close()` is teardown,
and an artifact recorded there would belong to no tool result and so could
never be cited — which is the one thing evidence must not be.

## Consequences

- Every value in `finding.schema.json`'s `evidence_item.kind` has a producer,
  for the first time since the vocabulary existed. Hard invariant 22 states it.
- `CAPTURED_EVIDENCE_KINDS` is now a runtime value, and `recorder.test.ts`
  asserts it against `handoff.schema.json`. The Go side already had this check;
  the runner had the identical seam between two hand-maintained lists and
  nothing holding them together.
- Findings about web functional defects can rest on the product's own error
  output rather than on the model's account of a rendering. Whether they
  actually do is the measurable question #212 asked, and the answer is the kind
  spread across a corpus run — if `log` is never cited now that it exists, the
  constraint was not the capture path.
- A run against a chatty product records more artifacts than before. The
  content-addressed store collapses repeats of the same output on the same
  path, so the growth is in distinct failures, which is the growth worth having.
