/**
 * Refuses to let a run claim it *observed* something it captured nothing for.
 *
 * `confidence` is one of the two model-authored enums the scoring engine
 * trusts (see backend/internal/scoring/weights.go's package doc), and
 * `tested`/`partial` both carry a rollup multiplier of 1.0 — a dimension
 * result claiming either counts at full weight toward the Product Score. That
 * claim was, until now, entirely on the model's word. Nothing checked it
 * against what the run actually recorded.
 *
 * Issue #174 is what that costs. `finding.schema.json` sets `evidence`
 * `minItems: 1` and an unevidenced finding is dropped, so a run that *fails*
 * must show its work. `dimension_result.schema.json` requires no evidence at
 * all, so a run that finds nothing needs none — and a run that finds nothing
 * is exactly the run that scores 100. The guard sat on the failure path only.
 * Production run `085edab` scored a product it never touched: `pipeline.ts`
 * mounts the repository into the same session as the target tools, so reading
 * the source and reporting five clean dimensions is both available and
 * cheaper than exercising anything. Zero artifacts, zero findings, grade A.
 *
 * # What this checks, and what it deliberately does not
 *
 * The check is run-wide, not per-capability, and that is a limitation stated
 * rather than papered over. Evidence is content-addressed by the recorder and
 * carries no capability attribution: `tools/http-capture.ts` and
 * `tools/browser.ts` record what they performed, not what the model believed
 * it was exercising at the time. Testing also dispatches in one batch in
 * production (`testingBatchSize` is unset, so `batchSize` is the whole scope),
 * so batch boundaries would not narrow it either. Asking the model to declare
 * a capability alongside each capture would put the attribution back in
 * model-authored text — the exact thing this module exists because we cannot
 * trust.
 *
 * So the rule enforced here is the one the evidence can actually support:
 *
 *   **A run that captured no artifact at all may not claim any dimension was
 *   directly observed.**
 *
 * Every non-blocked `tested`/`partial` result from such a run is admitted as
 * `inferred` instead. It still scores — at the 0.6 multiplier, with its
 * capability rolling up to Partial rather than Tested (`capabilityStatusFor`
 * already returns Partial the moment one dimension is not `tested`). A
 * source-only assessment is a real assessment; it is just not an observation,
 * and the report should not price it as one.
 *
 * A run that captured *one* artifact therefore keeps every other capability's
 * `tested` claim. That is over-credit, and it is the honest ceiling of what
 * run-wide attribution can assert. Narrowing it needs per-capability
 * attribution at the tool layer, which is a separate change.
 *
 * `blocked` results are never touched: they already contribute nothing, and
 * rewriting one would drop the `blocked_reason` a coverage gap is built from.
 */
import type { DimensionResult } from '../schemas/types.gen.js';

/**
 * Appended to the rationale of every downgraded result, so the reason travels
 * with the result into the report and the JSON export rather than living only
 * in a run-level note the reader may never scroll to.
 */
export const UNEVIDENCED_RATIONALE_SUFFIX =
  'Admitted as inferred: this run captured no artifact, so no part of this result was directly observed.';

/** Confidences that assert direct observation, and so require the run to have captured something. */
const OBSERVATIONAL = new Set(['tested', 'partial']);

export interface DowngradeOutcome {
  /** `results`, with unevidenced observational claims rewritten to `inferred`. Same order, same length. */
  readonly results: DimensionResult[];
  /** How many results were rewritten. Zero when the run captured anything, or claimed nothing. */
  readonly downgraded: number;
  /** Distinct capability keys affected, sorted — what the run-level note names. */
  readonly capabilityKeys: string[];
}

/**
 * Returns `results` with every observational claim admitted as `inferred`
 * when `capturedCount` is zero.
 *
 * Pure, and takes a count rather than the recorder itself: the only property
 * of the recorder that matters here is whether it holds anything, and passing
 * the count keeps this testable without constructing captures.
 *
 * Results are copied rather than mutated, matching `reconcileEvidenceRefs` —
 * `finish()` runs over arrays the testing phase still holds references to.
 */
export function downgradeUnevidencedResults(
  results: readonly DimensionResult[],
  capturedCount: number,
): DowngradeOutcome {
  if (capturedCount > 0) {
    return { results: [...results], downgraded: 0, capabilityKeys: [] };
  }

  const affected = new Set<string>();
  let downgraded = 0;
  const rewritten = results.map((result) => {
    if (!OBSERVATIONAL.has(result.confidence)) {
      return result;
    }
    affected.add(result.capability_key);
    downgraded += 1;
    return {
      ...result,
      confidence: 'inferred' as const,
      // Appended, not replaced: the model's account of what it concluded is
      // still the most useful sentence on the row, and deleting it to make
      // room for our disclaimer would trade information for tidiness.
      rationale: `${result.rationale} ${UNEVIDENCED_RATIONALE_SUFFIX}`,
    };
  });

  return { results: rewritten, downgraded, capabilityKeys: [...affected].sort() };
}

/**
 * The run-level note for a downgrade, phrased for someone reading the run's
 * activity log rather than the schema. Kept beside the rule it describes so
 * the two cannot drift.
 */
export function unevidencedNote(outcome: DowngradeOutcome): string {
  return (
    `${outcome.downgraded} dimension result(s) across ${outcome.capabilityKeys.length} capability/capabilities ` +
    'claimed direct observation, but this run captured no artifact of any kind. They are admitted as inferred ' +
    '(0.6 weight) and their capabilities report as Partial, not Tested.'
  );
}
