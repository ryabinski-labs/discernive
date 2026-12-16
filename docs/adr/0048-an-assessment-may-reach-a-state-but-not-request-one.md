# ADR 0048 — An assessment may reach a state, but not request one

**Status:** Accepted
**Date:** 2026-08-27
**Supersedes nothing. Extends:** ADR 0030 (a score nothing measured is withheld, not zero), ADR 0046 (a capability read about is not a capability reached)

## Context

`phases/assessment.ts` built its browser with `nonDestructiveOnly: true`
hard-coded, rather than forwarding the target's action policy the way
`phases/testing.ts` does. The reasoning written beside it was that the phase
measures and has no reason to click anything.

That is true of most of what the phase does and false about the part that
decides the grade. `browser_click` and `browser_fill` are not only how a run
*changes* a product; they are also the only way a run *arrives* at most of what
a product renders. A modal, an expanded menu, a form showing what it says about
a value it rejected, a control that enables once a field is valid — none of
these has a URL, and every one of them is a place layout commonly breaks.

So D5 measured what each capability renders on arrival and nothing else. With
`internal/scoring` anchoring a dimension with no findings at 5, the consequence
was not a cautious visual score. It was a score for the quietest version of
every page, published as a score for the page. This is the same shape as the
failures ADR 0046 and the D5/D7 producers were each written to close: a run
that measured a fraction of something and reported the fraction as the whole.

Opening the flag alone would have changed nothing. `inspect_layout` navigated
to its `path` once per viewport, so any state a click produced was destroyed by
the very call that would have measured it. Both halves are required, or neither
does anything — which is exactly the kind of change that ships, deploys green,
and stays inert.

## Decision

### The phase forwards the policy; it does not invent one

The assessment browser reads the same two authorities `phases/testing.ts`
reads: the target's `nonDestructiveOnly` action policy, and — for a production
target — the project's `production_authorization`.

Fail-closed on the second. `env/mode-b.ts` refuses to provision a production
target carrying neither, so a target that arrives here with neither was
assembled by a path this phase cannot account for, and the narrow reading is
the safe one. Checking only the first flag is the defect that blocked all 49
capabilities of an authorized target on 2026-08-16; checking neither would be
the same mistake pointing the other way.

Withholding interaction is **not** blocking the dimension. A non-destructive
target still gets a full `inspect_layout` at both viewports. What it loses is
the states behind an interaction, and the prompt says so in those words rather
than leaving the model to report a partial measurement as a whole one.

### `inspect_layout` measures in place when given no path

Called without a `path`, it measures the page exactly as it stands, without
navigating. That is the only way a rendering with no URL gets measured at all.

In place it measures **one** viewport, the width the page is already at, and
the report says so. The state cannot be re-established at a second width by
this call, and silently reloading to get there would return a measurement of
the page *behind* the modal while the caption claimed otherwise. A single width
reported in the words of a two-viewport inspection is how a defect at one size
becomes a claim about every size.

Containment does not lapse because the call stopped choosing the URL: an
in-place inspection of `about:blank`, or of a page that wandered off the
target, is refused and measures nothing.

### Interaction is granted producer by producer

The policy flag decides whether `browser_click` and `browser_fill` are
registered at all. `browserToolsNamed` decides which producer receives them,
and only D5 does.

- **D6** clears the cache and measures a navigation by definition. A page
  already driven into a state is precisely the contaminated load the dimension
  exists to avoid.
- **D3** measures a tab order, and `inspect_usability` reloads to take it — so
  a form driven into a validation state by a `fill` is reloaded away by the
  call that would measure it. The tab order of an open modal is a real and
  valuable accessibility measurement, and reaching it needs an in-place mode of
  D3's own. That is deliberately not in this ADR.
- **D4** has no browser.
- **D7** declines on principle, below.

A tool offered to a producer that cannot use it is not a harmless extra. It is
a timebox spent building states nothing reads.

### The HTTP tool stays non-destructive, unconditionally

This is the asymmetry, and it is the main decision here.

A click reaches a state the product offers its own users, and **the product**
decides what request that state sends. A hand-written request decides the
method itself. The first is how an assessment sees a page it otherwise could
not; the second is how a security assessment stops being one.

For D7 the restriction is structural rather than instructional: a tool that
cannot issue a mutating method cannot be talked into proving a vulnerability by
exploiting it. Widening `http_request` because the browser widened would trade
that dimension's credibility for coverage the browser already supplies.

## Consequences

- D5 can measure modals, expanded menus, validation states and enabled-once-
  valid controls on any target whose operator permitted actions. Visual scores
  on those targets will move, and some will fall — that is the correction, not
  a regression.
- Non-destructive targets are unchanged in every respect, and their D5 prompt
  now states the boundary instead of implying the measurement was complete.
- A production target still needs `production_authorization` before this phase
  will click anything, and the run says which of the two modes it had.
- An in-place finding is a finding at one width. Nothing in the report should
  read it as a responsive defect, and the tool's own output says so.
- ~~**D3 is knowingly left behind.**~~ *(Closed by ADR 0049, 2026-08-27.)*
  The single best usability evidence there is
  — what a product says when you submit a bad form — is still out of reach, no
  longer because the run may not type but because the probe cannot measure a
  page it did not load. Closing that needs the same treatment `inspect_layout`
  received here.
- The `background` surface still has no producer, and mobile capabilities are
  still blocked upstream of all of this (ADR 0045). This ADR moves the ceiling
  on web assessment only.
