# 0041 — A mobile capability is identified by its destination, not by its screen class

Status: accepted

## Context

ADR 0032 settled that a capability is one feature on one surface, and ADR 0033
that ground truth is per surface. Neither says what *one feature* means on a
surface with no URLs.

The web, API and CLI surfaces all get their identity for free, from something
the product itself declares and that two independent readers cannot disagree
about: a route, a path plus method, a subcommand. `phases/recall/match.ts`
normalises each into a key and `dedupeEnumeratedItems` collapses two sources
that found the same thing. Mobile has no such handle. An app screen has, at
minimum, four plausible names:

| Name | Where it comes from | Problem as an identity |
| --- | --- | --- |
| The Activity or ViewController class | `AndroidManifest.xml`, a storyboard | A React Native app has exactly one Activity for the whole product |
| The navigation route name | `<Stack.Screen name="Conversation">`, a nav graph id | Absent in apps that navigate imperatively |
| The screen's visible title | The rendered UI | Changes with locale, and with the data on screen |
| The file that implements it | `src/screens/ConversationScreen.tsx` | A refactor renames the capability |

`docs/CONVENTIONS.md`'s enumeration-spread rule is what makes this urgent
rather than academic: when the same product enumerates a different number of
capabilities from run to run, that is a specification gap, and no number of
repeat runs narrows it. The rule was learned on the web surface, where the spread
was traced to a real ambiguity in what counted as one capability. Mobile has
that ambiguity *by default* and would arrive at it on the first run, not the
thirtieth — Example, the app this work was built against, has one Activity and
seventeen navigation destinations. A run that identified capabilities by
Activity would find one capability; a run that identified them by destination
would find seventeen. Both readings are defensible, and that is precisely the
problem: the count would be bimodal, and the report would present whichever one
this run happened to produce as the size of the product.

So the identity has to be decided before the count can be trusted, not after
the spread is measured.

## Decision

**A mobile capability is one navigable destination on one platform.**

Concretely, the identity is the destination a user can arrive at, whatever
mechanism the app uses to get them there:

- a navigation route name (`mobile:screen:conversation`),
- a launchable component (`mobile:android:activity:.mainactivity (launcher)`),
- a deep link or App Link (`mobile:android:deeplink:example-app://link`),
- an inbound intent filter or share target (`mobile:android:intent:send:image/*`).

`phases/recall/match.ts`'s `makeMobileItem` is where this is implemented, and
`phases/recall/mobile-nav.ts` is what reads them out of the repository.

Three consequences follow, and each is deliberate:

**The platform is part of the identity, never folded away.** Android and iOS
are separate targets built by separate toolchains, and ADR 0033 already says
ground truth is per surface. A destination that exists on both is two
capabilities, because a run can reach one and not the other — which is exactly
what happens today, since iOS interaction needs a harness Android does not.
Merging them would let an Android pass carry an iOS claim.

**A screen class is not an identity, and neither is a file.** Both are
implementation. A React Native app with one Activity has more than one
capability, and renaming `ConversationScreen.tsx` does not create a new one.

**An entry point is a destination even when it has no screen of its own.** A
share-sheet filter and a deep link are how a user *arrives*, and an app that
accepts `image/*` from the share sheet and crashes on it has a defect in a
capability — one that no screen-derived identity would have named. Example
declares three deep-link schemes and four share filters; an identity that
counted only screens would call all seven of those zero.

## What this deliberately does not do

It does not decide whether a WebView-only shell is `mobile` or `web`. That is
OQ-M5 and it is a different question — this ADR says how to count destinations
once the surface is settled, not which surface a hybrid app is on.

It does not make the identity stable across a redesign. A product that renames
its routes gets different capability keys, exactly as a web product that
restructures its URLs does. Identity is per-run and comparable across runs of
the same revision; ADR 0032 already accepted that trade.

It does not claim the enumeration is complete. `mobile_nav` reads static files,
so a destination registered purely at runtime is invisible to it, and an app
that navigates entirely imperatively enumerates only its manifest entries. That
under-count is stated as a coverage limit rather than hidden — the alternative,
inferring destinations from source, is the inference this whole surface exists
to stop.

## Consequences

Mobile capability counts become comparable between runs of the same revision,
which is the precondition for `docs/CONVENTIONS.md`'s enumeration-spread rule
meaning anything on this surface. Before this, a spread would have been
unreadable: it could equally have been the specification gap the rule is for,
or two runs picking different sides of a genuine ambiguity nobody had settled.

Counts will be **higher** than a screen-class reading would give, substantially
so for cross-platform apps — seventeen-plus rather than one, on the app this was
built against. That is not inflation. Those destinations exist, a user can reach
every one of them, and the previous number was an artefact of counting the
implementation instead of the product.

The comprehension prompt has to state this rule, because the model is the other
party that assigns capability keys, and an identity rule that only recall obeys
produces a permanent, meaningless miss list.

## Reversing this

Delete `makeMobileItem` from `runner/src/phases/recall/match.ts` and the
identity paragraph from the comprehension prompt, and mobile capabilities go
back to whatever key the model chooses per run. Do it only with a replacement
identity rule in hand: the failure mode is not an error, it is a count that
quietly means something different every time, which is the hardest kind of wrong
number to notice.
