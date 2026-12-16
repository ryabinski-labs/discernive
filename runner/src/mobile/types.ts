/**
 * The mobile surface's runtime seam.
 *
 * Why this file exists before anything can drive a device
 * ------------------------------------------------------
 * `mobile` has been a legal `surface` since the capability map schema was
 * written — `schemas/capability_map.schema.json`'s enum offers it, and
 * `phases/comprehension.ts`'s `CAPABILITY_FOUND` protocol offers it to the
 * model in as many words. Nothing else in the runner knew the value existed.
 *
 * That is not a missing feature, it is a hole in an invariant. ADR 0027 says a
 * run that never rendered a page may not report on an interface, and
 * `phases/testing.ts` enforces it by filtering `capability.surface === 'web'`.
 * The guard is written per surface, so `mobile` fell straight through it — and
 * `evidence/attribution.ts` does not catch what falls through, by its own
 * account: a run that captured one artifact keeps every other capability's
 * `tested` claim. A repository with a web front end and an Android app
 * therefore published its mobile capabilities as *observed*, at the full
 * rollup multiplier, from a session that read `MainActivity.kt` and never
 * started a device.
 *
 * So this interface is deliberately one method wide. It is not the beginning
 * of a device abstraction — issue #247 builds that. It is the hook the
 * ADR 0027 guard needs in order to be extended to a second surface, shaped
 * exactly like `tools/browser.ts`'s `BrowserRuntime.launchFailure()` because
 * that is the shape `testing.ts` already knows how to act on. Until a runtime
 * exists, the absence of one *is* the launch failure, and every mobile
 * capability is blocked rather than scored.
 */

/**
 * Whatever ends up owning an emulator or simulator for a batch.
 *
 * `phases/testing.ts` reads `launchFailure()` after the batch, never during
 * it — a device that failed to boot has to degrade the phase, but a device
 * that booted and then failed on one screen is a *finding* about the product,
 * and taking out the phase for it would cost every capability the batch still
 * had left to reach. That distinction is ADR 0027's and it is preserved here
 * verbatim rather than re-derived.
 */
export interface MobileRuntime {
  /**
   * Why no device was ever reached, or `null` if one was — and `null` too when
   * nothing ever asked for a device, since a runtime nobody called has not
   * failed.
   *
   * Must survive teardown: the caller reads this after the batch, by which
   * point the emulator is deliberately already gone.
   */
  launchFailure(): string | null;
}

/**
 * Stated when the run holds no `MobileRuntime` at all.
 *
 * Distinct from a runtime that failed to boot, and the distinction is worth
 * keeping in the reason string: a reader seeing this learns the *platform*
 * cannot yet reach an app, not that this particular product's app is broken.
 * Issue #247 replaces the cases that produce this one with real boot failures.
 */
export const NO_MOBILE_RUNTIME =
  'no mobile runtime is configured for this run, so no app was installed, launched or driven';
