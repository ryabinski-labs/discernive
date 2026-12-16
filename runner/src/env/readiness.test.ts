import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { Server as NetServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { checkDns, checkHttp, checkIdentityMint, checkLoginSmoke, checkTcp, DeadlineExceeded, defaultDnsLookup, withDeadline } from './readiness.js';
import type { IdentityMintCheck } from './readiness.js';

/** Explicit request-listener type — avoids `Parameters<typeof createServer>[0]` resolving against the wrong overload and leaving handler params implicitly `any`. */
export type TestRequestHandler = (req: IncomingMessage, res: ServerResponse) => void;

/** Starts an HTTP server on an OS-assigned loopback port (never a fixed port — see repo port-range convention). */
async function startHttpServer(handler: TestRequestHandler): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected an AddressInfo from server.listen(0, ...)');
  }
  return { server, port: address.port };
}

async function startTcpServer(): Promise<{ server: NetServer; port: number }> {
  const server = createTcpServer(() => {
    /* accept and hold the connection open; never write */
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected an AddressInfo from server.listen(0, ...)');
  }
  return { server, port: address.port };
}

/** A port nothing is listening on — found by briefly binding then releasing it. */
async function unusedPort(): Promise<number> {
  const { server, port } = await startTcpServer();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const openServers: Array<{ close: (cb: () => void) => void }> = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

describe('withDeadline', () => {
  it('resolves with the work result when it finishes inside the budget', async () => {
    const result = await withDeadline(() => Promise.resolve('done'), 5_000);
    expect(result).toBe('done');
  });

  it('throws DeadlineExceeded immediately when remainingMs <= 0', async () => {
    await expect(withDeadline(() => new Promise(() => {}), 0)).rejects.toBeInstanceOf(DeadlineExceeded);
  });

  it('throws DeadlineExceeded when work observes the signal and rejects on abort (the contract checkTcp/checkHttp/checkDns rely on)', async () => {
    const signalAwareWork = (signal: AbortSignal): Promise<never> =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DeadlineExceeded()), { once: true });
      });
    await expect(withDeadline(signalAwareWork, 20)).rejects.toBeInstanceOf(DeadlineExceeded);
  });

  it('does NOT settle on its own when work ignores the signal entirely — callers must race their own promise against it (see checkDns/raceAgainstAbort)', async () => {
    // This documents withDeadline's actual contract rather than asserting a
    // guarantee it doesn't make: it only *offers* an AbortSignal, it never
    // forces an unaware `work` to stop. A `work` that ignores the signal
    // hangs past the deadline — which is exactly the bug QA caught in
    // checkDns before it was fixed to race its own promise against abort.
    let settled = false;
    void withDeadline(() => new Promise(() => {}), 20).then(
      () => (settled = true),
      () => (settled = true),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
  });

  it('propagates a non-timeout rejection from work as-is', async () => {
    await expect(withDeadline(() => Promise.reject(new Error('boom')), 5_000)).rejects.toThrow('boom');
  });
});

describe('checkDns', () => {
  it('resolves ok:true for a loopback address using the real resolver', async () => {
    const result = await checkDns('127.0.0.1', 5_000, defaultDnsLookup);
    expect(result).toMatchObject({ kind: 'dns', ok: true });
    expect(result.detail).toContain('127.0.0.1');
  });

  it('resolves ok:false, not a throw, when the injected resolver rejects', async () => {
    const failingLookup = (): Promise<{ address: string; family: number }> => Promise.reject(new Error('ENOTFOUND does-not-exist.invalid'));
    const result = await checkDns('does-not-exist.invalid', 5_000, failingLookup);
    expect(result.kind).toBe('dns');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('ENOTFOUND');
  });

  it('throws DeadlineExceeded, not a value, when the deadline is already spent', async () => {
    const neverResolves = (): Promise<{ address: string; family: number }> => new Promise(() => {});
    await expect(checkDns('example.test', 0, neverResolves)).rejects.toBeInstanceOf(DeadlineExceeded);
  });

  it('throws DeadlineExceeded, and settles promptly, when the injected lookup never settles at all — the deadline still fires even though the lookup itself has no cancellation (regression coverage for the checkDns leak)', async () => {
    const neverSettles = (): Promise<{ address: string; family: number }> => new Promise(() => undefined);
    const startedAt = Date.now();
    await expect(checkDns('example.test', 30, neverSettles)).rejects.toBeInstanceOf(DeadlineExceeded);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  }, 5_000);
});

describe('checkTcp', () => {
  it('resolves ok:true when a local listener accepts the connection', async () => {
    const { server, port } = await startTcpServer();
    openServers.push(server);
    const result = await checkTcp('127.0.0.1', port, 5_000);
    expect(result).toMatchObject({ kind: 'tcp', ok: true });
  });

  it('resolves ok:false when nothing is listening on the port (connection refused)', async () => {
    const port = await unusedPort();
    const result = await checkTcp('127.0.0.1', port, 5_000);
    expect(result).toMatchObject({ kind: 'tcp', ok: false });
    expect(result.detail.toUpperCase()).toContain('ECONNREFUSED');
  });
});

describe('checkHttp', () => {
  it('resolves ok:true on HTTP 200', async () => {
    const { server, port } = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    openServers.push(server);
    const result = await checkHttp(`http://127.0.0.1:${String(port)}/`, 5_000);
    expect(result).toMatchObject({ kind: 'http', ok: true, detail: 'HTTP 200' });
  });

  it('resolves ok:true on a bare 3xx redirect (not followed)', async () => {
    const { server, port } = await startHttpServer((_req, res) => res.writeHead(302, { Location: '/elsewhere' }).end());
    openServers.push(server);
    const result = await checkHttp(`http://127.0.0.1:${String(port)}/`, 5_000);
    expect(result).toMatchObject({ kind: 'http', ok: true, detail: 'HTTP 302' });
  });

  it('resolves ok:false on a non-2xx/3xx status', async () => {
    const { server, port } = await startHttpServer((_req, res) => res.writeHead(503).end('unavailable'));
    openServers.push(server);
    const result = await checkHttp(`http://127.0.0.1:${String(port)}/`, 5_000);
    expect(result).toMatchObject({ kind: 'http', ok: false, detail: 'HTTP 503' });
  });

  it('resolves ok:false, not a throw, when nothing is listening', async () => {
    const port = await unusedPort();
    const result = await checkHttp(`http://127.0.0.1:${String(port)}/`, 5_000);
    expect(result.kind).toBe('http');
    expect(result.ok).toBe(false);
  });

  it('throws DeadlineExceeded when the server accepts the connection but never responds', async () => {
    const { server, port } = await startHttpServer(() => {
      /* accept the request, never call res.end() */
    });
    openServers.push(server);
    await expect(checkHttp(`http://127.0.0.1:${String(port)}/`, 30)).rejects.toBeInstanceOf(DeadlineExceeded);
  });
});

describe('checkLoginSmoke', () => {
  it('resolves ok:true when the default check gets a non-error status back', async () => {
    const { server, port } = await startHttpServer((req, res) => {
      expect(req.url).toBe('/login');
      expect(req.method).toBe('POST');
      res.writeHead(200).end();
    });
    openServers.push(server);
    const result = await checkLoginSmoke(`http://127.0.0.1:${String(port)}/`, { username: 'qa', password: 'qa-pass' }, 5_000);
    expect(result).toMatchObject({ kind: 'login_smoke', ok: true });
  });

  it('resolves ok:false when the login endpoint rejects the credentials', async () => {
    const { server, port } = await startHttpServer((_req, res) => res.writeHead(401).end());
    openServers.push(server);
    const result = await checkLoginSmoke(`http://127.0.0.1:${String(port)}/`, { username: 'qa', password: 'wrong' }, 5_000);
    expect(result.kind).toBe('login_smoke');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('401');
  });

  // The failure this pins is a false pass, not a false failure: a static host
  // fronting a single-page app answers any unmatched path with 200 and the app
  // shell, so a status-only rule scored a deliberately wrong password as a
  // verified login and handed the run a `credentialed` state it never earned.
  it('refuses to read an HTML app shell as a verified login', async () => {
    const { server, port } = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><div id="app"></div>');
    });
    openServers.push(server);

    const result = await checkLoginSmoke(
      `http://127.0.0.1:${String(port)}/`,
      { username: 'qa', password: 'definitely-not-the-real-password' },
      5_000,
    );

    expect(result.ok).toBe(false);
    // The detail has to name the fix, because the symptom (a 200) looks like
    // success and gives the reader nothing to act on by itself.
    expect(result.detail).toContain('api_base_url');
    expect(result.detail).toContain('loginPath');
  });

  it('still accepts a real JSON login response', async () => {
    const { server, port } = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"token":"redacted"}');
    });
    openServers.push(server);

    const result = await checkLoginSmoke(`http://127.0.0.1:${String(port)}/`, { username: 'qa', password: 'qa-pass' }, 5_000);
    expect(result.ok).toBe(true);
  });

  it('honors a custom loginPath and a custom loginSmokeCheck strategy', async () => {
    const { server, port } = await startHttpServer((req, res) => {
      expect(req.url).toBe('/api/auth/login');
      res.writeHead(200).end();
    });
    openServers.push(server);
    let strategyCalled = false;
    const result = await checkLoginSmoke(
      `http://127.0.0.1:${String(port)}/`,
      { username: 'qa', password: 'qa-pass', loginPath: '/api/auth/login' },
      5_000,
      async (baseUrl, credentials, signal, fetchFn) => {
        strategyCalled = true;
        const res = await fetchFn(new URL(credentials.loginPath ?? '/login', baseUrl).toString(), { signal });
        return { ok: res.ok, detail: `custom strategy saw HTTP ${String(res.status)}` };
      },
    );
    expect(strategyCalled).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('custom strategy');
  });
});

/**
 * The one readiness check that returns a payload (ADR 0044).
 *
 * Every other check answers a question; this one *acquires* the run's
 * identity, and the acquisition is the answer — so what it hands back on the
 * paths that do not succeed matters as much as the boolean.
 */
describe('checkIdentityMint', () => {
  const CREDS = { kind: 'self_provisioned' } as const;

  it('returns the readiness row and the captured storage on success', async () => {
    const mint: IdentityMintCheck = () =>
      Promise.resolve({
        ok: true,
        detail: 'minted',
        originState: [{ origin: 'https://app.example.dev', localStorage: [{ name: 'example-app.device.sk', value: 'a1' }] }],
      });
    const result = await checkIdentityMint('https://app.example.dev/', CREDS, 5_000, mint);
    expect(result.check).toMatchObject({ kind: 'identity_mint', ok: true, detail: 'minted' });
    expect(result.originState).toHaveLength(1);
  });

  it('reports a check that ran and refused as a failed row, not an error', async () => {
    const mint: IdentityMintCheck = () => Promise.resolve({ ok: false, detail: 'no identity key', originState: [] });
    const result = await checkIdentityMint('https://app.example.dev/', CREDS, 5_000, mint);
    expect(result.check).toMatchObject({ kind: 'identity_mint', ok: false });
    expect(result.originState).toEqual([]);
  });

  /**
   * A thrown check is a failed check, not a failed run — the browser can fail
   * to launch, the target can refuse the connection. It has to come back as a
   * readiness row so provisioning reports *which* precondition failed.
   */
  it('turns a throwing check into a failed row carrying the reason', async () => {
    const mint: IdentityMintCheck = () => Promise.reject(new Error('chromium failed to launch'));
    const result = await checkIdentityMint('https://app.example.dev/', CREDS, 5_000, mint);
    expect(result.check.kind).toBe('identity_mint');
    expect(result.check.ok).toBe(false);
    expect(result.check.detail).toContain('chromium failed to launch');
  });

  /**
   * The one exception, and it is deliberate: the deadline belongs to
   * provisioning as a whole, so swallowing it here would let the remaining
   * checks run against a budget that is already spent.
   */
  it('rethrows DeadlineExceeded rather than reporting it as a failed row', async () => {
    const mint: IdentityMintCheck = () => new Promise(() => {});
    await expect(checkIdentityMint('https://app.example.dev/', CREDS, 0, mint)).rejects.toBeInstanceOf(DeadlineExceeded);
  });

  /**
   * Storage from a check that did not succeed must never reach the run: it
   * would seed later batches with something that is not an identity, silently,
   * and every batch would then look configured while none was authenticated.
   */
  it('drops any storage handed back by a failed check', async () => {
    const mint: IdentityMintCheck = () => Promise.reject(new Error('boom'));
    const result = await checkIdentityMint('https://app.example.dev/', CREDS, 5_000, mint);
    expect(result.originState).toEqual([]);
  });
});
