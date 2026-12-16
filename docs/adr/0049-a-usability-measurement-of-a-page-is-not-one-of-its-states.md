# ADR 0049 — A usability measurement of a page is not one of its states

**Status:** Accepted
**Date:** 2026-08-27
**Extends:** ADR 0048 (an assessment may reach a state, but not request one). **Closes** the consequence that ADR recorded as "D3 is knowingly left behind".

## Context

ADR 0048 gave D5 `browser_click` and `browser_fill` on a target whose operator
permitted actions, and gave `inspect_layout` an in-place mode so a state a
click produced survived the call that measured it. It closed with an admission:

> **D3 is knowingly left behind.** The single best usability evidence there is
> — what a product says when you submit a bad form — is still out of reach, no
> longer because the run may not type but because the probe cannot measure a
> page it did not load. Closing that needs the same treatment `inspect_layout`
> received here.

This is that treatment. The argument is the same one, and it is worth restating
because usability is where it bites hardest.

`inspect_usability` navigated to its `path` before every walk, and the comment
beside the navigation gave a real reason: a tab order is a property of a
freshly loaded document, and a page some earlier call left half-way through a
flow has a tab order that is a fact about that state rather than about the
page.

That reason is correct and it is exactly backwards as a *default*. The tab
order of a state is a fact about that state — and a state is precisely the
thing worth measuring. Whether focus moves into a dialog when it opens; whether
it can be taken back out; whether the page behind it is still reachable;
whether the message a form prints about a value it rejected is attached to the
field it is about, or announced to anyone who cannot see it. Not one of these
has a URL. All of them are the difference between a product a keyboard user can
operate and one they cannot.

So every usability score this platform has published was a score for the
entrance to each capability. With `internal/scoring` anchoring a dimension with
no findings at 5, a form whose validation message is invisible to a screen
reader scored the same as one that gets it right — and scored well, because the
empty form it was measured from was clean.

## Decision

Three changes, and the first two are only useful together.

1. **`inspect_usability` walks in place when called with no `path`.** It
   navigates nothing and resizes nothing: a `goto` discards the state, and a
   resize re-renders the page and can close the thing being measured. It is one
   width, the width the page is already at, and the report says which mode ran.

2. **D3 gets `INTERACTION_BROWSER_TOOLS`** on the same condition D5 does — the
   target's own `nonDestructiveOnly` policy, and `production_authorization` for
   a production target. Typing into a form with a probe that reloads measures
   the empty form; inspecting in place with no way to type measures the
   entrance. Neither half alone buys anything.

3. **The prompt describes the tools the phase actually built**, read off
   `browserToolsNamed` rather than off the target's policy a second time. On a
   non-destructive target it states the boundary instead of implying the
   measurement was complete.

## What the in-place mode reports, and one thing it does not do

An in-place traversal **resumes from wherever the state left the browser's
focus position — it does not restart at the top of the document.** This is a
property of the engine, not a choice: the *sequential focus navigation starting
point* is set by the click that built the state and survives the probe's
`blur()`, which clears only `document.activeElement`.

It is also the more useful measurement, being where a keyboard user who just
reached the state actually is. But it has to be said out loud in the report and
in the prompt, because a walk that reports two stops after the control that
opened a dialog would otherwise read as a page with two focusable controls —
a clean bill of health for a document nobody walked.

This was found by running the probe against a real Chromium, after the
stub-level suite had passed. The first version of the report claimed the
opposite in as many words. `usability-live.probe.test.ts` now pins the real
behaviour, with a page whose dialog controls are absent from the document until
a click adds them.

## Consequences

- D3 can measure validation states, open dialogs and expanded menus on any
  target whose operator permitted actions. Usability scores on those targets
  will move, and some will fall — that is the correction, not a regression.
- Two defect classes become reachable that no inspection of a URL could see: a
  dialog whose tab order leads back out into the page behind it, and a
  validation message with no label association and no live region.
- An in-place walk covers the document from the state onward and no further
  back. The entrance inspection is still required, and still covers the rest;
  the report of each says which it is.
- A finding from an in-place walk must carry the clicks and fills that built
  the state in its `reproduction_steps`. Without them the steps reproduce the
  empty page, where the defect is not, and a reader who follows them concludes
  the finding is wrong.
- Non-destructive targets are unchanged in every respect.
- `browser_open` is still withheld from D3. A page it loads is a page a `path`
  already loads, with the confinement check in one place; offering it would add
  only a second way to leave a page sitting and then measure it as a state.
- The `background` surface still has no producer, and mobile capabilities are
  still blocked upstream of all of this (ADR 0045). Like ADR 0048, this moves
  the ceiling on web assessment only.
