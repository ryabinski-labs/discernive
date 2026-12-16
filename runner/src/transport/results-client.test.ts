import { Buffer } from 'node:buffer';

import { describe, expect, it } from 'vitest';

import { ResultsTransportClient } from './results-client.js';
import type { Transport } from './types.js';

const transport: Transport = {
  sign: () => Promise.resolve({ signature: 'sig', timestamp: '1' }),
  verify: () => Promise.resolve(true),
} as unknown as Transport;

function clientWith(fetchFn: typeof fetch): ResultsTransportClient {
  return new ResultsTransportClient({
    baseUrl: 'http://backend:8080',
    runId: '6439d01ad5d4d6d2f0449b5c61a84536',
    transport,
    fetchFn,
    now: () => 1_000_000,
    nonce: () => 'nonce',
  });
}

function responding(status: number, body: string): typeof fetch {
  return () => Promise.resolve(new Response(body, { status }));
}

describe('ResultsTransportClient.post — a rejected hand-off says why', () => {
  it('carries the control plane’s reason into the error', async () => {
    // The exact failure this exists for. Production run `6439d01a` spent $7.35
    // over ninety minutes and died on a 400 whose only record anywhere was the
    // number `400` — which of `validateResultsReferences`'s four rules fired
    // could not be recovered from any log afterwards.
    const body = JSON.stringify({
      error: { code: 'invalid_input', message: 'duplicate capability "api:budget:view-budget"' },
    });

    // Matched loosely: the body arrives as JSON, so its inner quotes are
    // escaped. What matters is that the rule and the offending key survive.
    await expect(clientWith(responding(400, body)).post({})).rejects.toThrow(/duplicate capability/);
    await expect(clientWith(responding(400, body)).post({})).rejects.toThrow(/api:budget:view-budget/);
  });

  it('still names the status, so the reason adds to it rather than replacing it', async () => {
    await expect(clientWith(responding(400, 'nope')).post({})).rejects.toThrow(/responded 400/);
  });

  it('bounds the body — this string reaches a run event a customer reads', async () => {
    const huge = 'x'.repeat(10_000);

    await expect(clientWith(responding(500, huge)).post({})).rejects.toThrow(/…\(truncated\)/);
  });

  it('reports the status even when the body cannot be read', async () => {
    const unreadable = (() =>
      Promise.resolve({
        status: 400,
        text: () => Promise.reject(new Error('stream already consumed')),
      })) as unknown as typeof fetch;

    // A body that will not read must not replace the diagnosis with an error
    // about reading it.
    await expect(clientWith(unreadable).post({})).rejects.toThrow(/responded 400/);
  });

  it('says nothing extra on success', async () => {
    await expect(clientWith(responding(201, '')).post({})).resolves.toBeUndefined();
  });
});

describe('ResultsTransportClient — attempt fencing (issue #191)', () => {
  // The hand-off is the write this fence exists for. The failure scenario in
  // the issue is a superseded attempt posting `run_completed` with findings
  // from its own partial run, marking the run terminal on stale data while
  // the live attempt is still executing.
  it('carries the attempt in the posted envelope', async () => {
    let body = '';
    const client = new ResultsTransportClient({
      baseUrl: 'http://backend:8080',
      runId: '6439d01ad5d4d6d2f0449b5c61a84536',
      attempt: 2,
      transport,
      fetchFn: (_url, init) => {
        body = Buffer.from((init as RequestInit).body as Uint8Array).toString('utf8');
        return Promise.resolve(new Response('{}', { status: 200 }));
      },
      now: () => 1_000_000,
      nonce: () => 'nonce',
    });

    await client.post({ run_id: '6439d01ad5d4d6d2f0449b5c61a84536', status: 'completed' });
    expect(JSON.parse(body)).toMatchObject({ attempt: 2 });
  });

  it('omits it when the run is unfenced', async () => {
    let body = '';
    const client = clientWith((_url, init) => {
      body = Buffer.from((init as RequestInit).body as Uint8Array).toString('utf8');
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    await client.post({ run_id: '6439d01ad5d4d6d2f0449b5c61a84536', status: 'completed' });
    expect(body).not.toContain('attempt');
  });
});
