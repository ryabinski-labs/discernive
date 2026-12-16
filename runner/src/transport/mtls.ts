/**
 * `MTLS` — the seam for PRD §8.2's production transport ("signed job / event
 * ingest (mTLS)"). TypeScript mirror of `MTLS` in
 * `backend/internal/transport/mtls.go`. In production the control plane and
 * the runner sidecar authenticate each other with mutual TLS client
 * certificates; envelope signing there is defense in depth, not the sole
 * guarantee "hmac-http" relies on.
 *
 * This type fixes the `Transport` interface's production shape today —
 * callers build against `Transport`, not `HMACHTTP` directly — without
 * pretending a certificate-backed client/server pair exists yet. Every
 * method rejects with `TransportNotImplementedError`, naming "mtls" as the
 * production channel, so a caller that reaches for this before it's built
 * fails loudly at the call site instead of silently no-op'ing or falling
 * back to an insecure path.
 *
 * Wiring the real implementation (certificate provisioning, rotation, and
 * the client/server TLS config) is a later task; record its shape as an ADR
 * when it lands.
 */
import { TransportNotImplementedError } from './errors.js';
import type { Envelope } from './envelope.js';
import type { Transport } from './types.js';

export class MTLS implements Transport {
  readonly kind = 'mtls' as const;

  sign(_env: Envelope): Promise<{ signature: string; timestamp: string }> {
    return Promise.reject(new TransportNotImplementedError('mtls'));
  }

  verify(_env: Envelope, _signature: string, _timestamp: string): Promise<void> {
    return Promise.reject(new TransportNotImplementedError('mtls'));
  }
}
