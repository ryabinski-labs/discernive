/**
 * Token → USD conversion for the Gemini agent runtime.
 *
 * The Claude Agent SDK reported spend directly: every `result` message
 * carried a `total_cost_usd` the SDK had already computed, and
 * `maxBudgetUsd` was enforced inside the SDK before a turn was dispatched.
 * `@google/genai` reports neither — it returns `usageMetadata` token counts
 * and nothing else — so the runner has to price its own tokens, and the
 * budget guard (`pipeline.ts`'s `DispatchDiagnostic.totalCostUsd`, PRD
 * FR-8.2) is only as honest as this table.
 *
 * Prices are per **million** tokens, USD, for the paid tier of the Gemini
 * API. They are a committed constant rather than a runtime lookup because a
 * run's cost must be reproducible from its fixture: pricing that drifted
 * under a replay would make the golden-cost assertion fail for a reason
 * unrelated to the run. When Google changes a price, that is a deliberate
 * commit here with the effective date recorded, not a silent refetch.
 *
 * Source: https://ai.google.dev/gemini-api/docs/pricing (verify before
 * changing; the rates below were entered from that page and are the one
 * thing in this module that can go stale without any test failing).
 */

/** Per-million-token rates for one model, split by direction. */
export interface ModelRate {
  /** USD per 1M input (prompt) tokens. */
  readonly inputPerMillion: number;
  /** USD per 1M output (candidate) tokens. */
  readonly outputPerMillion: number;
  /**
   * USD per 1M cached input tokens, when the model supports context caching
   * and `usageMetadata.cachedContentTokenCount` is populated. Cached input
   * is billed at a discount, so pricing it at the full `inputPerMillion`
   * would over-report spend and trip the budget guard early.
   */
  readonly cachedInputPerMillion: number;
  /**
   * The long-context tier, for models Google prices in two bands by prompt
   * size (Gemini 3.x Pro doubles above 200k prompt tokens).
   *
   * Modelled rather than flattened to the cheap band because the error is
   * one-directional and lands on the dangerous side: a comprehension pass
   * over a large repository is exactly the call that crosses the threshold,
   * and pricing it at the short-context rate under-reports spend. The budget
   * guard would then let a run keep going while believing it had headroom it
   * did not have — the run costs double what its own report claims.
   */
  readonly longContext?: {
    /** Prompt-token count at which the higher band starts applying. */
    readonly aboveInputTokens: number;
    readonly inputPerMillion: number;
    readonly outputPerMillion: number;
    readonly cachedInputPerMillion: number;
  };
}

/**
 * Known Gemini model rates. Keyed by the exact model id passed to
 * `generateContent`, because a suffixed id (`-002`, a dated preview) can
 * price differently from its base and silently falling back to the base
 * rate would misreport spend.
 *
 * Verified against https://ai.google.dev/gemini-api/docs/pricing on
 * 2026-08-15. Two entries corrected on that date: `gemini-2.5-flash`'s
 * cached-input rate was 0.075 (actual 0.03) and `gemini-2.5-flash-lite`'s
 * was 0.025 (actual 0.01) — both over-reported cached spend, which trips the
 * budget guard early and can cut a run short of full coverage.
 *
 * `gemini-2.5-pro` is retained but unreachable: `generateContent` returns
 * 404 "no longer available to new users" for keys created after its
 * retirement, which is why the `deep` tier no longer points at it. Kept so a
 * fixture recorded against it still replays and reprices.
 *
 * The Gemini 3.8/3.7/3.6 Flash input, output and cached rates below are the
 * promotional prices in effect through 2026-12-31. They double on
 * 2027-01-01, and nothing here will notice — this table is a committed
 * constant on purpose (a run's cost must be reproducible from its fixture),
 * so that date is a diary entry, not a code path.
 */
import { GEMINI_MODEL_RATES } from '../../config/models.js';
export { GEMINI_MODEL_RATES };

/** Token counts for one `generateContent` call, as reported by `usageMetadata`. */
export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
}

/**
 * Thrown when a run is dispatched against a model this table has no rate
 * for. Deliberately fatal rather than defaulting to zero or to the most
 * expensive known rate: a run whose cost cannot be computed cannot be
 * budget-guarded, and a silent $0 would let it spend without limit while
 * reporting that it spent nothing (memory: a report must not render
 * absence as completeness).
 */
export class UnknownModelRateError extends Error {
  constructor(readonly model: string) {
    super(
      `No pricing entry for Gemini model "${model}". Add it to GEMINI_MODEL_RATES in ` +
        'runner/src/sdk/gemini/pricing.ts with the rate from ' +
        'https://ai.google.dev/gemini-api/docs/pricing — the budget guard cannot run without one.',
    );
    this.name = 'UnknownModelRateError';
  }
}

/**
 * Prices one call's token usage. Pure function of (model, usage), so a
 * replayed fixture recomputes the identical figure from the identical
 * recorded token counts.
 */
export function priceUsage(model: string, usage: TokenUsage): number {
  const entry = GEMINI_MODEL_RATES[model];
  if (entry === undefined) {
    throw new UnknownModelRateError(model);
  }
  // The whole call is billed at the long-context band once the prompt crosses
  // the threshold — the bands are not applied to the tokens above it only.
  const long = entry.longContext;
  const rate = long !== undefined && usage.inputTokens > long.aboveInputTokens ? long : entry;
  // Cached input tokens are reported *inside* `promptTokenCount`, not
  // alongside it, so billing both at the full input rate would double-charge
  // the cached portion. Subtract before pricing.
  const uncachedInput = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  return (
    (uncachedInput / 1_000_000) * rate.inputPerMillion +
    (usage.cachedInputTokens / 1_000_000) * rate.cachedInputPerMillion +
    (usage.outputTokens / 1_000_000) * rate.outputPerMillion
  );
}
