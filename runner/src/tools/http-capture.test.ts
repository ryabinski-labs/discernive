import { describe, expect, it, vi } from 'vitest';
import { createHttpCaptureRuntime, resolveTargetUrl, CAPTURE_LIMIT, NON_DESTRUCTIVE_METHODS } from './http-capture.js';
import type { HttpCaptureConfig, HttpCaptureRuntime } from './http-capture.js';
import { EvidenceRecorder } from '../evidence/recorder.js';
import { TargetSessionStore } from './target-session.js';

const BASE = 'http://127.0.0.1:28080';

/**
 * These tests drive `HttpCaptureRuntime.run` directly. They used to reach
 * into the MCP server's `_registeredTools` to find the handler, because the
 * runtime was wrapped in one before the model could reach it; that wrapper
 * went with the Claude SDK, and the runtime is now what
 * `sdk/gemini/target-tools.ts` calls. Driving it directly is deliberate — the
 * properties under test here are refusals, and a test that went through a
 * live model session could not prove a request was never made.
 *
 * `ToolResult` is kept in the retired adapter's shape so the assertions below
 * read unchanged; `asToolResult` is the two-line translation that adapter used
 * to perform.
 */
type ToolResult = { content: { text: string }[]; isError?: boolean };

function createServer(config: HttpCaptureConfig): HttpCaptureRuntime | null {
  return createHttpCaptureRuntime(config);
}

function handlerFor(runtime: unknown): (args: Record<string, unknown>) => Promise<ToolResult> {
  if (runtime === null || runtime === undefined) throw new Error('http capture runtime was not created');
  const typed = runtime as HttpCaptureRuntime;
  return async (args) => {
    const outcome = await typed.run(args as unknown as Parameters<HttpCaptureRuntime['run']>[0]);
    return { content: [{ text: outcome.text }], ...(outcome.isError ? { isError: true } : {}) };
  };
}

function jsonResponse(body: string, status = 200) {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

describe('resolveTargetUrl', () => {
  it('resolves a path against the target', () => {
    expect(resolveTargetUrl(BASE, '/v1/orders?page=2')?.href).toBe(`${BASE}/v1/orders?page=2`);
  });

  it.each([
    'http://evil.example.com/steal',
    '//evil.example.com/steal',
    'https://127.0.0.1:28080/v1/orders',
    'file:///etc/passwd',
  ])('refuses anything that leaves the target origin: %s', (path) => {
    // The check is on the resolved result, not the input's spelling — an
    // absolute URL passed as a "path" replaces the base rather than extending
    // it, and protocol-relative and scheme changes each look different again.
    expect(resolveTargetUrl(BASE, path)).toBeNull();
  });

  it('reports an unusable base URL rather than throwing', () => {
    expect(resolveTargetUrl('not a url', '/x')).toBeNull();
  });

  // A product whose API is served from its own host was unreachable before
  // this: an SPA CDN answers any unknown path with 200 and the HTML shell, so
  // an API request aimed at the web origin succeeded with the wrong body and
  // the run could not tell "no such endpoint" from "wrong origin". Run
  // dd0d91df lost 44 api:* capabilities that way (issue #150).
  describe('with a separate API origin', () => {
    const API = 'https://api.example.test';

    it('admits an absolute URL onto the API origin', () => {
      expect(resolveTargetUrl([BASE, API], `${API}/health`)?.href).toBe(`${API}/health`);
    });

    it('still resolves a relative path against the web target, not the API', () => {
      expect(resolveTargetUrl([BASE, API], '/pricing')?.href).toBe(`${BASE}/pricing`);
    });

    it('keeps refusing every origin that is not on the list', () => {
      for (const path of [
        'http://evil.example.com/steal',
        '//evil.example.com/steal',
        'https://127.0.0.1:28080/v1/orders',
        'https://api.example.test.evil.com/health',
        'file:///etc/passwd',
      ]) {
        expect(resolveTargetUrl([BASE, API], path)).toBeNull()
      }
    })

    it('is a fixed allowlist, not a rule the model can widen by asking', () => {
      // The permitted set comes from validated project configuration; nothing
      // in the requested path can add to it.
      expect(resolveTargetUrl([BASE], `${API}/health`)).toBeNull()
    })

    it('ignores a malformed configured origin instead of failing the whole run', () => {
      expect(resolveTargetUrl(['not a url', BASE], '/pricing')?.href).toBe(`${BASE}/pricing`)
    })

    it('refuses everything when no configured origin is usable', () => {
      expect(resolveTargetUrl(['not a url', ''], '/pricing')).toBeNull()
    })
  })
})

// ADR 0051. Two origins was enough for a product whose API lives on its own
// host; it is not enough for a product that is several services. Example runs
// a web app, a mailbox, a discovery service, a relay and a blog on five
// origins, so run e315b7bb aimed three of them at the wrong host and reported
// the results as findings about the product.
//
// The list is still operator-attested and still fixed at construction. What
// changes is how many entries it may hold — never who decides them.
describe('createHttpCaptureRuntime — the attested origin allowlist (ADR 0051)', () => {
  const APP = 'https://app.example-app.test';
  const API = 'https://mbx.example-app.test';
  const BOOTSTRAP = 'https://bootstrap.example-app.test';

  function runtime(allowedOrigins?: readonly string[]): HttpCaptureRuntime {
    const created = createHttpCaptureRuntime({
      baseUrl: APP,
      apiBaseUrl: API,
      nonDestructiveOnly: false,
      recorder: new EvidenceRecorder([], () => new Date('2026-08-29T00:00:00.000Z')),
      fetchImpl: vi.fn().mockResolvedValue(jsonResponse('{"ok":true}')),
      ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
    });
    if (created === null) throw new Error('expected a runtime');
    return created;
  }

  it('admits an absolute URL onto a third attested origin', async () => {
    const result = await runtime([BOOTSTRAP]).run({ method: 'GET', path: `${BOOTSTRAP}/v1/params` });
    expect(result.text).not.toContain('does not resolve inside the target');
  });

  // The property that has to survive every widening of this list: a capability
  // may name an origin, but only the operator may authorize one. Nothing the
  // model puts in `path` can add to the set.
  it('refuses the same origin when the operator did not attest it', async () => {
    const result = await runtime().run({ method: 'GET', path: `${BOOTSTRAP}/v1/params` });
    expect(result.text).toContain('does not resolve inside the target');
  });

  it('still refuses a host that is not on the list however many entries it has', async () => {
    const withThree = runtime([BOOTSTRAP]);
    for (const path of ['http://evil.example-app.test/steal', 'https://bootstrap.example-app.test.evil.com/v1/params', 'file:///etc/passwd']) {
      const result = await withThree.run({ method: 'GET', path });
      expect(result.text, path).toContain('does not resolve inside the target');
    }
  });

  it('still resolves a relative path against the web target, not a newly attested origin', async () => {
    const result = await runtime([BOOTSTRAP]).run({ method: 'GET', path: '/pricing' });
    expect(result.text).not.toContain('does not resolve inside the target');
  });
});

describe('createHttpCaptureServer', () => {
  it('captures the real exchange and hands the model an id it did not choose', async () => {
    const recorder = new EvidenceRecorder([], () => new Date('2026-08-11T00:00:00.000Z'));
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"orders":[]}'));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder, fetchImpl });
    const call = handlerFor(server);

    const result = await call({ method: 'GET', path: '/v1/orders?page=2' });

    const [captured] = recorder.all();
    expect(captured).toBeDefined();
    expect(captured?.body).toContain('{"orders":[]}');
    expect(captured?.body).toContain('HTTP 200');
    expect(captured?.summary).toBe('GET /v1/orders?page=2 → 200');
    // The id is derived from the captured content, so the model cannot invent
    // one and cannot influence which bytes it names.
    expect(result.content[0]?.text).toContain(`evidence_id: ${captured?.evidence_id ?? ''}`);
  });

  /**
   * The artifact was already clean; the string handed back to the model was
   * not. The captured body is redacted on the way into the recorder, but the
   * preview was built from the raw response, so a token the target echoed —
   * or a session cookie `tools/target-session.ts` had just announced to
   * `knownSecrets` precisely so it would never land anywhere durable — went
   * straight back into the session, and the session transcript is what
   * `make record` commits as a fixture.
   */
  it('does not hand a known secret back to the model in the preview', async () => {
    const recorder = new EvidenceRecorder(['sess-abc123-the-real-cookie']);
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"token":"sess-abc123-the-real-cookie"}'));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder, fetchImpl });

    const result = await handlerFor(server)({ method: 'GET', path: '/v1/session' });

    expect(recorder.all()[0]?.body).not.toContain('sess-abc123-the-real-cookie');
    expect(result.content[0]?.text ?? '').not.toContain('sess-abc123-the-real-cookie');
    expect(result.content[0]?.text ?? '').toContain('[REDACTED]');
  });

  describe('records the call it performed', () => {
    it('records method, path, status and auth mode from the real exchange', async () => {
      const recorder = new EvidenceRecorder([]);
      const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"orders":[]}', 404));
      const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder, fetchImpl });

      await handlerFor(server)({ method: 'get', path: '/v1/orders?page=2' });

      // Method is the normalised one the runner actually sent, not the
      // lowercase string the model passed; status comes from the response.
      expect(recorder.all()[0]?.call).toEqual({
        method: 'GET',
        path: '/v1/orders?page=2',
        status: 404,
        authenticated: false,
      });
    });

    it('records the resolved path, so a model-supplied absolute URL cannot land in it', async () => {
      const recorder = new EvidenceRecorder([]);
      const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{}'));
      const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder, fetchImpl });

      await handlerFor(server)({ method: 'GET', path: `${BASE}/v1/orders` });

      expect(recorder.all()[0]?.call?.path).toBe('/v1/orders');
    });
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'refuses %s on a non-destructive target without issuing the request',
    async (method) => {
      const fetchImpl = vi.fn();
      const server = createServer({
        baseUrl: BASE,
        nonDestructiveOnly: true,
        recorder: new EvidenceRecorder(),
        fetchImpl,
      });

      const result = await call(server, { method, path: '/v1/orders' });

      // This is the guarantee the production gate needs. A prompt asking the
      // model not to mutate is not a guarantee; never making the call is.
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('non-destructive');
    },
  );

  it.each(NON_DESTRUCTIVE_METHODS)('still allows %s on a non-destructive target', async (method) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{}'));
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: true,
      recorder: new EvidenceRecorder(),
      fetchImpl,
    });

    const result = await call(server, { method, path: '/healthz' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.isError).toBeUndefined();
  });

  it('shows the model the response headers, not just the body', async () => {
    // Run 923aa872 reported api:platform:enforce-cors-and-body-limits blocked
    // because "response headers are not surfaced by the tool". They were being
    // recorded into the artifact and withheld from the model, so the run held
    // the proof and still scored the capability unobservable.
    const recorder = new EvidenceRecorder();
    const preflight = new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': 'https://app.example.com',
        'access-control-allow-methods': 'GET, POST',
        'access-control-allow-credentials': 'true',
      },
    });
    const fetchImpl = vi.fn().mockResolvedValue(preflight);
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: true, recorder, fetchImpl });

    const result = await call(server, { method: 'OPTIONS', path: '/v1/orders' });

    const text = result.content[0]?.text ?? '';
    expect(text).toContain('access-control-allow-origin: https://app.example.com');
    expect(text).toContain('access-control-allow-methods: GET, POST');
    expect(text).toContain('access-control-allow-credentials: true');
    // A preflight carries its entire contract in headers and nothing in the
    // body, so status-plus-body would have told the model exactly nothing.
    expect(text).toContain('HTTP 204');
  });

  it('sends no body on OPTIONS even when the model supplies one', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{}'));
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: true,
      recorder: new EvidenceRecorder(),
      fetchImpl,
    });

    await call(server, { method: 'OPTIONS', path: '/v1/orders', body: '{"nope":true}' });

    // OPTIONS is only in the non-destructive set because it is safe. Letting a
    // body ride along would make that classification a lie.
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: 'OPTIONS', body: undefined });
  });

  it('never reaches a host outside the target', async () => {
    const fetchImpl = vi.fn();
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: false,
      recorder: new EvidenceRecorder(),
      fetchImpl,
    });

    const result = await call(server, { method: 'GET', path: 'http://169.254.169.254/latest/meta-data/' });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
  });

  it('records nothing when the request itself fails', async () => {
    const recorder = new EvidenceRecorder();
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder, fetchImpl });

    const result = await call(server, { method: 'GET', path: '/v1/orders' });

    // An artifact describing our own client error is evidence about us, not
    // about the product under test.
    expect(recorder.all()).toEqual([]);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('ECONNREFUSED');
  });

  it('redacts an injected credential the target echoed back', async () => {
    const recorder = new EvidenceRecorder(['s3cr3t-api-key']);
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"error":"bad key s3cr3t-api-key"}', 401));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder, fetchImpl });

    await call(server, { method: 'GET', path: '/v1/orders' });

    const [captured] = recorder.all();
    expect(captured?.body).not.toContain('s3cr3t-api-key');
    expect(captured?.body).toContain('[REDACTED]');
  });

  it('exposes no tool at all when the target base URL is unusable', () => {
    // A tool that always errors teaches the model to stop using it and fall
    // back to Bash, which produces no evidence at all.
    expect(
      createServer({ baseUrl: '', nonDestructiveOnly: false, recorder: new EvidenceRecorder() }),
    ).toBeNull();
  });
});

function call(server: unknown, args: Record<string, unknown>) {
  return handlerFor(server)(args);
}

/**
 * Session propagation.
 *
 * Before this, `ResolvedAuthState` reached the run only as a sentence in the
 * prompt ("credentialed test account") while every request went out
 * unauthenticated. A credentialed run therefore behaved identically to an
 * anonymous one: each capability behind a login came back 401 and was reported
 * as a defect in the product rather than as an unreachable surface. Attaching
 * the session at the transport is what makes the auth state mean something.
 */
describe('http_request session propagation', () => {
  const API = 'https://api.example.test';

  function sessionStub(token: string): { authorization: () => Promise<string>; calls: number } {
    const stub = {
      calls: 0,
      authorization() {
        stub.calls += 1;
        return Promise.resolve(`Bearer ${token}`);
      },
    };
    return stub;
  }

  function headersOf(fetchImpl: ReturnType<typeof vi.fn>): Record<string, string> {
    const init = fetchImpl.mock.calls[0]?.[1] as RequestInit | undefined;
    return (init?.headers ?? {}) as Record<string, string>;
  }

  it('attaches the session to a request the model made no auth arrangements for', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"ok":true}'));
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: true,
      session: sessionStub('live-token'),
      recorder: new EvidenceRecorder([]),
      fetchImpl,
    });
    await handlerFor(server)({ method: 'GET', path: '/app/dashboard' });
    expect(headersOf(fetchImpl).authorization).toBe('Bearer live-token');
  });

  it('records that the call carried a session, without recording the credential', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"ok":true}'));
    const recorder = new EvidenceRecorder([]);
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: true,
      session: sessionStub('live-token'),
      recorder,
      fetchImpl,
    });
    await handlerFor(server)({ method: 'GET', path: '/app/dashboard' });

    const call = recorder.all()[0]?.call;
    expect(call?.authenticated).toBe(true);
    // The whole reason this field is a boolean: a reader needs to know a
    // session was required, and must not be handed the token that satisfied it.
    expect(JSON.stringify(call)).not.toContain('live-token');
  });

  it('records an explicitly anonymous call as unauthenticated', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"ok":true}', 401));
    const recorder = new EvidenceRecorder([]);
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: true,
      session: sessionStub('live-token'),
      recorder,
      fetchImpl,
    });
    await handlerFor(server)({ method: 'GET', path: '/app/dashboard', anonymous: true });

    // The distinction that makes an auth finding reproducible: this 401 is
    // what an anonymous caller sees, not a session that failed.
    expect(recorder.all()[0]?.call?.authenticated).toBe(false);
  });

  /**
   * Negative auth tests are real capabilities — "this endpoint rejects an
   * invalid token", "this endpoint refuses anonymous access". A tool that
   * overwrote the model's own header would make them impossible to exercise:
   * every such test would come back authenticated and pass for the wrong
   * reason.
   */
  it('leaves an Authorization the model set itself alone, whatever its casing', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"ok":true}'));
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: true,
      session: sessionStub('live-token'),
      recorder: new EvidenceRecorder([]),
      fetchImpl,
    });
    await handlerFor(server)({ method: 'GET', path: '/app/dashboard', headers: { Authorization: 'Bearer deliberately-invalid' } });
    const sent = headersOf(fetchImpl);
    expect(sent.Authorization).toBe('Bearer deliberately-invalid');
    expect(sent.authorization).toBeUndefined();
  });

  it('sends nothing extra when the run is anonymous', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"ok":true}'));
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: true,
      recorder: new EvidenceRecorder([]),
      fetchImpl,
    });
    await handlerFor(server)({ method: 'GET', path: '/app/dashboard' });
    expect(headersOf(fetchImpl).authorization).toBeUndefined();
  });

  it('authenticates a request onto the separate API origin too', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"ok":true}'));
    const server = createServer({
      baseUrl: BASE,
      apiBaseUrl: API,
      nonDestructiveOnly: true,
      session: sessionStub('live-token'),
      recorder: new EvidenceRecorder([]),
      fetchImpl,
    });
    await handlerFor(server)({ method: 'GET', path: `${API}/app/me` });
    expect(headersOf(fetchImpl).authorization).toBe('Bearer live-token');
  });

  /**
   * The token must never reach a host the model named. This is guaranteed
   * structurally — the header is attached only after `resolveTargetUrl` has
   * already proven the URL lands on a permitted origin — so a refused request
   * is refused before the session is ever consulted.
   */
  it('never consults the session for a request that leaves the target', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"ok":true}'));
    const session = sessionStub('live-token');
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: true,
      session,
      recorder: new EvidenceRecorder([]),
      fetchImpl,
    });
    const result = await handlerFor(server)({ method: 'GET', path: 'http://evil.example.com/steal' });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(session.calls).toBe(0);
  });

  /** A target that echoes the header back must not put a live credential in durable storage. */
  it('redacts the session token out of a stored artifact when the target echoes it', async () => {
    const recorder = new EvidenceRecorder(['live-token']);
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"seen":"Bearer live-token"}'));
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: true,
      session: sessionStub('live-token'),
      recorder,
      fetchImpl,
    });
    await handlerFor(server)({ method: 'GET', path: '/echo' });
    const artifacts = recorder.all();
    // Asserted non-empty first: `not.toContain` over an empty list passes for
    // the wrong reason, and would keep passing if capture broke entirely.
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.body).toContain('seen');
    expect(artifacts[0]?.body).not.toContain('live-token');
  });
});

/**
 * The run's session, carried across calls.
 *
 * Node's `fetch` has no cookie jar of its own, so before this a run could
 * `POST /login`, receive 200, and be anonymous on the next request — which
 * made every logged-in surface of a cookie-session product untestable while
 * every individual call reported success.
 */
describe('session cookies', () => {
  function serverWithStore(fetchImpl: typeof fetch, recorder = new EvidenceRecorder([])) {
    const store = new TargetSessionStore({ onCredential: (value) => recorder.addSecret(value) });
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: false,
      recorder,
      sessionStore: store,
      fetchImpl,
    });
    if (server === null) throw new Error('expected a capture server for a reachable target');
    return { call: handlerFor(server), store, recorder };
  }

  it('carries a cookie set by one request into the next', async () => {
    const sent: (Record<string, string> | undefined)[] = [];
    const fetchImpl = vi.fn((_url: unknown, init?: { headers?: Record<string, string> }) => {
      sent.push(init?.headers);
      return Promise.resolve(
        new Response('{}', { status: 200, headers: { 'set-cookie': 'sid=abc123; Path=/' } }),
      );
    });
    const { call } = serverWithStore(fetchImpl as unknown as typeof fetch);

    await call({ method: 'POST', path: '/login' });
    await call({ method: 'GET', path: '/notes' });

    expect(sent[0]?.cookie).toBeUndefined();
    expect(sent[1]?.cookie).toBe('sid=abc123');
  });

  it('sends no session at all when the request asks to be anonymous', async () => {
    // Without this the run cannot test authorization negatively, and the
    // re-recorded Gemini fixture shows exactly what that costs: two *critical*
    // findings that /api/profile needed no authentication, against an endpoint
    // that answers a genuinely anonymous caller with 401. The tool had signed
    // the request on the model's behalf and the model had no way to know.
    const sent: (Record<string, string> | undefined)[] = [];
    const fetchImpl = vi.fn((_url: unknown, init?: { headers?: Record<string, string> }) => {
      sent.push(init?.headers);
      return Promise.resolve(new Response('{}', { status: 200, headers: { 'set-cookie': 'sid=abc123; Path=/' } }));
    });
    const { call } = serverWithStore(fetchImpl as unknown as typeof fetch);

    await call({ method: 'POST', path: '/login' });
    await call({ method: 'GET', path: '/profile', anonymous: true });

    expect(sent[1]?.cookie).toBeUndefined();
  });

  it('tells the model whether the request it just made carried a session', async () => {
    // The tool adds the header itself, so it owes the model the disclosure.
    // A 200 means two different things depending on this line, and only one of
    // them is a finding.
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response('{}', { status: 200, headers: { 'set-cookie': 'sid=abc123; Path=/' } })),
    );
    const { call } = serverWithStore(fetchImpl);

    await call({ method: 'POST', path: '/login' });
    const authenticated = await call({ method: 'GET', path: '/profile' });
    const anonymous = await call({ method: 'GET', path: '/profile', anonymous: true });

    expect(authenticated.content[0]?.text).toContain("Sent WITH the run's session");
    expect(anonymous.content[0]?.text).toContain('Sent with NO session');
  });

  it('redacts the session cookie out of the exchange that established it', async () => {
    // The response that mints the session is the same response whose headers
    // this tool stores as evidence. If the value is not in the redaction set
    // *before* the artifact is written, a live credential lands in durable
    // storage — and an artifact is content-addressed and already cited by the
    // time anything could go back and fix it.
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { 'set-cookie': 'sid=live-session-value; Path=/' } })),
    );
    const { call, recorder } = serverWithStore(fetchImpl);

    await call({ method: 'POST', path: '/login' });

    const stored = recorder.all().map((item) => item.body).join('\n');
    expect(stored).not.toContain('live-session-value');
    expect(stored).toContain('[REDACTED]');
  });

  it('lets the model send its own Cookie header instead, so a forged session stays testable', async () => {
    const sent: (Record<string, string> | undefined)[] = [];
    const fetchImpl = vi.fn((_url: unknown, init?: { headers?: Record<string, string> }) => {
      sent.push(init?.headers);
      return Promise.resolve(new Response('{}', { status: 200, headers: { 'set-cookie': 'sid=real; Path=/' } }));
    });
    const { call } = serverWithStore(fetchImpl as unknown as typeof fetch);

    await call({ method: 'POST', path: '/login' });
    await call({ method: 'GET', path: '/notes', headers: { Cookie: 'sid=forged' } });

    expect(sent[1]?.Cookie).toBe('sid=forged');
    expect(sent[1]?.cookie).toBeUndefined();
  });

  it('does not attach a cookie to an origin it was not set for', async () => {
    const sent: (Record<string, string> | undefined)[] = [];
    const fetchImpl = vi.fn((_url: unknown, init?: { headers?: Record<string, string> }) => {
      sent.push(init?.headers);
      return Promise.resolve(new Response('{}', { status: 200, headers: { 'set-cookie': 'sid=abc; Path=/' } }));
    });
    const recorder = new EvidenceRecorder([]);
    const store = new TargetSessionStore();
    const server = createServer({
      baseUrl: BASE,
      apiBaseUrl: 'https://api.example.test',
      nonDestructiveOnly: false,
      recorder,
      sessionStore: store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const call = handlerFor(server);

    await call({ method: 'POST', path: '/login' });
    await call({ method: 'GET', path: 'https://api.example.test/health' });

    expect(sent[1]?.cookie).toBeUndefined();
  });
});

/**
 * A response body is only safe to store as text when decoding it lost nothing.
 *
 * The path these cover shipped a real corrupt artifact: a production run
 * fetched a wasm module and stored 327,565 bytes of which 28.8% were U+FFFD,
 * content-typed `application/wasm`. Because the digest is taken after the
 * decode, that artifact verified against itself — the corruption was
 * undetectable from the stored evidence alone, which is what makes it worth a
 * dedicated block rather than one assertion bolted onto an existing test.
 */
describe('binary response bodies', () => {
  /** Bytes that are not valid UTF-8: the wasm preamble, then a byte no continuation can follow. */
  const WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe, 0xc0, 0x80, 0x7f]);

  function binaryResponse(bytes: Buffer, contentType = 'application/wasm'): Response {
    return new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': contentType } });
  }

  async function capture(bytes: Buffer, contentType?: string, knownSecrets: string[] = []) {
    const recorder = new EvidenceRecorder(knownSecrets);
    const fetchImpl = vi.fn().mockResolvedValue(binaryResponse(bytes, contentType));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder, fetchImpl });
    const result = await handlerFor(server)({ method: 'GET', path: '/app.wasm' });
    return { recorder, result };
  }

  it('stores the bytes exactly, not a UTF-8 decode of them', async () => {
    const { recorder } = await capture(WASM);

    const body = recorder.all().find((item) => item.encoding === 'base64');
    expect(body).toBeDefined();
    expect(Buffer.from(body?.body ?? '', 'base64')).toEqual(WASM);
    // The property that actually failed in production. Asserted on the bytes
    // rather than on `encoding` so it still holds if the encoding changes.
    expect(Buffer.from(body?.body ?? '', 'base64').includes(Buffer.from('�', 'utf8'))).toBe(false);
    expect(body?.size_bytes).toBe(WASM.length);
    expect(body?.content_type).toBe('application/wasm');
  });

  it('keeps the exchange as a separate text artifact that cites the body', async () => {
    const { recorder } = await capture(WASM);

    const envelope = recorder.all().find((item) => item.encoding === 'utf8');
    const body = recorder.all().find((item) => item.encoding === 'base64');
    expect(envelope?.body).toContain('GET /app.wasm');
    // Header contracts (CORS, caching, content-encoding) are the reason the
    // envelope stays text rather than being folded into the binary artifact.
    expect(envelope?.body).toContain('content-type: application/wasm');
    expect(envelope?.body).toContain(`[binary body: application/wasm, ${String(WASM.length)} bytes]`);
    expect(envelope?.body).toContain(`[body evidence_id: ${String(body?.evidence_id)}]`);
  });

  it('trusts the round trip over the declared content type', async () => {
    // A server that labels binary as text is exactly the case a content-type
    // allowlist would wave through and destroy.
    const { recorder } = await capture(WASM, 'text/plain');

    expect(recorder.all().some((item) => item.encoding === 'base64')).toBe(true);
  });

  it('still stores a text body as one utf8 artifact', async () => {
    const recorder = new EvidenceRecorder([]);
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"orders":[]}'));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder, fetchImpl });

    await handlerFor(server)({ method: 'GET', path: '/v1/orders' });

    expect(recorder.all()).toHaveLength(1);
    expect(recorder.all()[0]?.encoding).toBe('utf8');
    expect(recorder.all()[0]?.body).toContain('{"orders":[]}');
  });

  it('stores multi-byte text unharmed rather than treating it as binary', async () => {
    // Valid UTF-8 round-trips, so it takes the text path however many bytes
    // per character it uses.
    const recorder = new EvidenceRecorder([]);
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse('{"name":"日本語 — café"}'));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder, fetchImpl });

    await handlerFor(server)({ method: 'GET', path: '/v1/orders' });

    expect(recorder.all()[0]?.encoding).toBe('utf8');
    expect(recorder.all()[0]?.body).toContain('日本語 — café');
  });

  it('withholds a binary body past the capture ceiling instead of truncating it', async () => {
    const huge = Buffer.concat([WASM, Buffer.alloc(CAPTURE_LIMIT, 0xff)]);
    const { recorder } = await capture(huge);

    // A truncated binary no longer verifies against the resource it claims to
    // be, so half of one is not half the evidence — it is a file that lies.
    expect(recorder.all().some((item) => item.encoding === 'base64')).toBe(false);
    const envelope = recorder.all()[0];
    expect(envelope?.body).toContain(`[binary body: application/wasm, ${String(huge.length)} bytes]`);
    expect(envelope?.body).toContain('[body not stored:');
    expect(envelope?.body).toContain('capture ceiling');
  });

  it('withholds a binary body carrying a known credential', async () => {
    const secret = 'sess-abc123-the-real-cookie';
    const carrying = Buffer.concat([WASM, Buffer.from(secret, 'utf8'), Buffer.from([0xff])]);
    const { recorder } = await capture(carrying, 'application/wasm', [secret]);

    // Binary bytes cannot be scrubbed without corrupting them, so the only
    // honest options are store-clean or do-not-store. The credential must not
    // reach durable storage by either route.
    expect(recorder.all().some((item) => item.encoding === 'base64')).toBe(false);
    expect(recorder.all().every((item) => !item.body.includes(secret))).toBe(true);
    expect(recorder.all()[0]?.body).toContain('[body not stored:');
  });

  it('shows the model the exchange rather than a wall of base64', async () => {
    const { result } = await capture(WASM);

    expect(result.content[0]?.text).toContain('[binary body: application/wasm');
    expect(result.content[0]?.text).not.toContain(WASM.toString('base64'));
  });
});

describe('capture ceiling', () => {
  it('measures the limit in bytes, as its own label claims', async () => {
    // `String.length` counts UTF-16 code units, so a body of multi-byte
    // characters was stored well past the ceiling while reporting it honoured
    // it. Three bytes per character: the string is under the limit in code
    // units and over it in bytes.
    const oversized = 'あ'.repeat(CAPTURE_LIMIT / 2);
    const recorder = new EvidenceRecorder([]);
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(JSON.stringify({ note: oversized })));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder, fetchImpl });

    await handlerFor(server)({ method: 'GET', path: '/v1/notes' });

    const stored = recorder.all()[0];
    expect(stored?.body).toContain(`[truncated at ${String(CAPTURE_LIMIT)} bytes of `);
    expect(Buffer.byteLength(stored?.body ?? '', 'utf8')).toBeLessThan(CAPTURE_LIMIT + 4096);
  });
});

// A response that refuses the run says nothing about the product, and the one
// reader who decides whether a capability passed is the model holding this
// tool result. Example disproved two findings of run e315b7bb that were both
// this: a High filed against a correct 429 with a Retry-After, and a Critical
// filed against a flow the run never authenticated its way into.
//
// The control plane demotes such a finding after the fact
// (backend/internal/runs/turned_away.go). Saying it here is what stops the
// finding being written at all — the turns spent inventing a mechanism for a
// failure that did not happen are the expensive half.
describe('a refusal is reported as a refusal', () => {
  function refusal(status: number, headers: Record<string, string> = {}) {
    return new Response('{"error":"slow down"}', { status, headers: { 'content-type': 'application/json', ...headers } });
  }

  it('names a 429 as the target throttling this run, and quotes its Retry-After', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(refusal(429, { 'retry-after': '30' }));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder: new EvidenceRecorder([]), fetchImpl });

    const text = (await handlerFor(server)({ method: 'GET', path: '/v1/params' })).content[0]?.text ?? '';

    expect(text).toContain('rate-limited');
    expect(text).toContain('Retry-After: 30');
    expect(text).toContain('BLOCKED:');
  });

  it('still names a 429 with no Retry-After', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(refusal(429));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder: new EvidenceRecorder([]), fetchImpl });

    const text = (await handlerFor(server)({ method: 'GET', path: '/v1/params' })).content[0]?.text ?? '';

    expect(text).toContain('rate-limited');
    expect(text).not.toContain('Retry-After: undefined');
  });

  it.each([401, 403])('names a %d on an unauthenticated call as this run carrying no session', async (status) => {
    const fetchImpl = vi.fn().mockResolvedValue(refusal(status));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder: new EvidenceRecorder([]), fetchImpl });

    const text = (await handlerFor(server)({ method: 'GET', path: '/v1/invites' })).content[0]?.text ?? '';

    expect(text).toContain('no session');
    expect(text).toContain('BLOCKED:');
  });

  // The opposite finding, and the one this must never discourage: a product
  // refusing an identity it issued itself is exactly what a customer pays to
  // hear about.
  it('says nothing of the kind about a 403 the run was authenticated for', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(refusal(403));
    const server = createServer({
      baseUrl: BASE,
      nonDestructiveOnly: false,
      recorder: new EvidenceRecorder([]),
      fetchImpl,
      session: { authorization: () => Promise.resolve('Bearer test-token') },
    });

    const text = (await handlerFor(server)({ method: 'GET', path: '/v1/invites' })).content[0]?.text ?? '';

    expect(text).not.toContain('BLOCKED:');
  });

  it('says nothing of the kind about a 500', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(refusal(500));
    const server = createServer({ baseUrl: BASE, nonDestructiveOnly: false, recorder: new EvidenceRecorder([]), fetchImpl });

    const text = (await handlerFor(server)({ method: 'GET', path: '/v1/notes' })).content[0]?.text ?? '';

    expect(text).not.toContain('BLOCKED:');
  });
});
