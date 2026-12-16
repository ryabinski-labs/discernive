/**
 * The `Transport` registry: the single place that maps a `kind` to an
 * implementation, mirroring `runner/src/repo/registry.ts` and
 * `runner/src/env/registry.ts`'s pattern. Exactly two entries exist —
 * `hmac-http`, `mtls` — matching `TRANSPORT_IMPLEMENTATIONS` /
 * `transport.Implementations` in transport.go. `mtls` is registered but
 * every call rejects with `TransportNotImplementedError` (see `mtls.ts`); it
 * is listed so config validation can recognize the kind name as a valid
 * *future* choice without the registry pretending it works today.
 */
import { HMACHTTP } from './hmac-http.js';
import type { HMACHTTPOptions } from './hmac-http.js';
import { MTLS } from './mtls.js';
import type { Transport, TransportKind } from './types.js';

export type TransportConfig = ({ readonly kind: 'hmac-http'; readonly secret: Uint8Array } & HMACHTTPOptions) | { readonly kind: 'mtls' };

/** Constructs the `Transport` for `config.kind`. */
export function createTransport(config: TransportConfig): Transport {
  switch (config.kind) {
    case 'hmac-http': {
      const options: HMACHTTPOptions = config;
      return new HMACHTTP(config.secret, options);
    }
    case 'mtls':
      return new MTLS();
  }
}

export type { TransportKind };
