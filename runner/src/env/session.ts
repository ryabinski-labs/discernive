/**
 * The live session a credentialed run carries, and the single place that
 * decides when it needs renewing.
 *
 * This exists because a session is not a static credential. Access tokens are
 * deliberately short-lived — example-math's are 15 minutes, against runs that
 * routinely last longer — so a run that acquires one at provisioning and holds
 * it unchanged will start the testing phase authenticated and finish it
 * anonymous. That failure is worse than never authenticating at all: the
 * capabilities tested after expiry come back 401 and are indistinguishable, in
 * the report, from a product that genuinely rejects a valid session. The run
 * would file authentication defects against a working product.
 *
 * Renewal is therefore not an optimization here, it is what keeps the run's
 * observations attributable.
 *
 * ## Secrets
 *
 * Every token this holds is a live credential for the product under test. The
 * class keeps *every* token it has ever held in `secrets()`, not just the
 * current one, because evidence captured earlier in the run was captured under
 * an earlier token — dropping a rotated token from the redaction set would
 * leave it readable in an artifact that was already written.
 */

/** Renews the session, returning the replacement. Throws to signal the session is gone for good. */
export type SessionRefresh = (signal: AbortSignal) => Promise<{ readonly token: string; readonly expiresAt?: Date }>;

/**
 * Renew this long before the stated expiry.
 *
 * A request that leaves with a token valid for another second arrives with one
 * that has expired, so the margin has to cover the request's own flight time
 * plus any clock disagreement between the runner and the product. Sixty
 * seconds is comfortably more than both and still small against the shortest
 * lifetime worth refreshing.
 */
export const REFRESH_SKEW_MS = 60_000;

export interface AuthSessionOptions {
  readonly token: string;
  readonly expiresAt?: Date;
  readonly refresh?: SessionRefresh;
  readonly now?: () => number;
}

export class AuthSession {
  private token: string;
  private expiresAt: Date | undefined;
  private readonly refreshFn: SessionRefresh | undefined;
  private readonly now: () => number;
  private readonly seen: string[];
  /** In-flight renewal, shared so concurrent callers renew once rather than racing. */
  private renewing: Promise<void> | undefined;

  constructor(options: AuthSessionOptions) {
    this.token = options.token;
    this.expiresAt = options.expiresAt;
    this.refreshFn = options.refresh;
    this.now = options.now ?? Date.now;
    this.seen = [options.token];
  }

  /** Every token this session has held, for the run's redaction set. */
  secrets(): readonly string[] {
    return [...this.seen];
  }

  /** True when the token is expired or close enough to expiry to be unsafe to send. */
  private needsRenewal(): boolean {
    if (this.expiresAt === undefined) {
      // An unknown lifetime is not treated as expiring. Renewing on a guess
      // would spend the product's rate limit on a token that may be fine, and
      // an unstated lifetime is far more often long than short.
      return false;
    }
    return this.expiresAt.getTime() - this.now() <= REFRESH_SKEW_MS;
  }

  /**
   * The `Authorization` value to send, renewing first if the current token is
   * at or near expiry.
   *
   * A failed renewal is deliberately not fatal: the existing token is returned
   * and the request is allowed to proceed. If the token really has expired the
   * product answers 401, which is a true observation the run can report —
   * whereas throwing here would abort testing over a transient refresh
   * failure and lose every capability still queued behind it.
   */
  async authorization(signal: AbortSignal): Promise<string> {
    if (this.needsRenewal() && this.refreshFn !== undefined) {
      this.renewing ??= this.renew(signal).finally(() => {
        this.renewing = undefined;
      });
      try {
        await this.renewing;
      } catch {
        // Intentionally swallowed — see the doc comment above.
      }
    }
    return `Bearer ${this.token}`;
  }

  private async renew(signal: AbortSignal): Promise<void> {
    if (this.refreshFn === undefined) {
      return;
    }
    const next = await this.refreshFn(signal);
    if (next.token.length === 0) {
      throw new Error('session refresh returned an empty token');
    }
    this.token = next.token;
    this.expiresAt = next.expiresAt;
    if (!this.seen.includes(next.token)) {
      this.seen.push(next.token);
    }
  }
}
