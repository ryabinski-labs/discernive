/**
 * `EventTransportClient` — the runner-side client that signs and posts run
 * events to `POST /internal/runs/{id}/events` (`backend/internal/routes/runs.go`
 * `handleIngestEvent`). This is the piece PRD §8.2 calls "signed job / event
 * ingest": every phase-completion, capability-result, and status-transition
 * event the runner reports crosses the wire through here.
 *
 * Delivery is fire-and-forget from the caller's point of view (`send()`
 * returns immediately) but never silently drops an event on a transient
 * failure: events are held in an in-memory FIFO buffer and delivered one at
 * a time, in the order `send()` was called, so a slow retry on event N never
 * lets event N+1 overtake it on the wire. On a 5xx response (or a
 * network-level failure — the request never reached the server) the client
 * retries the head-of-line event with exponential backoff; while that retry
 * is in flight, further `send()` calls simply append to the buffer instead
 * of racing ahead. If the outage outlasts the retry burst, the client
 * schedules another burst at the capped backoff delay and keeps the whole
 * buffer intact, so once the server recovers everything queued flushes out
 * in its original order.
 *
 * That rescheduling is bounded (`maxResumeBursts`). An unbounded version
 * shipped first and produced a production failure worth recording: when the
 * control-plane URL became unreachable, the head-of-line event retried
 * forever, every event behind it — including the `run_failed` that would
 * have explained the outage — was wedged behind it, `flush()` never
 * resolved, and the runner process never exited, so the run sat at
 * "running" in the UI with a single `run_enqueued` line while the pod
 * looped. After `maxResumeBursts` exhausted bursts the head event is
 * dropped (reported through `onDeliveryError` with `willRetry: false`) and
 * the buffer moves on, which is the same treatment a 4xx already gets and
 * for the same reason: forward progress and an observable, terminating run
 * beat a perfectly-ordered timeline nobody will ever receive.
 *
 * A non-5xx, non-network failure (4xx — a malformed envelope, a bad
 * signature, a rejected transition) is not retried: retrying a request the
 * server has already told us is invalid would never succeed and would
 * permanently wedge every event behind it. That event is dropped (reported
 * via `onDeliveryError`) and the buffer moves on, matching
 * docs/CONVENTIONS.md's runner error-handling rule: "a failing phase
 * degrades ... it never kills the run."
 */
import { randomBytes } from 'node:crypto';

import { encodeEnvelope, encodePayload, HEADER_SIGNATURE, HEADER_TIMESTAMP, TRANSPORT_VERSION } from './envelope.js';
import type { Envelope } from './envelope.js';
import type { Transport } from './types.js';

/** The strict wire shape `ingestPayload` in `backend/internal/runs/service.go` accepts as an envelope's payload. */
export interface RunEventInput {
  readonly eventType: string;
  readonly phase?: string;
  readonly message: string;
  /** Set only on `run_failed` — see `PipelineEventInput`. Both are omitted from the payload when unset, so every other event's wire shape is byte-identical to what it was. */
  readonly budgetSpentUsd?: number;
  readonly budgetMaxUsd?: number;
}

export interface RetryOptions {
  /** Attempts per delivery burst before pausing and rescheduling, including the first (non-retry) attempt. Default 4 — one send plus 3 retries, matching this task's acceptance criterion. */
  readonly maxAttempts?: number;
  /** Delay before the first retry, in ms. Default 200. */
  readonly initialDelayMs?: number;
  /** Multiplier applied to the delay after each retry. Default 2 (doubling). */
  readonly backoffFactor?: number;
  /** Ceiling on any single delay, in ms — also the delay used between exhausted bursts. Default 5000. */
  readonly maxDelayMs?: number;
  /**
   * How many *additional* retry bursts a single head-of-line event gets
   * after its first burst is exhausted, before it is dropped and the buffer
   * advances. Default 5 — with the defaults above that is roughly half a
   * minute of retrying per event, enough to ride out a control-plane restart
   * without letting a permanently unreachable control plane wedge the queue
   * and the process forever (see this module's doc comment).
   */
  readonly maxResumeBursts?: number;
}

export type FetchFn = typeof fetch;

export interface EventTransportClientOptions {
  /** Origin the control plane listens on, e.g. `http://127.0.0.1:24049` — no trailing slash. */
  readonly baseUrl: string;
  /** Raw run id, as it appears in the URL path — *not* prefixed with `RUN#` (the client prefixes it for `envelope.run_id` itself, matching `envelopeRunID` in `backend/internal/runs/ids.go`). */
  readonly runId: string;
  readonly transport: Transport;
  readonly fetchFn?: FetchFn;
  /** Injectable clock, ms epoch. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Injectable nonce generator. Defaults to a random hex string per event. */
  readonly nonce?: () => string;
  /** Injectable delay function — tests substitute one that resolves immediately while still recording the requested delay, so backoff growth is assertable without the test actually waiting. Defaults to a real `setTimeout`. */
  readonly sleepFn?: (ms: number) => Promise<void>;
  /** Run attempt from the control plane (`--attempt`). Carried in every envelope so a superseded attempt's events are rejected rather than applied. */
  readonly attempt?: number;
  readonly retry?: RetryOptions;
  /** Called for every delivery failure — both a retried attempt and a final drop — with `attempt` (1-based) and `willRetry`. Never throws inside the client's control flow; the client does not depend on it for correctness. */
  readonly onDeliveryError?: (event: RunEventInput, error: unknown, attempt: number, willRetry: boolean) => void;
}

const DEFAULT_RETRY: Required<RetryOptions> = {
  maxAttempts: 4,
  initialDelayMs: 200,
  backoffFactor: 2,
  maxDelayMs: 5_000,
  maxResumeBursts: 5,
};

function defaultNonce(): string {
  return randomBytes(16).toString('hex');
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

class RetryableDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableDeliveryError';
  }
}

export class EventTransportClient {
  private readonly baseUrl: string;
  private readonly runId: string;
  private readonly transport: Transport;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private readonly nonceFn: () => string;
  private readonly sleepFn: (ms: number) => Promise<void>;
  /** The run attempt this client writes as, fencing its envelopes against a superseded attempt (issue #191). Undefined runs unfenced. */
  private readonly attempt: number | undefined;
  private readonly retry: Required<RetryOptions>;
  private readonly onDeliveryError: ((event: RunEventInput, error: unknown, attempt: number, willRetry: boolean) => void) | undefined;

  private readonly queue: RunEventInput[] = [];
  private draining = false;
  /** Exhausted retry bursts spent on the *current* head-of-line event; reset every time the head advances. */
  private headBursts = 0;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private idleWaiters: Array<() => void> = [];

  constructor(options: EventTransportClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.runId = options.runId;
    this.transport = options.transport;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
    this.nonceFn = options.nonce ?? defaultNonce;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.attempt = options.attempt;
    this.retry = { ...DEFAULT_RETRY, ...options.retry };
    this.onDeliveryError = options.onDeliveryError;
  }

  /** Number of events currently buffered (including one that may be mid-retry). Exposed for observability and tests. */
  get pending(): number {
    return this.queue.length;
  }

  /**
   * Enqueues `event` for delivery and returns immediately — never throws,
   * never blocks on the network. Events are delivered strictly in the order
   * `send()` was called for them.
   */
  send(event: RunEventInput): void {
    if (this.disposed) {
      throw new Error('EventTransportClient: send() called after close()');
    }
    this.queue.push(event);
    void this.drain();
  }

  /**
   * Resolves once the buffer is fully delivered — or once `close()` has
   * disposed the client, so a caller awaiting a graceful shutdown can never
   * be left hanging on a transport that will never make progress again.
   * Retrying is bounded (`maxResumeBursts`), so this now terminates against
   * an unreachable control plane instead of waiting forever; a caller that
   * needs a tighter bound should still pair it with its own timeout.
   */
  async flush(): Promise<void> {
    if (this.disposed) return;
    if (this.queue.length === 0 && !this.draining) return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /** Resolves every pending `flush()` caller once the buffer is genuinely empty and not mid-drain. Called from `drain()`'s exit paths only. */
  private notifyIfIdle(): void {
    if (this.queue.length !== 0 || this.draining) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /** Stops any pending scheduled retry and releases every pending `flush()` caller. Buffered-but-undelivered events remain in `pending` but are no longer retried. */
  close(): void {
    this.disposed = true;
    if (this.resumeTimer !== undefined) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = undefined;
    }
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private async drain(): Promise<void> {
    if (this.draining || this.disposed) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const head = this.queue[0];
        if (head === undefined) break;
        const outcome = await this.deliverWithRetry(head);
        if (outcome === 'retry-exhausted') {
          this.headBursts += 1;
          if (this.headBursts <= this.retry.maxResumeBursts) {
            this.scheduleResume();
            return;
          }
          // Every burst this event was allowed is spent. Drop it rather
          // than reschedule forever: the events behind it (a `run_failed`
          // among them) are worth more than this one, and the process has
          // to be able to exit. Reported as a final, non-retrying failure.
          this.onDeliveryError?.(head, new Error(`giving up after ${String(this.headBursts)} retry bursts`), this.retry.maxAttempts, false);
        }
        // 'delivered' and 'permanent-failure' both consume the head event —
        // a permanent failure (4xx) is not retryable and must not block
        // the events behind it — as does a burst-exhausted drop above.
        this.queue.shift();
        this.headBursts = 0;
      }
    } finally {
      this.draining = false;
      this.notifyIfIdle();
    }
  }

  private scheduleResume(): void {
    if (this.disposed || this.resumeTimer !== undefined) return;
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = undefined;
      void this.drain();
    }, this.retry.maxDelayMs);
  }

  private async deliverWithRetry(event: RunEventInput): Promise<'delivered' | 'retry-exhausted' | 'permanent-failure'> {
    let delay = this.retry.initialDelayMs;
    for (let attempt = 1; attempt <= this.retry.maxAttempts; attempt++) {
      try {
        await this.deliverOnce(event);
        return 'delivered';
      } catch (err) {
        const retryable = err instanceof RetryableDeliveryError;
        const willRetry = retryable && attempt < this.retry.maxAttempts;
        this.onDeliveryError?.(event, err, attempt, willRetry);
        if (!retryable) {
          return 'permanent-failure';
        }
        if (!willRetry) {
          return 'retry-exhausted';
        }
        await this.sleepFn(delay);
        delay = Math.min(delay * this.retry.backoffFactor, this.retry.maxDelayMs);
      }
    }
    return 'retry-exhausted';
  }

  private async deliverOnce(event: RunEventInput): Promise<void> {
    // `ingestPayload` decodes with DisallowUnknownFields, so every key added
    // here must exist on the backend struct before a runner carrying it is
    // deployed — an unknown field is a 400, not an ignored extra.
    const payloadObject: Record<string, string | number> = { event_type: event.eventType, message: event.message };
    if (event.phase !== undefined) {
      payloadObject.phase = event.phase;
    }
    if (event.budgetSpentUsd !== undefined) {
      payloadObject.budget_spent_usd = event.budgetSpentUsd;
    }
    if (event.budgetMaxUsd !== undefined) {
      payloadObject.budget_max_usd = event.budgetMaxUsd;
    }

    const env: Envelope = {
      version: TRANSPORT_VERSION,
      runId: `RUN#${this.runId}`,
      issuedAt: Math.floor(this.now() / 1000),
      nonce: this.nonceFn(),
      payload: encodePayload(payloadObject),
      ...(this.attempt === undefined ? {} : { attempt: this.attempt }),
    };

    const { signature, timestamp } = await this.transport.sign(env);
    const body = encodeEnvelope(env);
    const url = `${this.baseUrl}/internal/runs/${this.runId}/events`;

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [HEADER_SIGNATURE]: signature,
          [HEADER_TIMESTAMP]: timestamp,
        },
        body,
      });
    } catch (err) {
      // The request never reached the server (connection refused, DNS
      // failure, etc.) — indistinguishable from an outage, so retryable.
      throw new RetryableDeliveryError(`network error posting to ${url}: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (response.status >= 200 && response.status < 300) {
      return;
    }
    if (response.status >= 500) {
      throw new RetryableDeliveryError(`${url} responded ${String(response.status)}`);
    }
    throw new Error(`${url} responded ${String(response.status)} — not retrying a non-5xx failure`);
  }
}
