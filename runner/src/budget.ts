/**
 * `BudgetGovernor` — tracks cumulative SDK spend for one run against
 * `maxBudgetUsd` and answers one question: is it still safe to dispatch
 * another capability test? (PRD FR-8.2: "Runs that approach the ceiling
 * degrade gracefully — finish and report the capabilities completed, mark
 * the rest `blocked (budget)` — rather than dying mid-run.")
 *
 * The governor itself never calls the SDK, never inspects a message
 * stream, and never blocks a capability itself — it is a pure counter plus
 * a threshold check. `pipeline.ts` is the caller that (1) records each
 * phase/batch's `total_cost_usd` here after the call returns and (2)
 * checks `exhausted` *before* dispatching the next one, skipping the
 * dispatch entirely and building a `blocked_reason` from `blockedReason()`
 * when it's already past the line. This keeps "how much has this run
 * spent" and "should the pipeline stop dispatching" as one small,
 * independently testable unit, matching `env/blocked.ts`'s
 * `formatBlockedReason` pattern (a stable machine-readable prefix, then a
 * human-readable detail) for a `DimensionResult.blocked_reason` string.
 *
 * ## Why the threshold is 100% and not 80%
 *
 * This guard used to stop dispatching at 80% of `maxBudgetUsd`, which cost
 * a run coverage twice over. A run configured at $8.00 stopped dispatching
 * at $6.40 and reported the untested remainder as `blocked (budget)` — so
 * the customer paid for a ceiling, got a truncated report, and the last
 * 20% of the ceiling was never spendable on anything. The haircut bought
 * nothing either: the *hard* stop is the SDK's own `maxBudgetUsd`, passed
 * per dispatch by `phaseCeilings`, and that one is what actually prevents a
 * dispatch from running away. This guard's real job is narrower — stop the
 * run spending the whole ceiling once per phase — and it does that job at
 * 100% exactly as well as at 80%, without silently discarding a fifth of
 * the run.
 *
 * ## Why the ceiling can be advisory
 *
 * Reaching the ceiling is not, on its own, a reason to stop measuring. A
 * run that blocks its remaining capabilities produces a report whose
 * headline number is computed from a fraction of the product, which reads
 * as an assessment rather than the partial sample it is. Under
 * `enforcement: 'continue'` the governor keeps counting and never reports
 * `exhausted`, so the run finishes the capabilities it set out to test and
 * the overrun is reported as a number instead of as missing coverage.
 *
 * That is a real cost decision, not a free one, and it is bounded only by
 * the SDK's per-dispatch ceiling: one testing batch cannot exceed
 * `maxBudgetUsd`, so total spend scales with how many dispatches the run
 * makes (`testingBatchSize`). `overrunUsd` exists so the caller can put
 * that number in the hand-off rather than discovering it on an invoice.
 */

/** What the governor does once cumulative spend reaches the ceiling. */
export type BudgetEnforcement =
  /** Stop dispatching; the pipeline blocks the remaining capabilities with `blockedReason()`. */
  | 'stop'
  /** Keep dispatching and keep counting; the ceiling is reported, not enforced. */
  | 'continue';

export interface BudgetGovernorConfig {
  /** The SDK's own per-run cost ceiling (PRD FR-8.2, `maxBudgetUsd`). Must be > 0. */
  readonly maxBudgetUsd: number;
  /**
   * Fraction of `maxBudgetUsd` at which the governor reports `exhausted`
   * and the pipeline stops dispatching new capability tests. Default 1.0 —
   * a run may spend the whole budget it was configured with. See the
   * module comment for why this is not 0.8.
   */
  readonly thresholdRatio?: number;
  /**
   * Whether reaching the threshold stops the run. Default `'continue'`:
   * finishing the assessment is worth more than the ceiling, and the
   * overrun is reported. Set `'stop'` to hold the ceiling as a hard limit
   * and block the untested remainder.
   */
  readonly enforcement?: BudgetEnforcement;
}

const DEFAULT_THRESHOLD_RATIO = 1;
const DEFAULT_ENFORCEMENT: BudgetEnforcement = 'continue';

export class BudgetGovernor {
  readonly maxBudgetUsd: number;
  readonly thresholdRatio: number;
  readonly enforcement: BudgetEnforcement;
  private spent = 0;
  /** Set once spend first reaches the threshold — `pipeline.ts` reads this to decide the run's overall `termination_reason`. */
  private _trippedAt: number | null = null;

  constructor(config: BudgetGovernorConfig) {
    if (!Number.isFinite(config.maxBudgetUsd) || config.maxBudgetUsd <= 0) {
      throw new RangeError(`BudgetGovernor: maxBudgetUsd must be a positive number; got ${String(config.maxBudgetUsd)}.`);
    }
    this.maxBudgetUsd = config.maxBudgetUsd;
    this.thresholdRatio = config.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO;
    this.enforcement = config.enforcement ?? DEFAULT_ENFORCEMENT;
  }

  /** Cumulative USD spent so far, as recorded by every `recordSpend` call. */
  get spentUsd(): number {
    return this.spent;
  }

  /** The USD line `spentUsd` must reach for the ceiling to be considered reached. */
  get thresholdUsd(): number {
    return this.maxBudgetUsd * this.thresholdRatio;
  }

  /**
   * True once cumulative spend has reached the threshold, regardless of
   * `enforcement`. This is the honest "did this run reach its ceiling"
   * signal — reporting reads it; only dispatch decisions consult
   * `exhausted`.
   */
  get thresholdReached(): boolean {
    return this.spent >= this.thresholdUsd;
  }

  /** True once the pipeline must stop dispatching new capability tests. Always false under `enforcement: 'continue'`. */
  get exhausted(): boolean {
    return this.enforcement === 'stop' && this.thresholdReached;
  }

  /** USD spent beyond the threshold; 0 while still inside it. Meaningful under `'continue'`, where nothing stops the overrun. */
  get overrunUsd(): number {
    return Math.max(0, this.spent - this.thresholdUsd);
  }

  /** True iff spend has reached the threshold at some point in this run. */
  get justTripped(): boolean {
    return this._trippedAt !== null;
  }

  /** Adds `usd` (one dispatch's `total_cost_usd`, never a negative delta) to cumulative spend. Never throws — a malformed value (NaN, negative) is treated as 0 spend so a bad SDK message can never corrupt the counter into a stuck or negative state. */
  recordSpend(usd: number): void {
    const amount = Number.isFinite(usd) && usd > 0 ? usd : 0;
    this.spent += amount;
    if (this._trippedAt === null && this.thresholdReached) {
      this._trippedAt = this.spent;
    }
  }

  /**
   * The `blocked_reason` string for a capability the pipeline never
   * dispatched because the budget was already exhausted —
   * `"budget: ..."`, mirroring `env/blocked.ts`'s `formatBlockedReason`
   * (`"<reason code>: <message>"`), so a caller can `.split(':')[0]` and
   * `switch` on it the same way.
   */
  blockedReason(): string {
    return `budget: cumulative SDK spend $${this.spent.toFixed(4)} has reached ${(this.thresholdRatio * 100).toFixed(0)}% of the $${this.maxBudgetUsd.toFixed(2)} run budget ($${this.thresholdUsd.toFixed(4)}); remaining capability tests are not dispatched.`;
  }

  /**
   * The counterpart notice for `enforcement: 'continue'` — the run passed
   * its ceiling and kept testing. Says what it cost, so the overrun lands
   * in the timeline and the hand-off rather than only on an invoice.
   */
  overrunNotice(): string {
    return `budget: cumulative SDK spend $${this.spent.toFixed(4)} has passed the $${this.thresholdUsd.toFixed(2)} run budget by $${this.overrunUsd.toFixed(4)}; testing continued so the remaining capabilities are measured rather than reported as blocked.`;
  }
}
