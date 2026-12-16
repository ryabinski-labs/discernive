import { afterEach, describe, expect, it, vi } from 'vitest';

import { PageReachLedger, UNSIGNED_REJECTION_STATUSES, pageFetch, reachKey } from './page-request.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Installs a page-side `fetch` and reports what it was called with. */
function stubFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response> | Promise<never>) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(respond(url, init));
  });
  return calls;
}

describe('pageFetch', () => {
  it('returns the status, headers and body the page saw', async () => {
    stubFetch(
      () =>
        new Response('{"ok":true}', {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
        }),
    );

    const result = await pageFetch({ url: 'https://mbx.example.test/v1/fetch', method: 'GET', limit: 1_000 });

    expect(result.status).toBe(200);
    expect(result.statusText).toBe('OK');
    expect(result.headers['content-type']).toBe('application/json');
    expect(result.body).toBe('{"ok":true}');
    expect(result.truncated).toBe(false);
    expect(result.error).toBeUndefined();
  });

  it('sends credentials and does not follow redirects', async () => {
    // Both are load-bearing rather than stylistic. Without `credentials`, a
    // request the page makes to its own product arrives without the cookies
    // the page itself carries; without `manual`, a 302 to a login screen is
    // followed and reported as a 200, which reads as success.
    const calls = stubFetch(() => new Response('', { status: 302 }));

    await pageFetch({ url: 'https://app.example.test/v1/me', method: 'GET', limit: 1_000 });

    expect(calls[0]?.init.credentials).toBe('include');
    expect(calls[0]?.init.redirect).toBe('manual');
  });

  it('passes the method, headers and body through', async () => {
    const calls = stubFetch(() => new Response('', { status: 201 }));

    await pageFetch({
      url: 'https://app.example.test/v1/messages',
      method: 'POST',
      headers: { 'x-trace': 'abc' },
      body: '{"to":"device-1"}',
      limit: 1_000,
    });

    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers).toEqual({ 'x-trace': 'abc' });
    expect(calls[0]?.init.body).toBe('{"to":"device-1"}');
  });

  it('reads the fetch the page installed, not the one that existed at module load', async () => {
    // The single most important property of this function. A client that
    // replaces `window.fetch` with a signing wrapper is the entire reason it
    // runs in the page at all, so a hoisted reference would defeat the module.
    stubFetch(() => new Response('first', { status: 200 }));
    await pageFetch({ url: 'https://app.example.test/a', method: 'GET', limit: 100 });

    stubFetch(() => new Response('replaced-later', { status: 200 }));
    const result = await pageFetch({ url: 'https://app.example.test/a', method: 'GET', limit: 100 });

    expect(result.body).toBe('replaced-later');
  });

  it('truncates in the page rather than marshalling a large body across', async () => {
    stubFetch(() => new Response('x'.repeat(5_000), { status: 200 }));

    const result = await pageFetch({ url: 'https://app.example.test/big', method: 'GET', limit: 100 });

    expect(result.body).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  it('reports a transport failure as an error with no status', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));

    const result = await pageFetch({ url: 'https://mbx.example.test/v1/fetch', method: 'GET', limit: 100 });

    expect(result.status).toBe(0);
    expect(result.error).toBe('Failed to fetch');
    expect(result.body).toBe('');
  });

  it('survives a rejection that is not an Error', async () => {
    // Deliberately not an Error: surviving a non-Error rejection is the point
    // of the case, and a browser's CORS failure is one place a bare string
    // arrives.
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    vi.stubGlobal('fetch', () => Promise.reject('blocked by CORS'));

    const result = await pageFetch({ url: 'https://mbx.example.test/v1/fetch', method: 'GET', limit: 100 });

    expect(result.error).toBe('blocked by CORS');
  });
});

describe('PageReachLedger', () => {
  it('witnesses an endpoint that answered', () => {
    const ledger = new PageReachLedger();
    ledger.witness(new URL('https://mbx.example.test/v1/fetch'), 200);

    expect(ledger.has('https://mbx.example.test', '/v1/fetch')).toBe(true);
    expect(ledger.size).toBe(1);
  });

  it.each([401, 403])('does not witness a %i, which is the answer that means "prove who you are"', (status) => {
    const ledger = new PageReachLedger();
    ledger.witness(new URL('https://mbx.example.test/v1/fetch'), status);

    expect(ledger.has('https://mbx.example.test', '/v1/fetch')).toBe(false);
    expect(UNSIGNED_REJECTION_STATUSES.has(status)).toBe(true);
  });

  it('witnesses a 500, because a server that broke behind the door let the caller through it', () => {
    // Deliberate, and the more interesting half of the rule: treating a 500 as
    // "out of reach" would suppress a genuine defect in the name of a limit
    // that did not apply.
    const ledger = new PageReachLedger();
    ledger.witness(new URL('https://mbx.example.test/v1/fetch'), 500);

    expect(ledger.has('https://mbx.example.test', '/v1/fetch')).toBe(true);
  });

  it('does not let one path speak for another on the same origin', () => {
    // The health check that answers everybody must not witness the endpoint
    // that demands a proof — that is the false negative rebuilt out of
    // evidence instead of assumption.
    const ledger = new PageReachLedger();
    ledger.witness(new URL('https://mbx.example.test/healthz'), 200);

    expect(ledger.has('https://mbx.example.test', '/healthz')).toBe(true);
    expect(ledger.has('https://mbx.example.test', '/v1/fetch')).toBe(false);
  });

  it('does not let one origin speak for another on the same path', () => {
    const ledger = new PageReachLedger();
    ledger.witness(new URL('https://app.example.test/v1/fetch'), 200);

    expect(ledger.has('https://mbx.example.test', '/v1/fetch')).toBe(false);
  });

  it('ignores query and fragment, because the same endpoint with different arguments is the same endpoint', () => {
    const ledger = new PageReachLedger();
    ledger.witness(new URL('https://mbx.example.test/v1/fetch?since=7#top'), 200);

    expect(ledger.has('https://mbx.example.test', '/v1/fetch')).toBe(true);
    expect(reachKey('https://mbx.example.test', '/v1/fetch')).toBe('https://mbx.example.test/v1/fetch');
  });

  it('lists what it witnessed, sorted, so a coverage decision can be checked rather than taken', () => {
    const ledger = new PageReachLedger();
    ledger.witness(new URL('https://mbx.example.test/v1/prekeys'), 200);
    ledger.witness(new URL('https://mbx.example.test/v1/fetch'), 204);
    ledger.witness(new URL('https://mbx.example.test/v1/fetch'), 204);

    expect(ledger.entries()).toEqual([
      'https://mbx.example.test/v1/fetch',
      'https://mbx.example.test/v1/prekeys',
    ]);
  });
});
