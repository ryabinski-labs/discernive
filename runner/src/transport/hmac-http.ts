/**
 * The "hmac-http" `Transport`: signs an envelope's canonical bytes with
 * HMAC-SHA256 under a shared secret, carrying the hex-encoded signature and
 * the envelope's `issuedAt` in the X-Tp-Signature / X-Tp-Timestamp headers.
 * TypeScript mirror of `HMACHTTP` in `backend/internal/transport/hmac_http.go`
 * — used wherever an mTLS terminator isn't available: local dev, CI, and
 * (per `testdata/`) the golden-vector conformance tests both languages share.
 */
import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';

import { canonicalSigningBytes, formatTimestamp, nonceKey } from './envelope.js';
import type { Envelope } from './envelope.js';
import { InvalidSignatureError, NonceReplayedError, TimestampOutOfWindowError } from './errors.js';
import { MemoryNonceStore } from './nonce.js';
import type { NonceStore } from './nonce.js';
import type { Transport } from './types.js';

/** The ± window an envelope's `issuedAt` must fall within, relative to the verifier's clock, for `verify()` to accept it. Matches `DefaultClockSkew` in hmac_http.go. */
export const DEFAULT_CLOCK_SKEW_SECONDS = 300;

export interface HMACHTTPOptions {
  /** Overrides the default in-memory `NonceStore`. */
  readonly nonceStore?: NonceStore;
  /** Overrides the default ±300s timestamp window (seconds). */
  readonly clockSkewSeconds?: number;
  /** Overrides how long a nonce is remembered for replay detection (seconds). Defaults to `clockSkewSeconds`. */
  readonly nonceWindowSeconds?: number;
  /** Overrides the notion of "now" used for the timestamp check. Tests use this to exercise the boundary deterministically instead of racing the real clock. */
  readonly now?: () => Date;
}

function timingSafeEqualHex(expectedHex: string, actualHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'utf8');
  const actual = Buffer.from(actualHex, 'utf8');
  if (expected.length !== actual.length) {
    return false;
  }
  return timingSafeEqual(expected, actual);
}

export class HMACHTTP implements Transport {
  readonly kind = 'hmac-http' as const;

  private readonly secret: Buffer;
  private readonly nonces: NonceStore;
  private readonly clockSkewSeconds: number;
  private readonly nonceWindowSeconds: number;
  private readonly now: () => Date;

  constructor(secret: Uint8Array, options: HMACHTTPOptions = {}) {
    this.secret = Buffer.from(secret);
    this.nonces = options.nonceStore ?? new MemoryNonceStore();
    this.clockSkewSeconds = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    this.nonceWindowSeconds = options.nonceWindowSeconds ?? this.clockSkewSeconds;
    this.now = options.now ?? ((): Date => new Date());
  }

  private computeSignature(env: Envelope): string {
    return createHmac('sha256', this.secret).update(canonicalSigningBytes(env)).digest('hex');
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- Transport.sign is async for interface parity with `mtls` (a real network/PKI call); hmac-http computes the signature synchronously.
  async sign(env: Envelope): Promise<{ signature: string; timestamp: string }> {
    return { signature: this.computeSignature(env), timestamp: formatTimestamp(env.issuedAt) };
  }

  /**
   * Checks, in order: that the X-Tp-Timestamp header agrees with the
   * envelope's own `issuedAt`, that `issuedAt` is within the clock-skew
   * window of now, that the signature matches the envelope's canonical
   * bytes, and finally that the envelope's nonce has not been seen before
   * within the replay window. Mirrors `HMACHTTP.Verify` in hmac_http.go,
   * including reusing `InvalidSignatureError` for a timestamp-header/
   * envelope mismatch (see that method's doc comment for why).
   */
  async verify(env: Envelope, signature: string, timestamp: string): Promise<void> {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || !Number.isInteger(ts) || ts !== env.issuedAt) {
      throw new InvalidSignatureError();
    }

    const nowSeconds = Math.floor(this.now().getTime() / 1000);
    const delta = nowSeconds - ts;
    if (delta > this.clockSkewSeconds || delta < -this.clockSkewSeconds) {
      throw new TimestampOutOfWindowError();
    }

    const expected = this.computeSignature(env);
    if (!timingSafeEqualHex(expected, signature)) {
      throw new InvalidSignatureError();
    }

    const seen = await this.nonces.checkAndRemember(nonceKey(env), this.nonceWindowSeconds * 1000);
    if (seen) {
      throw new NonceReplayedError();
    }
  }
}
