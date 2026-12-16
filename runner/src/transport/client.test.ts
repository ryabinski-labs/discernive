/**
 * Retry/backoff/buffering behavior of `EventTransportClient`, exercised
 * against a real local HTTP stub server (127.0.0.1, an OS-assigned port —
 * never a hardcoded port, never a non-localhost host). Covers acceptance
 * criterion 3: on repeated 5xx the client retries 3 times with growing
 * backoff, buffers events meanwhile, and flushes them in original order once
 * the server recovers.
 */
import { Buffer } from 'node:buffer';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventTransportClient } from './client.js';
import { decodeEnvelope, HEADER_SIGNATURE, HEADER_TIMESTAMP } from './envelope.js';
import { HMACHTTP } from './hmac-http.js';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function startServer(handler: Handler): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected an AddressInfo from server.listen(0, ...)');
  }
  return { server, baseUrl: `http://127.0.0.1:${String(address.port)}` };
}

interface ReceivedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly signature: string | undefined;
  readonly timestamp: string | undefined;
  readonly message: string;
}

/** Reads a full request body and decodes it as a transport envelope, extracting the {message} the test sent. */
async function readEnvelope(req: IncomingMessage): Promise<ReceivedRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  const body = Buffer.concat(chunks);
  const env = decodeEnvelope(new Uint8Array(body));
  const payload = JSON.parse(Buffer.from(env.payload).toString('utf8')) as { message: string };
  return {
    method: req.method,
    url: req.url,
    signature: req.headers[HEADER_SIGNATURE.toLowerCase()] as string | undefined,
    timestamp: req.headers[HEADER_TIMESTAMP.toLowerCase()] as string | undefined,
    message: payload.message,
  };
}

const openServers: Server[] = [];
afterEach(async () => {
  await Promise.all(openServers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

const SECRET = new TextEncoder().encode('client-test-secret');

describe('EventTransportClient — signed delivery', () => {
  it('posts a correctly signed envelope to POST /internal/runs/{id}/events', async () => {
    const received: ReceivedRequest[] = [];
    const { server, baseUrl } = await startServer((req, res) => {
      void readEnvelope(req).then((r) => {
        received.push(r);
        res.writeHead(201, { 'content-type': 'application/json' }).end('{}');
      });
    });
    openServers.push(server);

    const transport = new HMACHTTP(SECRET);
    const client = new EventTransportClient({ baseUrl, runId: 'run-1', transport });

    client.send({ eventType: 'run_started', message: 'starting' });
    await client.flush();

    expect(received).toHaveLength(1);
    expect(received[0]?.method).toBe('POST');
    expect(received[0]?.url).toBe('/internal/runs/run-1/events');
    expect(received[0]?.signature).toBeTruthy();
    expect(received[0]?.timestamp).toBeTruthy();
    expect(received[0]?.message).toBe('starting');
  });
});

describe('EventTransportClient — retry with growing backoff and in-order buffering', () => {
  it('retries 3 times on repeated 5xx (growing backoff), buffers events sent meanwhile, and flushes everything in order once the server recovers', async () => {
    const delivered: string[] = [];
    let requestCount = 0;
    // The first 3 requests (the first event's initial attempt + 2 retries)
    // fail with 500; the 4th (its 3rd retry) and every request after that
    // succeed — modeling "retries 3 times, then the server has recovered".
    const FAILURES_BEFORE_RECOVERY = 3;

    const { server, baseUrl } = await startServer((req, res) => {
      void readEnvelope(req).then((r) => {
        requestCount++;
        if (requestCount <= FAILURES_BEFORE_RECOVERY) {
          res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"unavailable"}');
          return;
        }
        delivered.push(r.message);
        res.writeHead(201, { 'content-type': 'application/json' }).end('{}');
      });
    });
    openServers.push(server);

    const recordedDelays: number[] = [];
    const transport = new HMACHTTP(SECRET);
    const deliveryErrors: Array<{ attempt: number; willRetry: boolean }> = [];

    const client = new EventTransportClient({
      baseUrl,
      runId: 'run-2',
      transport,
      // Records the requested backoff without actually waiting — see
      // RetryOptions' doc comment: this is exactly what makes backoff growth
      // assertable without the test spending wall-clock time on it.
      sleepFn: (ms) => {
        recordedDelays.push(ms);
        return Promise.resolve();
      },
      onDeliveryError: (_event, _err, attempt, willRetry) => {
        deliveryErrors.push({ attempt, willRetry });
      },
    });

    // Send the first event, then — before it has finished its retry burst —
    // enqueue two more. Because delivery is strictly head-of-line, these
    // must not be sent (or reordered) ahead of event 1.
    client.send({ eventType: 'run_started', message: 'event-1' });
    client.send({ eventType: 'phase_update', message: 'event-2' });
    client.send({ eventType: 'phase_update', message: 'event-3' });

    await client.flush();

    // All three events were eventually delivered (accepted with 2xx), in
    // the order send() was called — none skipped ahead while event-1 was
    // retrying.
    expect(delivered).toEqual(['event-1', 'event-2', 'event-3']);

    // event-1 required exactly 3 failed attempts before the 4th succeeded.
    expect(requestCount).toBe(FAILURES_BEFORE_RECOVERY + 3); // 3 failures + (event-1 success, event-2, event-3)

    // Backoff grew between the 3 retry waits inside event-1's burst.
    expect(recordedDelays.length).toBeGreaterThanOrEqual(3);
    const [d1, d2, d3] = recordedDelays;
    expect(d1).toBeGreaterThan(0);
    expect(d2).toBeGreaterThan(d1 ?? 0);
    expect(d3).toBeGreaterThan(d2 ?? 0);

    // Every failed attempt was reported and flagged retryable — 3 failures
    // (attempts 1-3), each followed by a retry (attempts 2-4, the last of
    // which succeeds) — matching "retries 3 times, growing backoff".
    expect(deliveryErrors).toHaveLength(FAILURES_BEFORE_RECOVERY);
    expect(deliveryErrors.every((e) => e.willRetry)).toBe(true);
  });

  it('a non-5xx (4xx) response is not retried and does not block later events', async () => {
    const received: ReceivedRequest[] = [];
    let requestCount = 0;
    const { server, baseUrl } = await startServer((req, res) => {
      void readEnvelope(req).then((r) => {
        requestCount++;
        received.push(r);
        if (r.message === 'bad-event') {
          res.writeHead(422, { 'content-type': 'application/json' }).end('{"error":"invalid"}');
          return;
        }
        res.writeHead(201, { 'content-type': 'application/json' }).end('{}');
      });
    });
    openServers.push(server);

    const transport = new HMACHTTP(SECRET);
    const client = new EventTransportClient({
      baseUrl,
      runId: 'run-3',
      transport,
      sleepFn: () => Promise.resolve(),
    });

    client.send({ eventType: 'run_started', message: 'bad-event' });
    client.send({ eventType: 'phase_update', message: 'good-event' });
    await client.flush();

    // The 4xx was attempted exactly once (no retry burn) and the next event
    // still went out.
    expect(requestCount).toBe(2);
    expect(received.map((r) => r.message)).toEqual(['bad-event', 'good-event']);
  });

  it('network-level failures (connection refused) are retried like a 5xx', async () => {
    // Bind and immediately close a server to get a port nothing is
    // listening on, so fetch() fails at the connection level.
    const { server, baseUrl } = await startServer((_req, res) => res.writeHead(201).end('{}'));
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const recordedDelays: number[] = [];
    const transport = new HMACHTTP(SECRET);
    const deliveryErrors: Array<{ attempt: number; willRetry: boolean }> = [];
    const client = new EventTransportClient({
      baseUrl,
      runId: 'run-4',
      transport,
      // Cap the burst at 2 attempts so the assertions below don't depend on
      // the (real-timer) cross-burst resume delay — the client would retry
      // forever against a server that never recovers, which this test does
      // not need to prove; TestGoldenVectors-style "retries 3 times" is
      // already covered by the growing-backoff test above.
      retry: { maxAttempts: 2 },
      sleepFn: (ms) => {
        recordedDelays.push(ms);
        return Promise.resolve();
      },
      onDeliveryError: (_event, _err, attempt, willRetry) => {
        deliveryErrors.push({ attempt, willRetry });
      },
    });

    client.send({ eventType: 'run_started', message: 'unreachable' });

    // Don't await flush(): with the server permanently down the buffer
    // never truly empties (the client schedules another burst rather than
    // dropping the event — see client.ts's module doc comment). Instead
    // wait for the bounded first burst (2 attempts, both failing fast at
    // the connection level, no real backoff wait since sleepFn is stubbed)
    // to finish being reported.
    await vi.waitFor(() => {
      expect(deliveryErrors).toHaveLength(2);
    });
    client.close();

    expect(recordedDelays).toHaveLength(1); // 2 attempts => 1 backoff wait between them
    expect(deliveryErrors[0]).toEqual({ attempt: 1, willRetry: true });
    expect(deliveryErrors[1]).toEqual({ attempt: 2, willRetry: false }); // burst exhausted, not a permanent 4xx
  });

  it('gives up on an undeliverable head event so later events and flush() still make progress', async () => {
    // The production failure this bounds: with CONTROL_PLANE_URL pointing
    // somewhere unreachable, an unbounded client retried `run_started`
    // forever, wedged every event behind it, and left flush() (and the
    // runner process) hanging — so the run sat at "running" with an empty
    // timeline. Bounded bursts must drop the head and drain the rest.
    const { server, baseUrl } = await startServer((_req, res) => res.writeHead(201).end('{}'));
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const drops: string[] = [];
    const client = new EventTransportClient({
      baseUrl,
      runId: 'run-7',
      transport: new HMACHTTP(SECRET),
      retry: { maxAttempts: 1, maxResumeBursts: 2, maxDelayMs: 1 },
      sleepFn: () => Promise.resolve(),
      onDeliveryError: (event, _err, _attempt, willRetry) => {
        if (!willRetry) drops.push(event.eventType);
      },
    });

    client.send({ eventType: 'run_started', message: 'unreachable' });
    client.send({ eventType: 'run_failed', message: 'why the run died' });

    await client.flush();

    expect(client.pending).toBe(0);
    // Both events were attempted and given up on — neither is still wedged,
    // and flush() resolved rather than hanging forever. In particular
    // `run_failed` was attempted at all, which is the property the unbounded
    // client lost: it never got past the head event.
    expect(new Set(drops)).toEqual(new Set(['run_started', 'run_failed']));
    expect(drops.indexOf('run_failed')).toBeGreaterThan(drops.lastIndexOf('run_started'));
    client.close();
  });

  it('flush() resolves once close() disposes a client that can never drain', async () => {
    const { server, baseUrl } = await startServer((_req, res) => res.writeHead(500).end('{}'));
    openServers.push(server);
    const client = new EventTransportClient({
      baseUrl,
      runId: 'run-8',
      transport: new HMACHTTP(SECRET),
      retry: { maxAttempts: 1, maxResumeBursts: 1_000_000, maxDelayMs: 10_000 },
      sleepFn: () => Promise.resolve(),
    });

    client.send({ eventType: 'run_started', message: 'stuck' });
    const flushed = client.flush();
    client.close();

    await expect(flushed).resolves.toBeUndefined();
  });
});

describe('EventTransportClient — misc', () => {
  it('send() after close() throws', async () => {
    const { server, baseUrl } = await startServer((_req, res) => res.writeHead(201).end('{}'));
    openServers.push(server);
    const client = new EventTransportClient({ baseUrl, runId: 'run-5', transport: new HMACHTTP(SECRET) });

    client.close();

    expect(() => client.send({ eventType: 'run_started', message: 'x' })).toThrow();
  });

  it('pending reflects buffered event count', async () => {
    const { server, baseUrl } = await startServer((_req, res) => {
      // never responds within the test — keep the head-of-line event stuck in flight
      setTimeout(() => res.writeHead(201).end('{}'), 50);
    });
    openServers.push(server);
    const client = new EventTransportClient({ baseUrl, runId: 'run-6', transport: new HMACHTTP(SECRET) });

    client.send({ eventType: 'run_started', message: 'a' });
    client.send({ eventType: 'phase_update', message: 'b' });

    expect(client.pending).toBeGreaterThanOrEqual(1);
    await client.flush();
    expect(client.pending).toBe(0);
  });
});

describe('EventTransportClient — the budget a failed run reports', () => {
  /** Reads the full decoded payload rather than only its {message}. */
  async function readPayload(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const env = decodeEnvelope(new Uint8Array(Buffer.concat(chunks)));
    return JSON.parse(Buffer.from(env.payload).toString('utf8')) as Record<string, unknown>;
  }

  it('sends budget_spent_usd and budget_max_usd when run_failed carries them', async () => {
    const payloads: Record<string, unknown>[] = [];
    const { server, baseUrl } = await startServer((req, res) => {
      void readPayload(req).then((payload) => {
        payloads.push(payload);
        res.writeHead(201).end('{}');
      });
    });
    openServers.push(server);
    const client = new EventTransportClient({ baseUrl, runId: 'run-budget', transport: new HMACHTTP(SECRET) });

    client.send({ eventType: 'run_failed', message: 'died', budgetSpentUsd: 3, budgetMaxUsd: 8 });
    await client.flush();
    client.close();

    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toEqual({ event_type: 'run_failed', message: 'died', budget_spent_usd: 3, budget_max_usd: 8 });
  });

  it('omits both keys entirely when they are unset', async () => {
    // `ingestPayload` decodes with DisallowUnknownFields and accepts these on
    // run_failed alone, so an event that emits them unconditionally — even as
    // null — is a 400 rather than an ignored extra.
    const payloads: Record<string, unknown>[] = [];
    const { server, baseUrl } = await startServer((req, res) => {
      void readPayload(req).then((payload) => {
        payloads.push(payload);
        res.writeHead(201).end('{}');
      });
    });
    openServers.push(server);
    const client = new EventTransportClient({ baseUrl, runId: 'run-nobudget', transport: new HMACHTTP(SECRET) });

    client.send({ eventType: 'phase_completed', phase: 'comprehension', message: 'done' });
    await client.flush();
    client.close();

    expect(payloads[0]).toEqual({ event_type: 'phase_completed', phase: 'comprehension', message: 'done' });
    expect(payloads[0]).not.toHaveProperty('budget_spent_usd');
    expect(payloads[0]).not.toHaveProperty('budget_max_usd');
  });
});

describe('EventTransportClient — attempt fencing (issue #191)', () => {
  // The control plane can only reject a superseded attempt if the live one
  // identifies itself. Every event has to carry the number, not just the
  // first: a run is fenced for its whole life or not at all.
  it('carries the attempt on every event it delivers, verifiably signed', async () => {
    const bodies: string[] = [];
    const { server, baseUrl } = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(201, { 'content-type': 'application/json' }).end('{}');
      });
    });
    openServers.push(server);

    const transport = new HMACHTTP(SECRET);
    const client = new EventTransportClient({ baseUrl, runId: 'run-fenced', attempt: 5, transport });

    client.send({ eventType: 'run_started', message: 'starting' });
    client.send({ eventType: 'phase_completed', message: 'comprehension' });
    await client.flush();

    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      const decoded = decodeEnvelope(new Uint8Array(Buffer.from(body, 'utf8')));
      expect(decoded.attempt).toBe(5);
    }
  });

  it('omits it entirely when the run is unfenced', async () => {
    const bodies: string[] = [];
    const { server, baseUrl } = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(201, { 'content-type': 'application/json' }).end('{}');
      });
    });
    openServers.push(server);

    const client = new EventTransportClient({ baseUrl, runId: 'run-plain', transport: new HMACHTTP(SECRET) });
    client.send({ eventType: 'run_started', message: 'starting' });
    await client.flush();

    expect(bodies[0]).not.toContain('attempt');
  });

  // AC3: a fenced-out write must not wedge the sender. A 409 is a 4xx, which
  // this client already treats as permanent — it drops the event and the
  // buffer advances rather than retrying against a fence that never opens.
  it('drops a 409-fenced event and advances instead of retrying it', async () => {
    const attempts: number[] = [];
    let calls = 0;
    const { server, baseUrl } = await startServer((req, res) => {
      calls += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(409, { 'content-type': 'application/json' }).end('{"error":"conflict"}');
      });
    });
    openServers.push(server);

    const client = new EventTransportClient({
      baseUrl,
      runId: 'run-stale',
      attempt: 1,
      transport: new HMACHTTP(SECRET),
      sleepFn: (ms) => {
        attempts.push(ms);
        return Promise.resolve();
      },
    });

    client.send({ eventType: 'run_started', message: 'from a superseded attempt' });
    await client.flush();

    expect(calls).toBe(1);
    expect(attempts).toHaveLength(0);
    expect(client.pending).toBe(0);
  });
});
