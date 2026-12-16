/**
 * Error types for `runner/src/transport/` — the `Transport` seam. Distinct
 * classes (rather than one generic `TransportError` with a string reason) so
 * a caller can `instanceof`-branch "this was forged" apart from "this was
 * late" apart from "this was replayed", mirroring the distinct sentinel
 * errors `backend/internal/transport/envelope.go` defines
 * (`ErrInvalidSignature`, `ErrTimestampOutOfWindow`, `ErrNonceReplayed`,
 * `ErrNotImplemented`).
 */

/** The signature does not match the envelope's canonical bytes under the shared secret — the envelope (or the signature itself) was altered, or the secret is wrong. */
export class InvalidSignatureError extends Error {
  constructor(message = 'transport: invalid signature') {
    super(message);
    this.name = 'InvalidSignatureError';
  }
}

/** The envelope's `issuedAt` (or the X-Tp-Timestamp header) falls outside the allowed clock-skew window around the verifier's clock, in either direction. */
export class TimestampOutOfWindowError extends Error {
  constructor(message = 'transport: timestamp outside allowed window') {
    super(message);
    this.name = 'TimestampOutOfWindowError';
  }
}

/** An envelope with this nonce has already been verified within the replay window. */
export class NonceReplayedError extends Error {
  constructor(message = 'transport: nonce replayed') {
    super(message);
    this.name = 'NonceReplayedError';
  }
}

/**
 * Thrown by the `mtls` `Transport` seam. PRD §8.2 names mTLS as the
 * production job/event ingest channel; this type fixes that shape in the
 * `Transport` interface today without pretending a certificate-backed
 * client/server pair exists yet — every method names "mtls" explicitly so a
 * caller that reaches for this before it's built fails loudly at the call
 * site instead of silently no-op'ing or falling back to an insecure path.
 * Mirrors `ErrNotImplemented` in envelope.go and `NotImplementedInThisMilestone`
 * in `runner/src/repo/errors.ts` / `runner/src/env/errors.ts`.
 */
export class TransportNotImplementedError extends Error {
  constructor(
    public readonly transportName: string,
    message?: string,
  ) {
    super(
      message ??
        `${transportName} transport: not implemented — PRD §8.2 ("signed job / event ingest (mTLS)") names mtls as the production channel; certificate provisioning, rotation, and the client/server TLS config are a later task. Use "hmac-http" locally, in CI, and in tests instead.`,
    );
    this.name = 'TransportNotImplementedError';
  }
}
