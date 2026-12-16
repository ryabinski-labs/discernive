/**
 * `NonceStore` — records nonces that have already been verified, so a
 * replayed envelope (same run, same nonce, resubmitted before it would
 * otherwise expire) is rejected even though its signature and timestamp are
 * both still individually valid. Mirrors `NonceStore`/`MemoryNonceStore` in
 * `backend/internal/transport/nonce.go`.
 *
 * The runner is primarily a `Transport.sign` caller (it posts events, it
 * doesn't receive them) — but `verify()` exists on the interface for the
 * control-plane -> runner direction (`job.dispatch`, per
 * `testdata/vector-003-job-dispatch.json`) and needs a real `NonceStore` to
 * be meaningful, so this is production code, not test scaffolding.
 */

export interface NonceStore {
  /**
   * Reports whether `key` has already been recorded within the last
   * `windowMs`, and records it (refreshing its expiry to `windowMs` from
   * now) regardless of the result. Folding "check" and "record" into one
   * operation is what makes replay detection race-free under concurrent
   * verification of the same nonce.
   */
  checkAndRemember(key: string, windowMs: number): Promise<boolean>;
}

/** An in-process `NonceStore` backed by a `Map`. Correct for a single process (tests, local dev, one runner instance) — not shared across instances. */
export class MemoryNonceStore implements NonceStore {
  private readonly seenAt = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  // eslint-disable-next-line @typescript-eslint/require-await -- interface is async so a future shared (Redis/Steada-backed) store can await a real round trip; this in-memory implementation has nothing to await.
  async checkAndRemember(key: string, windowMs: number): Promise<boolean> {
    const now = this.now();

    // Opportunistic GC: drop anything past its window so a long-running
    // process's map doesn't grow without bound. Correctness doesn't depend
    // on this running every call.
    for (const [k, seenAt] of this.seenAt) {
      if (now - seenAt > windowMs) {
        this.seenAt.delete(k);
      }
    }

    const seenAt = this.seenAt.get(key);
    const seen = seenAt !== undefined && now - seenAt <= windowMs;
    this.seenAt.set(key, now);
    return seen;
  }
}
