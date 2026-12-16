/**
 * `ResultsTransportClient` — posts the single, final `HandoffPayload` to
 * `POST /internal/runs/{id}/results` (`backend/internal/routes/runs.go`
 * `handleIngestResults`), signed with the exact same envelope shape, headers
 * and `Transport` seam as `transport/client.ts`'s `EventTransportClient`
 * uses for `POST /internal/runs/{id}/events`. This remains a one-shot call
 * until result ingestion has an idempotency digest. A failed post is fatal to
 * the runner process, allowing the dispatcher to fail the run rather than
 * claiming completion without durable results.
 */
import { randomBytes } from 'node:crypto';

import { encodeEnvelope, encodePayload, HEADER_SIGNATURE, HEADER_TIMESTAMP, TRANSPORT_VERSION } from './envelope.js';
import type { Envelope } from './envelope.js';
import type { Transport } from './types.js';

export type ResultsFetchFn = typeof fetch;

export interface ResultsTransportClientOptions {
  /** Origin the control plane listens on, e.g. `http://backend:8080` — no trailing slash. */
  readonly baseUrl: string;
  /** Raw run id, as it appears in the URL path — not prefixed with `RUN#` (this client prefixes it for `envelope.run_id` itself). */
  readonly runId: string;
  readonly transport: Transport;
  /** Run attempt from the control plane (`--attempt`). Carried in the envelope so a superseded attempt's hand-off is rejected rather than applied (issue #191). */
  readonly attempt?: number;
  readonly fetchFn?: ResultsFetchFn;
  /** Injectable clock, ms epoch. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Injectable nonce generator. Defaults to a random hex string. */
  readonly nonce?: () => string;
}

function defaultNonce(): string {
  return randomBytes(16).toString('hex');
}

export class ResultsTransportClient {
  private readonly baseUrl: string;
  private readonly runId: string;
  private readonly transport: Transport;
  private readonly fetchFn: ResultsFetchFn;
  private readonly now: () => number;
  private readonly nonceFn: () => string;
  /** The run attempt this client writes as (issue #191). Undefined posts unfenced. */
  private readonly attempt: number | undefined;

  constructor(options: ResultsTransportClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.runId = options.runId;
    this.transport = options.transport;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
    this.nonceFn = options.nonce ?? defaultNonce;
    this.attempt = options.attempt;
  }

  /**
   * Signs and posts `payload` once. Throws on any non-2xx response or
   * network failure. The caller must not report completion unless this call
   * succeeds.
   */
  async post(payload: unknown): Promise<void> {
    const env: Envelope = {
      version: TRANSPORT_VERSION,
      runId: `RUN#${this.runId}`,
      issuedAt: Math.floor(this.now() / 1000),
      nonce: this.nonceFn(),
      payload: encodePayload(payload),
      ...(this.attempt === undefined ? {} : { attempt: this.attempt }),
    };

    const { signature, timestamp } = await this.transport.sign(env);
    const body = encodeEnvelope(env);
    const url = `${this.baseUrl}/internal/runs/${this.runId}/results`;

    const response = await this.fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [HEADER_SIGNATURE]: signature,
        [HEADER_TIMESTAMP]: timestamp,
      },
      body,
    });

    if (response.status < 200 || response.status >= 300) {
      // The body is the whole diagnosis and was thrown away until now. A run
      // that spent 90 minutes and $7.35 against a production target died on a
      // 400 whose only record anywhere — runner stdout, dispatcher log,
      // control-plane access log, the run's own event stream — was the number
      // `400`. Which of `handleIngestResults`'s validation rules fired was
      // unrecoverable after the fact.
      //
      // Bounded because this string reaches a run event a customer can read,
      // and best-effort because a body that cannot be read must not replace
      // the status code with a error about reading it.
      let detail = '';
      try {
        const text = await response.text();
        if (text.length > 0) {
          detail = `: ${text.length > 2_000 ? `${text.slice(0, 2_000)}…(truncated)` : text}`;
        }
      } catch {
        detail = ': (the response body could not be read)';
      }
      throw new Error(`${url} responded ${String(response.status)}${detail}`);
    }
  }
}
