# 0040 — An app the run never reached on a device blocks the capabilities it was there to see

Status: accepted

## Context

ADR 0027 settled that a run which never rendered a page may not report on an
interface. `runner/src/phases/testing.ts` enforces it, and the enforcement is a
filter:

```ts
capabilities.filter((capability) => capability.surface === 'web')
```

That is the right scope for the rule it implements — an API capability sharing
the batch has no browser to lose — but it is written per surface, and the
capability map has five. `mobile` is one of them, and it has been legal since
the schema was written:

| Location | What it offers |
| --- | --- |
| `schemas/capability_map.schema.json:142` | `"surface": { "enum": ["web", "api", "cli", "mobile", "background"] }` |
| `schemas/types.gen.ts:57` | `surface: 'web' \| 'api' \| 'cli' \| 'mobile' \| 'background'` |
| `phases/comprehension.ts:273` | `CAPABILITY_FOUND` offers `"surface":"web\|api\|cli\|mobile\|background"` to the model verbatim |
| `phases/comprehension.ts:373` | `VALID_SURFACES` accepts it |

Nothing else in the runner knew the value existed. No recall source can read an
`AndroidManifest.xml` or a navigation graph, so a mobile capability is never
*enumerated* — it is neither `mapped` nor a `miss`, and leaves the recall
calculation entirely. No tool can drive an app, so the model is left with
`Bash`, whose output passes through the model before anything records it. And
no branch of the ADR 0027 guard names `mobile`, so nothing stopped the result.

`evidence/attribution.ts` does not close the gap, and says so in its own header:

> A run that captured *one* artifact therefore keeps every other capability's
> `tested` claim. That is over-credit, and it is the honest ceiling of what
> run-wide attribution can assert.

Compose those on a repository with a Vue front end and an Android app.
Comprehension enumerates the app's screens as `mobile`. Recall omits them.
Testing offers no mobile tool, so reading `MainActivity.kt` and reporting seven
clean dimensions is both available and cheaper than exercising anything — the
same economics ADR 0025 was written about. The browser captured web
screenshots, so the run has artifacts, so ADR 0025 downgrades nothing. No
mobile branch exists, so ADR 0027 blocks nothing. **The mobile capabilities
publish as `tested`, at the full 1.0 rollup multiplier, from a session that
never started a device.**

Hard invariants 9, 11 and 14 each forbid that for every other surface. It was
reachable with no configuration, on any repository that ships an app beside a
web front end.

## Decision

> **A configured mobile surface plus a run that never reached an app on a
> device is a degraded phase, not a note — and the guard is written per
> surface, not per runtime.**

`runner/src/mobile/types.ts` defines `MobileRuntime`, one method wide, shaped
deliberately like `tools/browser.ts`'s `BrowserRuntime.launchFailure()` because
that is the shape `testing.ts` already knows how to act on. `TestingPhaseConfig`
takes an optional `mobile`. When a batch contains a `mobile` capability and
either no runtime is configured or the runtime reports a launch failure,
`runTestingPhase` returns `status: 'degraded'` with a `mobile_unavailable:`
reason and re-states every `mobile` capability as `blocked`.

`blockWebSurfaces` becomes `blockSurface(results, surface, reason, rationale)`.
That rename is the point rather than tidiness: **the first guard was enforced by
a filter that silently excluded four other surfaces, and writing the second one
out longhand would reproduce exactly that.** A third surface now costs a call,
not a copy.

The absence of a runtime *is* the launch failure, and it is reported with its
own wording (`NO_MOBILE_RUNTIME`) so a reader learns the platform cannot yet
reach an app rather than that this product's app is broken. Issue #247 replaces
those cases with real boot failures.

Nothing new is invented downstream. `pipeline.ts` already turns a degraded batch
into a `phase_degraded` event and a `DegradedPhase`, and hard invariant 6
already excludes `blocked` from scores and reports it as a coverage gap.

## What this deliberately does not do

**It does not make mobile testable.** No app is built, installed or driven, and
recall still cannot see one. This closes a correctness hole; epic #245 is the
feature, and #249 is the recall half. A platform that cannot honestly say "I did
not measure this" could not be trusted to say "I measured this" either, so this
lands first regardless of whether the rest is ever approved.

**It does not degrade a batch that has no mobile capability.** `hasMobileSurface`
gates the whole check, so every existing run is bit-for-bit unaffected.

**It does not block a device that worked and then failed.** A runtime that
launched and then failed on one screen is a *finding about the product*, exactly
as ADR 0027 rules for a browser that rendered one page and not the next. Taking
out the phase for it would cost the run every capability the batch still had to
reach.

**It does not block surfaces that share the batch.** `blockSurface` touches only
its own surface's keys. The two calls accumulate — a batch can lose both a
browser and a device, and a reader needs both reasons — but neither is
contagious.

## Consequences

- A repository shipping an app now reports its mobile capabilities as a stated
  coverage gap rather than as passing. Product scores on such repositories will
  **fall**, and that is the correction: the previous number was measuring
  nothing.
- `mobile` remains emittable by comprehension. That is deliberate — the map
  should record what the product has, and the run should be honest about what it
  reached. Suppressing the surface at comprehension would hide the gap instead
  of stating it, which is the failure mode invariant 14 exists to prevent.
- The `MobileRuntime` seam is load-bearing for #247 and nothing else depends on
  its shape yet, so it is cheap to change while it has one method.

## Reversing this

Delete the `mobileFailure`/`mobileBlockedReason` reads and the second
`blockSurface` call in `runner/src/phases/testing.ts`'s `finalize`. Do not
reverse it by keeping the degrade and dropping the `blocked` results — a
`phase_degraded` chip beside a full set of passing dimension results is the
shape ADR 0027 already rejected, and the chip is not what the score reads.
