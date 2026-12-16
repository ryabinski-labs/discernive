/**
 * Turns a `ProvisioningFailure` into `blocked` `DimensionResult`s for every
 * capability in the run's Capability Map (acceptance criterion 2). This is
 * what lets Phase 2 degrade instead of killing the run: nothing here
 * throws or halts the pipeline — it produces ordinary, schema-valid
 * results that hand-off to scoring, which already knows how to treat
 * `confidence: 'blocked'` (hard invariant 6 — "excluded from scores and
 * reported as a coverage gap. It never reads as passing.").
 */
import type { DimensionResult } from '../schemas/index.js';
import type { ProvisioningFailure } from './types.js';

/**
 * This run only emits `DimensionResult`s for functional (D1) and
 * reliability (D2) — see `runner/src/schemas/dimension_result.schema.json`'s
 * `$comment`. Every blocked capability gets one entry per scored
 * dimension, so a scoring/coverage read of the run sees the same shape it
 * would for a capability that *was* tested.
 */
export const SCORED_DIMENSIONS = ['functional', 'reliability'] as const;

/** Minimal shape `blockAllCapabilities` needs — the full `Capability` type is unnecessary here. */
export interface BlockableCapability {
  readonly capability_key: string;
}

/**
 * The machine-readable string stored in `blocked_reason`: the stable
 * `ProvisioningFailureReason` code, so a caller can `.split(':')[0]` and
 * `switch` on it, followed by the human-readable message for the report
 * surface. `DimensionResult.blocked_reason` is schema-typed as a free
 * string (PRD Appendix C), so the reason code is embedded as a prefix
 * rather than a separate field.
 */
export function formatBlockedReason(failure: ProvisioningFailure): string {
  return `${failure.reason}: ${failure.message}`;
}

/**
 * Produces one `blocked` `DimensionResult` per (capability, scored
 * dimension) pair — every capability in `capabilities`, none skipped.
 * `confidence` is always `'blocked'` and `blocked_reason` always set, per
 * `dimension_result.schema.json`'s `if confidence === 'blocked' then
 * required blocked_reason`. `score: 0` is a schema-required placeholder
 * only — hard invariant 6 means it is never read as a passing score.
 */
export function blockAllCapabilities(capabilities: readonly BlockableCapability[], failure: ProvisioningFailure): DimensionResult[] {
  const blockedReason = formatBlockedReason(failure);
  // `production_policy` is the one reason in this union that is not a
  // provisioning failure — the target came up fine and we chose not to
  // exercise it. Saying "provisioning failed" there is a false statement
  // about the customer's environment, and it is the statement that made a
  // policy-blocked production run read as a broken deployment.
  const rationale =
    failure.reason === 'production_policy'
      ? `The target was reachable; the platform did not exercise this capability by policy (reason: ${failure.reason}). See blocked_reason for detail.`
      : `Environment provisioning failed before this capability could be tested (reason: ${failure.reason}). See blocked_reason for detail.`;
  const results: DimensionResult[] = [];
  for (const capability of capabilities) {
    for (const dimension of SCORED_DIMENSIONS) {
      results.push({
        capability_key: capability.capability_key,
        dimension,
        score: 0,
        confidence: 'blocked',
        blocked_reason: blockedReason,
        rationale,
        scenarios_run: 0,
      });
    }
  }
  return results;
}

/**
 * Gives every capability that produced no `DimensionResult` at all one blocked
 * result per scored dimension, so the hand-off can state the gap instead of
 * being rejected for it.
 *
 * `backend/internal/runs.validateResultsReferences` answers a capability with
 * no dimension result with `invalid input: capability "<key>" has no dimension
 * result` and a 400, which discards the whole assessment — every other
 * capability's results, every finding, every artifact. That trade is backwards.
 * A capability the testing phase never reached is precisely what hard
 * invariant 6 describes: excluded from the score, reported as a coverage gap,
 * never read as passing. docs/CONVENTIONS.md's error-handling rule already
 * says so in as many words — "after a capability map exists, a failing phase
 * degrades — affected capabilities become `blocked` with a reason".
 *
 * The reason names the run's own shortfall rather than blaming the target: the
 * platform does not know why it produced nothing for this capability, only
 * that it did, and a customer must not read a platform gap as a product fault.
 */
export function blockUnassessedCapabilities(
  capabilities: readonly BlockableCapability[],
  results: readonly DimensionResult[],
): DimensionResult[] {
  const assessed = new Set(results.map((result) => result.capability_key));
  const filled: DimensionResult[] = [...results];
  for (const capability of capabilities) {
    if (assessed.has(capability.capability_key)) {
      continue;
    }
    for (const dimension of SCORED_DIMENSIONS) {
      filled.push({
        capability_key: capability.capability_key,
        dimension,
        score: 0,
        confidence: 'blocked',
        blocked_reason:
          'not_assessed: the testing phase produced no result for this capability. This is a gap in the run, not an observation about the product.',
        rationale: 'Nothing was assessed for this capability, so this run reports no verdict on it. See blocked_reason.',
        scenarios_run: 0,
      });
    }
  }
  return filled;
}
