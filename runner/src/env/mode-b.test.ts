import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TIMEOUT_MS, MAGIC_LINK_MAIL_RESERVE_MS, ModeBEnvironmentProvider } from './mode-b.js';
import { DEFAULT_MAIL_TIMEOUT_MS, DEFAULT_POLL_INTERVAL_MS } from './magic-link.js';
import type { ModeBProviderConfig } from './mode-b.js';
import type { NonProductionAttestation } from './types.js';
import type { MailboxReader } from './mailbox.js';
import type { StoredOriginState } from '../tools/target-session.js';

const attestation: NonProductionAttestation = {
  signedBy: 'demo@example.com',
  signedAt: '2026-08-06T00:00:00.000Z',
  statement: 'This is a non-production, test-only deployment.',
};

/** Explicit request-listener type — avoids `Parameters<typeof createServer>[0]` resolving against the wrong overload and leaving handler params implicitly `any`. */
type TestRequestHandler = (req: IncomingMessage, res: ServerResponse) => void;

async function startHttpServer(handler: TestRequestHandler): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected an AddressInfo from server.listen(0, ...)');
  }
  return { server, port: address.port };
}

/** A port nothing is listening on — found by briefly binding then releasing it. */
async function unusedPort(): Promise<number> {
  const server = createTcpServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected an AddressInfo from server.listen(0, ...)');
  }
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const openServers: Server[] = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

describe('ModeBEnvironmentProvider.provision — acceptance criterion 1 (never throws)', () => {
  it('returns status: ready with base_url and a resolved (anonymous) auth state for a reachable target', async () => {
    const { server, port } = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    openServers.push(server);
    const baseUrl = `http://127.0.0.1:${String(port)}/`;

    const provider = new ModeBEnvironmentProvider({ baseUrl, attestation });
    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.baseUrl).toBe(baseUrl);
    expect(result.authState).toEqual({ kind: 'anonymous', loginVerified: false });
    expect(result.nonProductionAttestation).toEqual(attestation);
    expect(result.readinessChecks.map((c) => c.kind)).toEqual(['dns', 'tcp', 'http']);
    expect(result.readinessChecks.every((c) => c.ok)).toBe(true);
  });

  it('resolves a credentialed auth state when credentials pass the login smoke check', async () => {
    const { server, port } = await startHttpServer((req, res) => {
      if (req.url === '/login') {
        res.writeHead(200).end();
        return;
      }
      res.writeHead(200).end('ok');
    });
    openServers.push(server);
    const baseUrl = `http://127.0.0.1:${String(port)}/`;

    const provider = new ModeBEnvironmentProvider({ baseUrl, attestation, credentials: { username: 'qa', password: 'qa-pass' } });
    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.authState).toMatchObject({ kind: 'credentialed', loginVerified: true });
    expect(result.readinessChecks.map((c) => c.kind)).toEqual(['dns', 'tcp', 'http', 'login_smoke']);
  });

  it('returns a structured provisioning_failed result — never a rejection — for an unreachable target', async () => {
    const port = await unusedPort();
    const provider = new ModeBEnvironmentProvider({ baseUrl: `http://127.0.0.1:${String(port)}/`, attestation });

    const result = await provider.provision();

    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).toBe('tcp_unreachable');
    expect(result.message).toContain('127.0.0.1');
    expect(result.readinessChecks.map((c) => c.kind)).toEqual(['dns', 'tcp']);
  });

  it('reports dns_unresolved via an injected resolver, without touching the real network', async () => {
    const provider = new ModeBEnvironmentProvider(
      { baseUrl: 'http://does-not-exist.invalid/', attestation },
      { dnsLookup: () => Promise.reject(new Error('ENOTFOUND does-not-exist.invalid')) },
    );

    const result = await provider.provision();

    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).toBe('dns_unresolved');
    expect(result.readinessChecks).toHaveLength(1);
    expect(result.readinessChecks[0]).toMatchObject({ kind: 'dns', ok: false });
  });

  it('reports http_non_2xx_3xx when the base URL responds with a server error', async () => {
    const { server, port } = await startHttpServer((_req, res) => res.writeHead(500).end('boom'));
    openServers.push(server);

    const provider = new ModeBEnvironmentProvider({ baseUrl: `http://127.0.0.1:${String(port)}/`, attestation });
    const result = await provider.provision();

    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).toBe('http_non_2xx_3xx');
    expect(result.readinessChecks.map((c) => c.kind)).toEqual(['dns', 'tcp', 'http']);
  });

  it('records a rejected credential as a failed login the run carries, not as a dead target', async () => {
    const { server, port } = await startHttpServer((req, res) => {
      if (req.url === '/login') {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200).end('ok');
    });
    openServers.push(server);

    const provider = new ModeBEnvironmentProvider({
      baseUrl: `http://127.0.0.1:${String(port)}/`,
      attestation,
      credentials: { username: 'qa', password: 'wrong-password' },
    });
    const result = await provider.provision();

    // The target answered every readiness check; only the credential was
    // refused. Ending provisioning here used to turn that into a run with no
    // scores at all, including for the pages a logged-out visitor sees.
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.authState.kind).toBe('login_failed');
    expect(result.authState.loginVerified).toBe(false);
    expect(result.authState.detail).toContain('login smoke check failed');
    expect(provider.session()).toBeUndefined();
  });

  // Two origins, and only one of them can verify a credential. The web origin
  // here behaves like a real SPA host — 200 and the shell for every path,
  // including /login — so a check aimed at it cannot fail, which is exactly
  // what made the old behavior dangerous rather than merely wrong.
  it('sends credentials to the API origin, not the origin serving the pages', async () => {
    const webPaths: string[] = [];
    const { server: web, port: webPort } = await startHttpServer((req, res) => {
      webPaths.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><div id="app"></div>');
    });
    openServers.push(web);

    const apiPaths: string[] = [];
    const { server: api, port: apiPort } = await startHttpServer((req, res) => {
      apiPaths.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"token":"redacted"}');
    });
    openServers.push(api);

    const provider = new ModeBEnvironmentProvider({
      baseUrl: `http://127.0.0.1:${String(webPort)}/`,
      apiBaseUrl: `http://127.0.0.1:${String(apiPort)}`,
      attestation,
      credentials: { username: 'qa', password: 'qa-pass' },
    });
    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.authState).toMatchObject({ kind: 'credentialed', loginVerified: true });
    expect(apiPaths).toContain('/login');
    expect(webPaths).not.toContain('/login');
  });

  it('returns invalid_configuration, not a throw, for a malformed base_url', async () => {
    const provider = new ModeBEnvironmentProvider({ baseUrl: 'not a url', attestation });
    const result = await provider.provision();
    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).toBe('invalid_configuration');
    expect(result.readinessChecks).toEqual([]);
  });

  it('fails, rather than running signed out, when configured credentials match no login shape', async () => {
    // The silent downgrade this replaces: run dc3cc5d4 measured 98 example-math
    // capabilities as a logged-out visitor and reported the sign-in redirects
    // as the product's own blocks.
    const provider = new ModeBEnvironmentProvider({
      baseUrl: 'http://127.0.0.1:1/',
      attestation,
      unrecognizedCredentialNames: ['mailbox_api_key', 'login_request_path'],
    });
    const result = await provider.provision();
    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).toBe('invalid_configuration');
    // Names the offending keys, sorted, so the operator knows what to correct.
    expect(result.message).toContain('login_request_path, mailbox_api_key');
    expect(result.message).toContain('login_email');
    // Fails before any network check, like every other configuration refusal.
    expect(result.readinessChecks).toEqual([]);
  });

  it('stays anonymous, and does not fail, when no credential is configured at all', async () => {
    // A product that really is public must not be refused by the guard above.
    const provider = new ModeBEnvironmentProvider({
      baseUrl: 'http://127.0.0.1:1/',
      attestation,
      unrecognizedCredentialNames: [],
    });
    const result = await provider.provision();
    // Reaches the network checks (and fails there, against a dead port) rather
    // than being refused as a configuration error.
    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).not.toBe('invalid_configuration');
  });

  it('returns invalid_configuration for a missing/incomplete non-production attestation', async () => {
    const provider = new ModeBEnvironmentProvider({
      baseUrl: 'http://127.0.0.1:1/',
      attestation: { signedBy: '', signedAt: '', statement: '' },
    });
    const result = await provider.provision();
    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).toBe('invalid_configuration');
    expect(result.message).toContain('attestation');
  });

  it('rejects a production target without an explicit non-destructive-only policy', async () => {
    const provider = new ModeBEnvironmentProvider({
      // A dead loopback port, not a public host. This refusal is a
      // configuration one, so `parseConfig` returns before the first DNS
      // lookup and today no request is made either way — but that is a
      // property of another file's ordering, not of this test. Naming a real
      // internet host here makes the test depend on that ordering holding.
      baseUrl: 'http://127.0.0.1:1/',
      attestation,
      targetEnvironment: 'production',
      nonDestructiveOnly: false,
    });
    const result = await provider.provision();
    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).toBe('invalid_configuration');
    expect(result.message).toContain('non-destructive-only');
  });

  // The operator sets production_authorization to say this target may be acted
  // on, not merely looked at. Until it reached this check the flag was
  // consulted only when deciding whether a project could name a production URL
  // at all, so an authorized target still ran read-only and every capability
  // behind a POST, PATCH or DELETE came back blocked — 21 of 65 in run
  // 923aa872. A refusal here is not a safe default; it is the run failing to
  // test the product it was pointed at.
  it('lets an authorized production target run with mutating methods', async () => {
    const provider = new ModeBEnvironmentProvider({
      // Nothing is listening on port 1, so the readiness checks fail on a
      // refused TCP connection, locally and immediately. This used to be
      // `https://example.com/`, which made a unit test dial the public
      // internet and spend ~2.4s of a 5s timeout doing it — a pass that
      // depended on network latency rather than on the code (#342).
      baseUrl: 'http://127.0.0.1:1/',
      attestation,
      targetEnvironment: 'production',
      nonDestructiveOnly: false,
      productionAuthorized: true,
    });
    const result = await provider.provision();
    // Anything but a *configuration* refusal: nothing answers on this port, so
    // provisioning still fails downstream — the assertion is that it is no
    // longer rejected before a single request is made.
    if (result.status === 'provisioning_failed') {
      expect(result.reason).not.toBe('invalid_configuration');
    }
  });

  // Accepting the flag here is only half of it: the flag has to survive onto
  // the provisioned environment, because this is not the only gate that keys
  // on it. `phases/testing.ts` has its own, and while `productionAuthorized`
  // was consumed here and dropped, that gate saw `nonDestructiveOnly: false`
  // on an authorized target and blocked all 49 of its capabilities. The test
  // above passes either way — it asserts on a *refusal* that never happens —
  // so this one asserts on the value that actually crosses the seam.
  it('carries production_authorization onto the provisioned environment', async () => {
    const { server, port } = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    openServers.push(server);

    const provider = new ModeBEnvironmentProvider({
      baseUrl: `http://127.0.0.1:${String(port)}/`,
      attestation,
      targetEnvironment: 'production',
      nonDestructiveOnly: false,
      productionAuthorized: true,
    });
    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.productionAuthorized).toBe(true);
    expect(result.nonDestructiveOnly).toBe(false);
    expect(result.targetEnvironment).toBe('production');
  });

  // The default matters as much as the pass-through: an unauthorized target
  // must not acquire authorization by omission.
  it('defaults production_authorization to false when the project did not set it', async () => {
    const { server, port } = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    openServers.push(server);

    const provider = new ModeBEnvironmentProvider({ baseUrl: `http://127.0.0.1:${String(port)}/`, attestation });
    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.productionAuthorized).toBe(false);
  });
});

describe('ModeBEnvironmentProvider.provision — acceptance criterion 3 (120s timebox)', () => {
  const config: Pick<ModeBProviderConfig, 'attestation'> = { attestation };

  it('cuts off and reports provisioning_timeout when the target never responds, well inside the real 120s default', async () => {
    const { server, port } = await startHttpServer(() => {
      /* accept the connection, never respond */
    });
    openServers.push(server);

    const startedAt = Date.now();
    const provider = new ModeBEnvironmentProvider({
      ...config,
      baseUrl: `http://127.0.0.1:${String(port)}/`,
      timeoutMs: 100,
    });
    const result = await provider.provision();
    const elapsedMs = Date.now() - startedAt;

    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).toBe('provisioning_timeout');
    expect(result.message).toContain('100ms');
    // Which check ran the clock out. Without this the message is a bare
    // clock, and "the target never answered" is indistinguishable from "the
    // login never completed" — two failures with nothing in common to act on.
    expect(result.message).toContain('HTTP');
    // Proves the cutoff actually fired instead of the test happening to
    // finish fast — the un-cut-off default (DEFAULT_TIMEOUT_MS) is 120_000ms.
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it('DEFAULT_TIMEOUT_MS is exactly 120 seconds (acceptance criterion 3)', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(120_000);
  });

  it('applies DEFAULT_TIMEOUT_MS when timeoutMs is not supplied — proven via a fast connection-refused failure, not by waiting 120s out', async () => {
    const provider = new ModeBEnvironmentProvider({ baseUrl: 'http://127.0.0.1:1/', attestation });
    const result = await provider.provision();
    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).toBe('tcp_unreachable');
  });
});

describe('ModeBEnvironmentProvider.teardown', () => {
  it('resolves without throwing (Mode B never executes the target, so there is nothing to tear down)', async () => {
    const provider = new ModeBEnvironmentProvider({ baseUrl: 'http://127.0.0.1:1/', attestation });
    await expect(provider.teardown()).resolves.toBeUndefined();
  });
});

/**
 * Passwordless login, end to end through the provider.
 *
 * A growing number of products have no password to store — example-math's entire
 * backend contains the word zero times outside tests; its login is an emailed
 * link. Before this, such a product's authenticated surface was unreachable in
 * principle, and the run could only report every capability behind it as
 * blocked.
 */
describe('ModeBEnvironmentProvider.provision — passwordless (magic-link) credentials', () => {
  function mailboxYielding(link: string): MailboxReader {
    return {
      messagesTo: () =>
        Promise.resolve([{ receivedAt: new Date(), to: 'qa@inbox.test', subject: 'Sign in', bodyText: `Sign in: ${link}` }]),
    };
  }

  const credentials = { kind: 'magic_link' as const, email: 'qa@inbox.test' };

  it('completes the login and exposes a session carrying the issued token', async () => {
    const webPaths: string[] = [];
    const { server: web, port: webPort } = await startHttpServer((req, res) => {
      webPaths.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><div id="app"></div>');
    });
    openServers.push(web);

    const apiPaths: string[] = [];
    const { server: api, port: apiPort } = await startHttpServer((req, res) => {
      apiPaths.push(req.url ?? '');
      if (req.url === '/auth/verify') {
        res
          .writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'refresh_token=r1; Path=/auth; HttpOnly' })
          .end(JSON.stringify({ accessToken: 'issued-session-token', coupleId: 'c1' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
    });
    openServers.push(api);

    const provider = new ModeBEnvironmentProvider(
      {
        baseUrl: `http://127.0.0.1:${String(webPort)}/`,
        apiBaseUrl: `http://127.0.0.1:${String(apiPort)}`,
        attestation,
        credentials,
      },
      { mailbox: mailboxYielding(`http://127.0.0.1:${String(webPort)}/auth/verify?token=magic-abc`) },
    );
    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.authState).toMatchObject({ kind: 'credentialed', loginVerified: true });

    // The whole point: a token the tool layer can actually send.
    const session = provider.session();
    expect(session).toBeDefined();
    expect(await session?.authorization(new AbortController().signal)).toBe('Bearer issued-session-token');

    // Auth traffic went to the API origin, never the SPA host that answers
    // every path with 200 and the shell.
    expect(apiPaths).toContain('/auth/request-link');
    expect(apiPaths).toContain('/auth/verify');
    expect(webPaths).not.toContain('/auth/verify');

    // And the browser's half of that session is reachable, so the testing
    // phase can seed a Chromium that is signed in rather than one that boots
    // the app and renders the logon screen. A bearer token alone does not do
    // it: the app never reads one off a header the run added.
    const cookies = provider.sessionCookies();
    expect(cookies.map((c) => c.name)).toContain('refresh_token');
    expect(cookies.find((c) => c.name === 'refresh_token')?.value).toBe('r1');

    // Still not in the serialized environment — it is a credential, and
    // `TargetEnv` goes into the hand-off and the report.
    expect(JSON.stringify(result)).not.toContain('refresh_token=r1');
  });

  it('reports no session cookies for a login that never completed', async () => {
    const { server, port } = await startHttpServer((_req, res) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}'),
    );
    openServers.push(server);

    const provider = new ModeBEnvironmentProvider(
      { baseUrl: `http://127.0.0.1:${String(port)}/`, attestation, credentials, timeoutMs: 300 },
      { mailbox: { messagesTo: () => Promise.resolve([]) } },
    );
    await provider.provision();

    expect(provider.sessionCookies()).toEqual([]);
  });

  /**
   * `TargetEnv` is serialized into the hand-off and the report, and
   * `ResolvedAuthState` promises never to carry a raw credential. Keeping the
   * session on the provider is what makes that promise true while still
   * letting the tool layer authenticate.
   */
  it('keeps the token out of the serialized target environment', async () => {
    const { server, port } = await startHttpServer((req, res) => {
      if (req.url === '/auth/verify') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ accessToken: 'issued-session-token' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
    });
    openServers.push(server);

    const provider = new ModeBEnvironmentProvider(
      { baseUrl: `http://127.0.0.1:${String(port)}/`, attestation, credentials },
      { mailbox: mailboxYielding(`http://127.0.0.1:${String(port)}/auth/verify?token=magic-abc`) },
    );
    const result = await provider.provision();
    expect(JSON.stringify(result)).not.toContain('issued-session-token');
  });

  /** A run asked to authenticate that cannot must say so, not quietly test as anonymous. */
  it('reports invalid_configuration when no mailbox is available to read the link from', async () => {
    const { server, port } = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    openServers.push(server);

    const provider = new ModeBEnvironmentProvider({ baseUrl: `http://127.0.0.1:${String(port)}/`, attestation, credentials });
    const result = await provider.provision();

    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).toBe('invalid_configuration');
    expect(result.message).toContain('mailbox');
  });

  /**
   * Not `credentialed`, and not `anonymous` either. The run continues across
   * whatever the product serves without a session, and says so in a state of
   * its own — see `ResolvedAuthState.kind` and `sessionUnavailableReason`.
   */
  it('proceeds signed out rather than credentialed when the link never arrives', async () => {
    const { server, port } = await startHttpServer((_req, res) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}'),
    );
    openServers.push(server);

    const provider = new ModeBEnvironmentProvider(
      { baseUrl: `http://127.0.0.1:${String(port)}/`, attestation, credentials, timeoutMs: 300 },
      { mailbox: { messagesTo: () => Promise.resolve([]) } },
    );
    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.authState.kind).toBe('login_failed');
    expect(result.authState.loginVerified).toBe(false);
    // Nothing may present itself as a session the run does not hold.
    expect(provider.session()).toBeUndefined();
  });

  /**
   * The arithmetic that made the diagnosis unreachable, pinned as arithmetic.
   *
   * `acquireMagicLinkSession`'s own default budget is the whole provisioning
   * timebox, and provisioning starts its mail wait *after* the DNS, TCP and
   * HTTP checks have already spent some of that timebox. So the default can
   * never win the race, and a reserve larger than a poll interval is what
   * makes the inner deadline the one that fires.
   */
  it('reserves enough of the provisioning timebox for the mail wait to fail as itself', () => {
    expect(DEFAULT_MAIL_TIMEOUT_MS).toBeGreaterThanOrEqual(DEFAULT_TIMEOUT_MS);
    expect(MAGIC_LINK_MAIL_RESERVE_MS).toBeGreaterThan(DEFAULT_POLL_INTERVAL_MS);
    expect(MAGIC_LINK_MAIL_RESERVE_MS).toBeLessThan(DEFAULT_TIMEOUT_MS);
  });

  /**
   * The regression itself, at a budget big enough that the reserve leaves a
   * real mail wait behind: offermettle's runs on 2026-09-06 spent 120.01s
   * here and reported `provisioning_timeout: Provisioning did not complete
   * within the 120000ms timebox`, so every one of its 54 capabilities was
   * blocked with a reason that names a clock. The sentence below is the one
   * the operator needed, and it was already written — it just could not
   * escape the enclosing deadline.
   */
  it('says the mail never arrived, not that provisioning ran out of time', async () => {
    const { server, port } = await startHttpServer((_req, res) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}'),
    );
    openServers.push(server);

    let polls = 0;
    const startedAt = Date.now();
    const provider = new ModeBEnvironmentProvider(
      {
        baseUrl: `http://127.0.0.1:${String(port)}/`,
        attestation,
        credentials,
        // Leaves roughly 400ms of mail wait once the reserve is taken off,
        // so the inner deadline is the one that fires and the assertion on
        // elapsed time below can tell which one did.
        timeoutMs: MAGIC_LINK_MAIL_RESERVE_MS + 400,
      },
      {
        mailbox: {
          messagesTo: () => {
            polls += 1;
            return Promise.resolve([]);
          },
        },
      },
    );
    const result = await provider.provision();
    const elapsedMs = Date.now() - startedAt;

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.authState.kind).toBe('login_failed');
    // The three things an operator can actually check. They used to be
    // unreachable behind a bare `provisioning_timeout`; they now ride on the
    // auth state, which is what every gated capability's blocked_reason
    // quotes.
    const detail = result.authState.detail ?? '';
    expect(detail).toContain('did not send it');
    expect(detail).toContain('a different address');
    expect(detail).toContain('tokenParam');
    // It really did wait and poll, rather than short-circuiting.
    expect(polls).toBeGreaterThan(0);
    // And it stopped at the inner deadline, well before the outer one.
    expect(elapsedMs).toBeLessThan(MAGIC_LINK_MAIL_RESERVE_MS);

    // The failed check is on the record too, so a reader of the readiness
    // table sees it and not just the auth state.
    const loginSmoke = result.readinessChecks.find((c) => c.kind === 'login_smoke');
    expect(loginSmoke?.ok).toBe(false);
    expect(loginSmoke?.detail).toContain('mailbox polls');
  });

  it('rejects magic-link credentials with an empty email instead of requesting a link for nobody', async () => {
    const provider = new ModeBEnvironmentProvider(
      { baseUrl: 'http://127.0.0.1:1/', attestation, credentials: { kind: 'magic_link', email: '  ' } },
      { mailbox: mailboxYielding('https://app.test/v?token=x') },
    );
    const result = await provider.provision();
    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    expect(result.reason).toBe('invalid_configuration');
  });
});

// ---------------------------------------------------------------------------
// ADR 0044 — a product with no login mints its own identity
// ---------------------------------------------------------------------------

describe('ModeBEnvironmentProvider.provision — self-provisioned identity (ADR 0044)', () => {
  const IDENTITY: readonly StoredOriginState[] = [
    { origin: 'http://app.example', localStorage: [{ name: 'device.sk', value: 'secret-private-key' }] },
  ];

  async function reachableTarget(): Promise<string> {
    const { server, port } = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    openServers.push(server);
    return `http://127.0.0.1:${String(port)}/`;
  }

  it('resolves a self_provisioned auth state and holds the identity the client minted', async () => {
    const baseUrl = await reachableTarget();
    const provider = new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned' } },
      { identityMintCheck: () => Promise.resolve({ ok: true, detail: 'minted', originState: IDENTITY }) },
    );

    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.authState.kind).toBe('self_provisioned');
    expect(result.authState.loginVerified).toBe(true);
    expect(result.readinessChecks.map((c) => c.kind)).toEqual(['dns', 'tcp', 'http', 'identity_mint']);
    expect(provider.identityState()).toEqual(IDENTITY);
  });

  // The whole point of the third auth state. `anonymous` says nothing was
  // supplied, so a rejection from the product is expected; `self_provisioned`
  // says the run holds an identity, so a rejection is a finding. Collapsing
  // them made a no-login product's every authenticated call fail as a D1
  // defect against a product that was working.
  it('is not anonymous — the two states say opposite things about the run', async () => {
    const baseUrl = await reachableTarget();
    const withIdentity = await new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned' } },
      { identityMintCheck: () => Promise.resolve({ ok: true, detail: 'minted', originState: IDENTITY }) },
    ).provision();
    const withoutCredentials = await new ModeBEnvironmentProvider({ baseUrl, attestation }).provision();

    if (withIdentity.status !== 'ready' || withoutCredentials.status !== 'ready') throw new Error('unreachable');
    expect(withIdentity.authState.kind).not.toBe(withoutCredentials.authState.kind);
    expect(withoutCredentials.authState).toEqual({ kind: 'anonymous', loginVerified: false });
  });

  it('fails with identity_not_minted — not login_smoke_failed — when the client minted nothing', async () => {
    const baseUrl = await reachableTarget();
    const provider = new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned', identityKeys: ['device.sk'] } },
      { identityMintCheck: () => Promise.resolve({ ok: false, detail: 'missing device.sk', originState: [] }) },
    );

    const result = await provider.provision();

    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    // The reason decides where the operator looks. `login_smoke_failed` would
    // send them hunting for a wrong password on a product that has none.
    expect(result.reason).toBe('identity_not_minted');
    expect(result.message).toContain('missing device.sk');
    expect(provider.identityState()).toEqual([]);
  });

  it('fails with identity_not_portable when the identity does not survive a second browser', async () => {
    const baseUrl = await reachableTarget();
    const provider = new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned', identityKeys: ['example-app.identity.*'] } },
      {
        identityMintCheck: () =>
          Promise.resolve({
            // The mint itself succeeded. That is the trap: this is exactly the
            // state that scored example-app 0/F, because provisioning stopped here.
            ok: true,
            detail: 'carries the identity key(s) example-app.identity.*',
            originState: [],
            handoff: { portable: false, detail: 'the app raised OperationError', durationMs: 40 },
          }),
      },
    );

    const result = await provider.provision();

    expect(result.status).toBe('provisioning_failed');
    if (result.status !== 'provisioning_failed') throw new Error('unreachable');
    // Not `identity_not_minted`: one sends the operator to the onboarding path
    // for a problem that is not there, and the other says the platform cannot
    // hold this product's identity — which is ours, not theirs.
    expect(result.reason).toBe('identity_not_portable');
    expect(result.message).toContain('OperationError');
    // Both rows, in order, so the table shows which half failed.
    expect(result.readinessChecks.map((check) => `${check.kind}:${String(check.ok)}`)).toEqual([
      'dns:true',
      'tcp:true',
      'http:true',
      'identity_mint:true',
      'identity_handoff:false',
    ]);
  });

  it('relocates the run instead of failing when the check kept the browser open', async () => {
    // The same disproven hand-off as the test above, with one difference: the
    // check held its browser rather than closing it. That changes the answer
    // from "this product cannot be tested" to "this product is tested in that
    // browser" — the identity is never carried, so there is nothing left for
    // the hand-off to break.
    const baseUrl = await reachableTarget();
    const closes = { count: 0 };
    const retained = {
      browser: {},
      context: { marker: 'minted here' },
      prepared: false,
      close: () => {
        closes.count += 1;
        return Promise.resolve();
      },
    };
    const provider = new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned', identityKeys: ['example-app.identity.*'] } },
      {
        identityMintCheck: () =>
          Promise.resolve({
            ok: true,
            detail: 'carries the identity key(s) example-app.identity.*',
            originState: IDENTITY,
            handoff: { portable: false, detail: 'the app raised OperationError', durationMs: 40 },
            retained: retained as never,
          }),
      },
    );

    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.authState.kind).toBe('self_provisioned');
    expect(provider.identityBrowser()).toBe(retained);
    // Held, not closed — provisioning hands it to the testing phase.
    expect(closes.count).toBe(0);
    // The snapshot is still carried. It is real, it is simply not sufficient
    // alone: the redaction set needs these values, and the reach partition
    // needs their origins to know which capabilities the identity covers.
    // Withholding them would silently widen the run instead of narrowing it.
    expect(provider.identityState()).toEqual(IDENTITY);
  });

  it('does not report a red hand-off row for a provision it went on to complete', async () => {
    const baseUrl = await reachableTarget();
    const provider = new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned' } },
      {
        identityMintCheck: () =>
          Promise.resolve({
            ok: true,
            detail: 'minted',
            originState: IDENTITY,
            handoff: { portable: false, detail: 'the app raised OperationError', durationMs: 40 },
            retained: { browser: {}, context: {}, prepared: false, close: () => Promise.resolve() } as never,
          }),
      },
    );

    const result = await provider.provision();

    if (result.status !== 'ready') throw new Error('unreachable');
    const handoff = result.readinessChecks.find((check) => check.kind === 'identity_handoff');
    // Nothing is wrong with this target, and a red row beside a green provision
    // reads as though something were. What the operator needs from this row is
    // what the run decided to do about it.
    expect(handoff?.ok).toBe(true);
    expect(handoff?.detail).toContain('will not move it');
    // The rehearsal's own words survive, because they name the cause.
    expect(handoff?.detail).toContain('OperationError');
  });

  it('closes the retained browser on teardown, and stays closed on a second call', async () => {
    const baseUrl = await reachableTarget();
    const closes = { count: 0 };
    const provider = new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned' } },
      {
        identityMintCheck: () =>
          Promise.resolve({
            ok: true,
            detail: 'minted',
            originState: IDENTITY,
            handoff: { portable: false, detail: 'OperationError', durationMs: 40 },
            retained: {
              browser: {},
              context: {},
              prepared: false,
              close: () => {
                closes.count += 1;
                return Promise.resolve();
              },
            } as never,
          }),
      },
    );
    await provider.provision();

    await provider.teardown();
    await provider.teardown();

    // Nothing else can end this browser: the testing phase deliberately will
    // not, because a batch closing it would destroy the identity partway
    // through the run. Idempotent because `teardown()` promises to be.
    expect(closes.count).toBe(1);
    expect(provider.identityBrowser()).toBeUndefined();
  });

  it('does not fail a run because the browser would not close', async () => {
    const baseUrl = await reachableTarget();
    const provider = new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned' } },
      {
        identityMintCheck: () =>
          Promise.resolve({
            ok: true,
            detail: 'minted',
            originState: IDENTITY,
            handoff: { portable: false, detail: 'OperationError', durationMs: 40 },
            retained: {
              browser: {},
              context: {},
              prepared: false,
              close: () => Promise.reject(new Error('chromium is already gone')),
            } as never,
          }),
      },
    );
    await provider.provision();

    // A Chromium that has already died is the outcome this wanted, and a run
    // that produced findings must not fail on the way out over tidying up.
    await expect(provider.teardown()).resolves.toBeUndefined();
  });

  it('has no browser to hand over for an ordinary provision', async () => {
    const baseUrl = await reachableTarget();
    const provider = new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned' } },
      { identityMintCheck: () => Promise.resolve({ ok: true, detail: 'minted', originState: IDENTITY }) },
    );

    await provider.provision();

    // The overwhelming majority of runs. Holding a Chromium for the length of
    // each one costs a Chromium for the length of each one, and buys nothing
    // when the snapshot is the whole identity.
    expect(provider.identityBrowser()).toBeUndefined();
    await expect(provider.teardown()).resolves.toBeUndefined();
  });

  it('records the hand-off row on a provision that succeeded', async () => {
    const baseUrl = await reachableTarget();
    const provider = new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned' } },
      {
        identityMintCheck: () =>
          Promise.resolve({
            ok: true,
            detail: 'minted',
            originState: [{ origin: baseUrl, localStorage: [{ name: 'device.sk', value: 'k' }] }],
            handoff: { portable: true, detail: 'survived a second browser', durationMs: 40 },
          }),
      },
    );

    const result = await provider.provision();

    expect(result.status).toBe('ready');
    expect(result.readinessChecks.some((check) => check.kind === 'identity_handoff' && check.ok)).toBe(true);
    expect(provider.identityState()).toEqual([{ origin: baseUrl, localStorage: [{ name: 'device.sk', value: 'k' }] }]);
  });

  it('never holds an identity from a check that failed', async () => {
    const baseUrl = await reachableTarget();
    const provider = new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned' } },
      { identityMintCheck: () => Promise.resolve({ ok: false, detail: 'nothing stored', originState: IDENTITY }) },
    );

    await provider.provision();

    // Seeding later batches from a failed mint would leave every batch looking
    // configured while none of them was authenticated.
    expect(provider.identityState()).toEqual([]);
  });

  // The inversion that is easy to get wrong. Password and magic-link
  // credentials go to the API origin, because that is where the auth endpoint
  // is. An identity is minted by the app's own code, which only runs when the
  // page is served — so this one check goes to the web origin instead.
  it('mints against the web origin even when the API is served elsewhere', async () => {
    const baseUrl = await reachableTarget();
    const seen: string[] = [];
    const provider = new ModeBEnvironmentProvider(
      {
        baseUrl,
        apiBaseUrl: 'http://api.example',
        attestation,
        credentials: { kind: 'self_provisioned' },
      },
      {
        identityMintCheck: (url) => {
          seen.push(url);
          return Promise.resolve({ ok: true, detail: 'minted', originState: IDENTITY });
        },
      },
    );

    await provider.provision();

    expect(seen).toEqual([baseUrl]);
  });

  it('accepts a no-login product with no fields set — there is no secret to require', async () => {
    const baseUrl = await reachableTarget();
    const result = await new ModeBEnvironmentProvider(
      { baseUrl, attestation, credentials: { kind: 'self_provisioned' } },
      { identityMintCheck: () => Promise.resolve({ ok: true, detail: 'minted', originState: IDENTITY }) },
    ).provision();

    expect(result.status).toBe('ready');
  });
});

// ADR 0051 item 5. A product that is several services has several origins that
// can be down independently, and until this existed the run learned that from
// the first capability that needed one — as a finding about the product.
//
// The probe is per distinct origin, not per capability: five requests for
// Example's 155 capabilities, not 155.
describe('ModeBEnvironmentProvider.provision — readiness once per attested origin (ADR 0051)', () => {
  it('probes every attested origin and records a check for each', async () => {
    const main = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    const extra = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    openServers.push(main.server, extra.server);

    const provider = new ModeBEnvironmentProvider({
      baseUrl: `http://127.0.0.1:${String(main.port)}/`,
      allowedOrigins: [`http://127.0.0.1:${String(extra.port)}`],
      attestation,
    });
    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    const httpChecks = result.readinessChecks.filter((c) => c.kind === 'http');
    expect(httpChecks).toHaveLength(2);
    expect(httpChecks.every((c) => c.ok)).toBe(true);
    expect(httpChecks.map((c) => c.detail).join(' ')).toContain(String(extra.port));
  });

  // The property that decides whether this is worth having. A secondary origin
  // that is down must not fail the run: the rest of the product is still
  // testable, and turning one unreachable service into a total provisioning
  // failure would trade a wrong finding for no report at all.
  it('records an unreachable secondary origin without failing the run', async () => {
    const main = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    openServers.push(main.server);
    const dead = await unusedPort();

    const provider = new ModeBEnvironmentProvider({
      baseUrl: `http://127.0.0.1:${String(main.port)}/`,
      allowedOrigins: [`http://127.0.0.1:${String(dead)}`],
      attestation,
    });
    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    const failed = result.readinessChecks.filter((c) => c.kind === 'http' && !c.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.detail).toContain(String(dead));
  });

  // The base URL keeps its own semantics: it is the target, and a target that
  // is not answering is a provisioning failure, not a note.
  it('still fails the whole run when the base URL itself is unreachable', async () => {
    const dead = await unusedPort();
    const provider = new ModeBEnvironmentProvider({ baseUrl: `http://127.0.0.1:${String(dead)}/`, attestation });
    const result = await provider.provision();
    expect(result.status).toBe('provisioning_failed');
  });

  it('probes an origin once however many times it is listed', async () => {
    const main = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    const extra = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    openServers.push(main.server, extra.server);
    const extraUrl = `http://127.0.0.1:${String(extra.port)}`;

    const provider = new ModeBEnvironmentProvider({
      baseUrl: `http://127.0.0.1:${String(main.port)}/`,
      apiBaseUrl: extraUrl,
      // The same origin written three more ways: trailing slash, uppercase
      // scheme-host, and verbatim. One probe, not four.
      allowedOrigins: [extraUrl, `${extraUrl}/`, extraUrl.toUpperCase().replace('HTTP://', 'http://')],
      attestation,
    });
    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.readinessChecks.filter((c) => c.kind === 'http')).toHaveLength(2);
  });

  // The check is advisory, not a gate, and this is the case that decides it.
  // `checkHttp` wants 2xx/3xx on `/`, and a service origin that answers 404
  // there is completely ordinary — bootstrap.example.dev serves GET /v1/params
  // and very plausibly nothing at its root. If a failed check here ever starts
  // blocking that origin's capabilities, it recreates the exact false negative
  // ADR 0051 exists to remove, in a new place.
  it('records a secondary origin that 404s on its root without treating it as unusable', async () => {
    const main = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    const rootless = await startHttpServer((req, res) => {
      if (req.url === '/v1/params') {
        res.writeHead(200).end('{}');
        return;
      }
      res.writeHead(404).end();
    });
    openServers.push(main.server, rootless.server);
    const rootlessUrl = `http://127.0.0.1:${String(rootless.port)}`;

    const provider = new ModeBEnvironmentProvider({
      baseUrl: `http://127.0.0.1:${String(main.port)}/`,
      allowedOrigins: [rootlessUrl],
      attestation,
    });
    const result = await provider.provision();

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.allowedOrigins).toEqual([rootlessUrl]);
    const secondary = result.readinessChecks.filter((c) => c.kind === 'http' && c.detail.includes(String(rootless.port)));
    expect(secondary).toHaveLength(1);
    expect(secondary[0]?.ok).toBe(false);
  });

  it('probes only the base URL when nothing extra is attested, exactly as before', async () => {
    const { server, port } = await startHttpServer((_req, res) => res.writeHead(200).end('ok'));
    openServers.push(server);
    const provider = new ModeBEnvironmentProvider({ baseUrl: `http://127.0.0.1:${String(port)}/`, attestation });
    const result = await provider.provision();
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    expect(result.readinessChecks.map((c) => c.kind)).toEqual(['dns', 'tcp', 'http']);
  });
});
