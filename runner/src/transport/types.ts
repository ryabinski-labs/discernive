/**
 * `Transport` — the seam docs/CONVENTIONS.md names alongside
 * `EnvironmentProvider`/`RepoSource`: one interface, exactly two named
 * implementations ("hmac-http", "mtls"), matching
 * `backend/internal/transport.Transport` field-for-field so both sides of
 * the wire agree on the contract without either depending on the other's
 * code. `Envelope` lives in `envelope.ts`; this file is the interface only.
 */
import type { Envelope } from './envelope.js';

export type TransportKind = 'hmac-http' | 'mtls';

/**
 * Every named `Transport` implementation that exists today — mirrors
 * `transport.Implementations` in transport.go. Enforced by a test
 * (`registry.test.ts`) rather than convention alone, so adding a third
 * implementation or renaming one of these is a deliberate edit here.
 */
export const TRANSPORT_IMPLEMENTATIONS: readonly TransportKind[] = ['hmac-http', 'mtls'];

export interface Transport {
  /** Identifies the implementation, e.g. for logging or metrics labels: "hmac-http" or "mtls". */
  readonly kind: TransportKind;

  /** Produces the X-Tp-Signature / X-Tp-Timestamp header values for an outgoing envelope. Does not mutate `env`. */
  sign(env: Envelope): Promise<{ signature: string; timestamp: string }>;

  /**
   * Verifies an inbound envelope against its X-Tp-Signature / X-Tp-Timestamp
   * headers. Resolves if the signature matches, the timestamp is within the
   * allowed clock-skew window, and (for implementations with replay
   * detection) the nonce has not been seen before. Rejects with
   * `InvalidSignatureError`, `TimestampOutOfWindowError`, or
   * `NonceReplayedError` otherwise — see `errors.ts`.
   */
  verify(env: Envelope, signature: string, timestamp: string): Promise<void>;
}
