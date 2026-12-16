import { ApiError } from '../api'

/**
 * Whether the failure was the control plane saying "there is no such thing"
 * (`not_found`), as opposed to something a second attempt could get past.
 *
 * Screens addressed by an id out of the URL — a report, a capability map, a
 * findings list, a live run — all reach the same dead end when that id is
 * stale, mistyped, or points at something since deleted. They used to answer
 * it with a red banner and a "Retry" button, which is a control that cannot
 * work: the resource did not fail to arrive, it does not exist, and pressing
 * Retry re-runs the same request for the same 404. Offering an action that is
 * guaranteed to fail is worse than offering none, because the user reasonably
 * reads it as "this is transient, try again" and keeps pressing.
 *
 * Branching on `code` rather than `status` is the repository convention —
 * see the ApiError doc comment in src/api/client.ts.
 */
export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'not_found'
}

/** The label to hand ErrorBanner's `retry-label`: `undefined` hides the
 *  control entirely, which is what a not-found deserves. */
export function retryLabelFor(error: unknown, label = 'Retry'): string | undefined {
  return isNotFound(error) ? undefined : label
}
