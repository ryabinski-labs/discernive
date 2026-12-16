/**
 * A bounded retry around one whole model session.
 *
 * Production run `07acafa5ae541a78205d93145d20f2ef` spent five minutes and
 * real money reading a repository, then lost all of it to a single
 * `API Error: Server error mid-response` — the upstream broke the stream, the
 * comprehension phase threw, and `pipeline.ts` turned an empty capability map
 * into a failed run. Nothing about that error was a statement about the
 * customer's product, and retrying it costs one more session against a budget
 * the run already has.
 *
 * Two rules shape everything here:
 *
 * 1. **The unit of retry is the whole session, not the request.** A stream
 *    that breaks mid-response cannot be resumed — the messages already drained
 *    are an incomplete transcript, and the SDK has no cursor to continue from.
 *    So a retry re-dispatches from the prompt, and the caller must be able to
 *    discard whatever the failed attempt produced.
 *
 * 2. **Retry only what the upstream reports as its own transient condition.**
 *    Anything unrecognised is not retried. A wrong API key, a malformed
 *    request, or an exhausted credit balance fails identically every time, and
 *    retrying it burns budget to reach the same answer more slowly. Schema
 *    failures, timeboxes and budget stops never reach this code at all —
 *    the phases return those as `degraded` results rather than throwing.
 */

/**
 * Conditions the upstream describes as its own, and transport breaks in the
 * middle of a response. Matched case-insensitively against the error message.
 */
const TRANSIENT_PATTERNS: readonly RegExp[] = [
  // "API Error: Server error mid-response" — the observed production failure.
  /server error/,
  /internal server error/,
  // Anthropic returns 529 for a genuinely overloaded API; 502/503/504 come
  // from the edge in front of it. All four clear on their own.
  /\boverloaded\b/,
  /\b(502|503|504|529)\b/,
  /rate limit/,
  /\b429\b/,
  // The socket died mid-stream. Distinct from a connection that was never
  // established — see NON_TRANSIENT_PATTERNS.
  /econnreset/,
  /etimedout/,
  /epipe/,
  /socket hang up/,
  /fetch failed/,
  /\bterminated\b/,
];

/**
 * Checked before the transient list, so an error that mentions both loses.
 * Every one of these fails the same way on the second attempt: the request was
 * wrong, the credential was wrong, or the account cannot pay for it. Retrying
 * spends the run's budget to arrive at the identical answer.
 *
 * A refused or unresolved connection is deliberately here rather than above.
 * To a working upstream those are transient, but the far more common cause is
 * a wrong host, a wrong port, or a proxy that is not running — configuration,
 * which the register requires we never retry.
 */
const NON_TRANSIENT_PATTERNS: readonly RegExp[] = [
  /invalid[_ ]request/,
  /authentication/,
  /invalid api key/,
  /permission/,
  /not[_ ]found/,
  /\b(400|401|403|404)\b/,
  /credit balance/,
  /\bquota\b/,
  /econnrefused/,
  /enotfound/,
];

/**
 * Reports whether `error` is an upstream condition that may clear on its own.
 * Unrecognised errors are not transient: this is an allowlist on purpose, so a
 * new failure mode costs one lost run rather than three.
 */
export function isTransientUpstreamError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (NON_TRANSIENT_PATTERNS.some((pattern) => pattern.test(message))) {
    return false;
  }
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(message));
}

/** What `onRetry` is told about an attempt that failed and is about to be repeated. */
export interface RetryNotice {
  /** 1-based number of the attempt that just failed. */
  readonly attempt: number;
  /** Total attempts this session is allowed, including the first. */
  readonly maxAttempts: number;
  /** The upstream error, already confirmed transient. */
  readonly reason: string;
  /** How long the caller will wait before re-dispatching. */
  readonly delayMs: number;
}

export interface TransientRetryConfig {
  /** Total attempts including the first. Default 3; 1 disables retrying. */
  readonly maxAttempts?: number;
  /** Delay before the first retry; each subsequent retry doubles it. Default 2000ms. */
  readonly baseDelayMs?: number;
  /**
   * Called just before each retry, so the run's timeline records that a paid
   * session was thrown away and why. A retry that happens silently looks
   * exactly like a slow run.
   */
  readonly onRetry?: (notice: RetryNotice) => void;
  /**
   * USD still available to this run. Consulted before each retry: a retry is a
   * whole extra session, and the register requires it be charged against the
   * run budget rather than granted on top of it. Omitted means unbudgeted,
   * which is only correct in tests.
   */
  readonly budgetRemainingUsd?: () => number;
  /** Injected so tests never wait. Default is a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 2_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs `session` and repeats it, up to `maxAttempts`, while it fails with a
 * transient upstream error and the run can still pay for another attempt.
 *
 * `session` must be self-contained: it is called again from scratch, so it has
 * to re-dispatch its own query rather than close over one already-consumed
 * stream. The last error is rethrown unchanged once the attempts, the budget,
 * or the classifier run out — the caller's existing degrade path is unaffected
 * by this wrapper, it just gets fewer chances to fire.
 */
export async function withTransientRetry<T>(session: () => Promise<T>, config: TransientRetryConfig = {}): Promise<T> {
  const maxAttempts = Math.max(1, config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const baseDelayMs = config.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const sleep = config.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await session();
    } catch (error) {
      if (attempt >= maxAttempts || !isTransientUpstreamError(error)) {
        throw error;
      }
      // Checked after the classifier so a run with no budget left still fails
      // with the upstream's own error rather than a budget message that would
      // misattribute the cause.
      if (config.budgetRemainingUsd !== undefined && config.budgetRemainingUsd() <= 0) {
        throw error;
      }
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      config.onRetry?.({
        attempt,
        maxAttempts,
        reason: error instanceof Error ? error.message : String(error),
        delayMs,
      });
      await sleep(delayMs);
    }
  }
}
