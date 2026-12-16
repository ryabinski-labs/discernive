import { describe, expect, it } from 'vitest';
import {
  acquireMagicLinkSession,
  buildMagicLinkRefresh,
  cookiePairsFrom,
  expiryFromJwt,
  extractAccessToken,
  extractTokenLinks,
  hostIsRelated,
  MagicLinkFailed,
} from './magic-link.js';
import type { MagicLinkCredentials } from './magic-link.js';
import type { MailboxMessage, MailboxReader } from './mailbox.js';
import { MailboxUnavailable } from './mailbox.js';

const CREDENTIALS: MagicLinkCredentials = { kind: 'magic_link', email: 'qa+run1@inbox.test' };
const API = 'https://api.example.test';
// The origin that serves the pages, and so the one the emailed link points at.
// A split-origin target is the common shape, and the flow has to be told both:
// api.example.test and app.example.test are siblings, not relatives, and the
// origin check will not infer one from the other.
const WEB = 'https://app.example.test';

/** A mailbox that yields the given batches in order, one per poll, then keeps returning the last. */
function scriptedMailbox(batches: readonly (readonly MailboxMessage[])[]): MailboxReader & { polls: number } {
  let polls = 0;
  const reader = {
    get polls() {
      return polls;
    },
    messagesTo(): Promise<readonly MailboxMessage[]> {
      const batch = batches[Math.min(polls, batches.length - 1)] ?? [];
      polls += 1;
      return Promise.resolve(batch);
    },
  };
  return reader;
}

function message(bodyText: string): MailboxMessage {
  return { receivedAt: new Date('2026-08-13T10:00:01.000Z'), to: CREDENTIALS.email, subject: 'Sign in', bodyText };
}

/** Routes by URL path so one stub can serve request-link and verify differently. */
function routedFetch(routes: Record<string, () => Response>): { fetchFn: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchFn = ((url: string | URL) => {
    const path = new URL(url.toString()).pathname;
    calls.push(path);
    const route = routes[path];
    if (route === undefined) {
      return Promise.resolve(new Response('not found', { status: 404 }));
    }
    return Promise.resolve(route());
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

const noSleep = (): Promise<void> => Promise.resolve();

/** A clock that jumps a minute per read, so a deadline is reached without waiting for one. */
function stepClock(): () => number {
  let t = 0;
  return () => {
    t += 60_000;
    return t;
  };
}

describe('extractTokenLinks', () => {
  it('pulls the token out of a link in a plain-text email, with its host', () => {
    const body = 'Hi,\n\nSign in: https://app.example.test/auth/verify?token=abc123\n\nThanks.';
    expect(extractTokenLinks(body)).toEqual([{ token: 'abc123', host: 'app.example.test' }]);
  });

  it('parses a link that ends a sentence or sits in angle brackets', () => {
    expect(extractTokenLinks('Go to <https://a.test/v?token=xyz>.')).toEqual([{ token: 'xyz', host: 'a.test' }]);
  });

  // A footer link with no token must not be mistaken for the login link, or a
  // run would "verify" an unsubscribe URL and report a session it never got.
  it('skips URLs that carry no token and keeps looking', () => {
    const body = 'Unsubscribe: https://a.test/unsub?id=9\nSign in: https://a.test/v?token=real';
    expect(extractTokenLinks(body)).toEqual([{ token: 'real', host: 'a.test' }]);
  });

  it('returns nothing when no link carries the parameter', () => {
    expect(extractTokenLinks('No links here. support@a.test')).toEqual([]);
  });

  it('honors a non-default parameter name', () => {
    expect(extractTokenLinks('https://a.test/v?code=c1', 'code')).toEqual([{ token: 'c1', host: 'a.test' }]);
  });

  // The shared-mailbox case: one retrieved message, two products' links.
  it('returns every token in the body so the caller can choose and the recorder can redact', () => {
    const body = 'https://app.nightlamp.app/auth/verify?token=other\nhttps://a.test/v?token=mine';
    expect(extractTokenLinks(body)).toEqual([
      { token: 'other', host: 'app.nightlamp.app' },
      { token: 'mine', host: 'a.test' },
    ]);
  });

  it('lowercases the host so a shouty link still matches', () => {
    expect(extractTokenLinks('https://APP.Example.TEST/v?token=t')[0]?.host).toBe('app.example.test');
  });
});

describe('hostIsRelated', () => {
  it('accepts the same host and either direction of sub-domain', () => {
    expect(hostIsRelated('foo.com', 'foo.com')).toBe(true);
    expect(hostIsRelated('app.foo.com', 'foo.com')).toBe(true);
    expect(hostIsRelated('foo.com', 'app.foo.com')).toBe(true);
  });

  // The dot is required on both sides, or a look-alike domain registered by
  // anyone would read as a relative of the target.
  it('rejects a look-alike that merely ends with the same characters', () => {
    expect(hostIsRelated('evil-foo.com', 'foo.com')).toBe(false);
    expect(hostIsRelated('foo.com.evil.net', 'foo.com')).toBe(false);
    expect(hostIsRelated('app.nightlamp.app', 'offermettle.com')).toBe(false);
  });
});

describe('extractAccessToken', () => {
  it('reads the common field spellings', () => {
    expect(extractAccessToken({ accessToken: 'a' })).toBe('a');
    expect(extractAccessToken({ access_token: 'b' })).toBe('b');
    expect(extractAccessToken({ token: 'c' })).toBe('c');
  });

  it('prefers a session field over a bare token field when both are present', () => {
    expect(extractAccessToken({ token: 'other', accessToken: 'session' })).toBe('session');
    expect(extractAccessToken({ token: 'other', session_token: 'session' })).toBe('session');
  });

  // The shape Discernive's own POST /auth/verify answers with. It was not in
  // the list, so a 200 carrying a usable session was rejected as unrecognizable
  // — and the token that bought it is single-use, so the retry is not free.
  it('reads the session-token spellings a product may answer with', () => {
    expect(extractAccessToken({ session_token: 's', user: { id: 'u1' } })).toBe('s');
    expect(extractAccessToken({ sessionToken: 's' })).toBe('s');
  });

  it('returns undefined for a payload with nothing token-shaped', () => {
    expect(extractAccessToken({ couple_id: 'x' })).toBeUndefined();
    expect(extractAccessToken(null)).toBeUndefined();
  });
});

describe('expiryFromJwt', () => {
  function jwt(claims: Record<string, unknown>): string {
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${encode({ alg: 'HS256' })}.${encode(claims)}.signature`;
  }

  // Without this, a product that states no lifetime looks immortal and its
  // session silently dies mid-run — example-math returns only the token, and its
  // 15-minute expiry is legible nowhere else.
  it('reads exp from an unverified token', () => {
    const exp = Math.floor(new Date('2026-08-13T10:15:00.000Z').getTime() / 1000);
    expect(expiryFromJwt(jwt({ exp }))?.toISOString()).toBe('2026-08-13T10:15:00.000Z');
  });

  it('returns undefined for an opaque (non-JWT) token', () => {
    expect(expiryFromJwt('opaque-session-id')).toBeUndefined();
  });

  it('returns undefined for a JWT with no exp claim', () => {
    expect(expiryFromJwt(jwt({ sub: 'u1' }))).toBeUndefined();
  });
});

describe('cookiePairsFrom', () => {
  it('keeps the name=value pair and drops response-only attributes', () => {
    expect(cookiePairsFrom(['refresh_token=r1; Path=/auth; HttpOnly; SameSite=Lax'])).toBe('refresh_token=r1');
  });

  it('joins multiple cookies so all of them are replayed', () => {
    expect(cookiePairsFrom(['a=1; Path=/', 'b=2; HttpOnly'])).toBe('a=1; b=2');
  });

  it('returns undefined when the product set none', () => {
    expect(cookiePairsFrom([])).toBeUndefined();
  });
});

describe('acquireMagicLinkSession', () => {
  const signal = new AbortController().signal;

  it('completes the request -> mail -> verify flow and returns the session', async () => {
    const { fetchFn, calls } = routedFetch({
      '/auth/request-link': () => new Response('{"status":"ok"}', { status: 200, headers: { 'content-type': 'application/json' } }),
      '/auth/verify': () =>
        new Response(JSON.stringify({ accessToken: 'session-token', coupleId: 'c1' }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'set-cookie': 'refresh_token=r1; Path=/auth; HttpOnly' },
        }),
    });
    const mailbox = scriptedMailbox([[], [message('Sign in: https://app.example.test/auth/verify?token=magic')]]);

    const session = await acquireMagicLinkSession({
      apiBaseUrl: API,
      webBaseUrl: WEB,
      credentials: CREDENTIALS,
      mailbox,
      signal,
      fetchFn,
      sleep: noSleep,
    });

    expect(session.token).toBe('session-token');
    expect(session.refreshCookie).toBe('refresh_token=r1');
    expect(calls).toEqual(['/auth/request-link', '/auth/verify']);
  });

  /**
   * The half of a login a browser can use.
   *
   * `refreshCookie` above is reduced to name=value for replaying on one
   * `fetch`, and a browser needs the attributes that reduction discards. Until
   * these were parsed too, a run signed in and its Chromium did not: an app
   * that keeps its access token in memory and renews it from an httpOnly
   * cookie reads no bearer off a header the run added, so a bare jar meant the
   * logon screen. offermettle's run 6d283fc0 provisioned as `credentialed` and
   * still blocked 27 dimension rows on being redirected to sign in.
   */
  it('also returns the verify cookies whole, for a browser to be seeded with', async () => {
    const { fetchFn } = routedFetch({
      '/auth/request-link': () => new Response('{"status":"ok"}', { status: 200, headers: { 'content-type': 'application/json' } }),
      '/auth/verify': () =>
        new Response(JSON.stringify({ accessToken: 'session-token' }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'set-cookie': 'refresh_token=r1; Path=/auth; HttpOnly; Secure; SameSite=Lax' },
        }),
    });
    const mailbox = scriptedMailbox([[message('Sign in: https://app.example.test/auth/verify?token=magic')]]);

    const session = await acquireMagicLinkSession({
      apiBaseUrl: API,
      webBaseUrl: WEB,
      credentials: CREDENTIALS,
      mailbox,
      signal,
      fetchFn,
      sleep: noSleep,
    });

    expect(session.sessionCookies).toHaveLength(1);
    const cookie = session.sessionCookies?.[0];
    expect(cookie?.name).toBe('refresh_token');
    expect(cookie?.value).toBe('r1');
    // The attributes `refreshCookie` throws away, which are exactly what
    // decides whether a browser sends the cookie back.
    expect(cookie?.path).toBe('/auth');
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.secure).toBe(true);
    expect(cookie?.sameSite).toBe('Lax');
    // Host-only, because the product set no Domain: pinned so a widening here
    // could never send this credential to a host that never issued it.
    expect(cookie?.hostOnly).toBe(true);
    expect(cookie?.domain).toBe(new URL(API).hostname);
  });

  it('reports no cookies rather than an empty one when the product set none', async () => {
    const { fetchFn } = routedFetch({
      '/auth/request-link': () => new Response('{"status":"ok"}', { status: 200, headers: { 'content-type': 'application/json' } }),
      '/auth/verify': () =>
        new Response(JSON.stringify({ accessToken: 'session-token' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const mailbox = scriptedMailbox([[message('Sign in: https://app.example.test/auth/verify?token=magic')]]);

    const session = await acquireMagicLinkSession({
      apiBaseUrl: API,
      webBaseUrl: WEB,
      credentials: CREDENTIALS,
      mailbox,
      signal,
      fetchFn,
      sleep: noSleep,
    });

    expect(session.sessionCookies).toBeUndefined();
  });

  /**
   * Run a3e579df, 2026-09-06. offermettle's request endpoint answered 200 and
   * sent nothing, because the configured address had no account there — a
   * magic-link endpoint answers 200 either way by design. Meanwhile Nightlamp's
   * login mail landed in the same shared inbox 31 seconds later, spelled the
   * same way (`https://<host>/auth/verify?token=...`), and the extractor took
   * it because it never looked at the host. The runner then POSTed Nightlamp's
   * live single-use token to offermettle.com, got 401, and declined every live
   * dimension as target_unreachable — 0 of 75 capabilities exercised, score
   * withheld.
   *
   * Two things are asserted, and the second matters more than the first: the
   * wrong token is not used, and it is not transmitted either. Sending another
   * product's credential to this target could not have succeeded, and would
   * hand that product's live session token to an unrelated origin.
   */
  it('never redeems a token from another product sharing the mailbox', async () => {
    const { fetchFn, calls } = routedFetch({
      '/auth/request-link': () => new Response('{"message":"If that address has an account, we sent a link."}', { status: 200 }),
      '/auth/verify': () => new Response('{"code":"invalid_token"}', { status: 401 }),
    });
    const mailbox = scriptedMailbox([[message('Click here to log in:\n\nhttps://app.nightlamp.app/auth/verify?token=FkAExfHaVR8')]]);

    await expect(
      acquireMagicLinkSession({
        apiBaseUrl: API,
        webBaseUrl: WEB,
        credentials: CREDENTIALS,
        mailbox,
        signal,
        fetchFn,
        sleep: noSleep,
        mailTimeoutMs: 10,
        now: stepClock(),
      }),
    ).rejects.toThrow(/none of it came from this target/);

    expect(calls).toEqual(['/auth/request-link']);
  });

  // The diagnostic is the deliverable here: a bare timeout sends an operator
  // looking at delivery, when the real answer is that the address is not
  // registered with the product and the mail that did arrive was somebody
  // else's.
  it('names the hosts it saw and the hosts it wanted', async () => {
    const { fetchFn } = routedFetch({ '/auth/request-link': () => new Response('{}', { status: 200 }) });
    const mailbox = scriptedMailbox([
      [
        message('https://app.nightlamp.app/auth/verify?token=a'),
        message('https://app.tempkey.io/auth/verify?token=b'),
      ],
    ]);

    await expect(
      acquireMagicLinkSession({
        apiBaseUrl: API,
        webBaseUrl: WEB,
        credentials: CREDENTIALS,
        mailbox,
        signal,
        fetchFn,
        sleep: noSleep,
        mailTimeoutMs: 10,
        now: stepClock(),
      }),
    ).rejects.toThrow(/app\.nightlamp\.app, app\.tempkey\.io.*expected api\.example\.test, app\.example\.test/s);
  });

  // A product whose links come from a host that is neither origin — a tracking
  // or transactional-mail domain — stays testable without reopening the hole.
  it('accepts a foreign host the operator named explicitly', async () => {
    const { fetchFn } = routedFetch({
      '/auth/request-link': () => new Response('{}', { status: 200 }),
      '/auth/verify': () => new Response('{"accessToken":"t"}', { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const mailbox = scriptedMailbox([[message('https://links.mailer.test/v?token=tracked')]]);

    const session = await acquireMagicLinkSession({
      apiBaseUrl: API,
      webBaseUrl: WEB,
      credentials: { ...CREDENTIALS, linkHosts: ['links.mailer.test'] },
      mailbox,
      signal,
      fetchFn,
      sleep: noSleep,
    });
    expect(session.token).toBe('t');
  });

  // A sub-domain of the configured origin is the same product, not a stranger.
  it('accepts a sub-domain of the target origin', async () => {
    const { fetchFn } = routedFetch({
      '/auth/request-link': () => new Response('{}', { status: 200 }),
      '/auth/verify': () => new Response('{"accessToken":"t"}', { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const mailbox = scriptedMailbox([[message('https://login.app.example.test/v?token=sub')]]);

    const session = await acquireMagicLinkSession({
      apiBaseUrl: API,
      webBaseUrl: WEB,
      credentials: CREDENTIALS,
      mailbox,
      signal,
      fetchFn,
      sleep: noSleep,
    });
    expect(session.token).toBe('t');
  });

  it('keeps polling until the mail lands rather than giving up on the first empty poll', async () => {
    const { fetchFn } = routedFetch({
      '/auth/request-link': () => new Response('{}', { status: 200 }),
      '/auth/verify': () => new Response('{"accessToken":"t"}', { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const mailbox = scriptedMailbox([[], [], [message('https://app.example.test/v?token=late')]]);
    const session = await acquireMagicLinkSession({ apiBaseUrl: API, webBaseUrl: WEB, credentials: CREDENTIALS, mailbox, signal, fetchFn, sleep: noSleep });
    expect(session.token).toBe('t');
    expect(mailbox.polls).toBe(3);
  });

  /**
   * The property this whole module is built around. A magic-link endpoint
   * answers 200 whether or not it sent anything — deliberately, so it does not
   * leak which addresses have accounts. A check that read that 200 as success
   * would report a verified login for an address the product has never heard
   * of, and every capability behind auth would then fail as a product defect.
   */
  it('does not treat the request step’s 200 as a login when no mail ever arrives', async () => {
    const { fetchFn } = routedFetch({
      '/auth/request-link': () => new Response('{"status":"ok"}', { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const mailbox = scriptedMailbox([[]]);
    let clock = 0;
    await expect(
      acquireMagicLinkSession({
        apiBaseUrl: API,
        webBaseUrl: WEB,
        credentials: CREDENTIALS,
        mailbox,
        signal,
        fetchFn,
        sleep: noSleep,
        now: () => (clock += 30_000),
        mailTimeoutMs: 60_000,
      }),
    ).rejects.toThrow(MagicLinkFailed);
  });

  // Same failure mode the login smoke check was fixed for: an SPA host answers
  // an unmatched path with 200 and HTML, which by status alone is
  // indistinguishable from a successful verification.
  it('refuses an HTML verify response instead of reading it as a session', async () => {
    const { fetchFn } = routedFetch({
      '/auth/request-link': () => new Response('{}', { status: 200 }),
      '/auth/verify': () => new Response('<!doctype html><div id=app></div>', { status: 200, headers: { 'content-type': 'text/html' } }),
    });
    const mailbox = scriptedMailbox([[message('https://app.example.test/v?token=magic')]]);
    await expect(
      acquireMagicLinkSession({ apiBaseUrl: API, webBaseUrl: WEB, credentials: CREDENTIALS, mailbox, signal, fetchFn, sleep: noSleep }),
    ).rejects.toThrow(/did not return JSON/);
  });

  it('fails with the field names it looked for when verify returns JSON with no session', async () => {
    const { fetchFn } = routedFetch({
      '/auth/request-link': () => new Response('{}', { status: 200 }),
      '/auth/verify': () => new Response('{"coupleId":"c1"}', { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const mailbox = scriptedMailbox([[message('https://app.example.test/v?token=magic')]]);
    await expect(
      acquireMagicLinkSession({ apiBaseUrl: API, webBaseUrl: WEB, credentials: CREDENTIALS, mailbox, signal, fetchFn, sleep: noSleep }),
    ).rejects.toThrow(/no recognizable session token/);
  });

  it('fails fast on a rejected mailbox key rather than polling out the timeout', async () => {
    const { fetchFn } = routedFetch({ '/auth/request-link': () => new Response('{}', { status: 200 }) });
    const mailbox: MailboxReader = {
      messagesTo: () => Promise.reject(new MailboxUnavailable('key rejected')),
    };
    await expect(
      acquireMagicLinkSession({ apiBaseUrl: API, webBaseUrl: WEB, credentials: CREDENTIALS, mailbox, signal, fetchFn, sleep: noSleep }),
    ).rejects.toThrow(/could not read the mailbox/);
  });

  it('fails on a non-2xx request step, naming the setting that fixes it', async () => {
    const { fetchFn } = routedFetch({ '/auth/request-link': () => new Response('nope', { status: 404 }) });
    const mailbox = scriptedMailbox([[]]);
    await expect(
      acquireMagicLinkSession({ apiBaseUrl: API, webBaseUrl: WEB, credentials: CREDENTIALS, mailbox, signal, fetchFn, sleep: noSleep }),
    ).rejects.toThrow(/requestPath/);
  });
});

describe('buildMagicLinkRefresh', () => {
  const signal = new AbortController().signal;

  it('returns undefined when the product issued no cookie, so the session is honestly non-renewable', () => {
    const { fetchFn } = routedFetch({});
    expect(buildMagicLinkRefresh({ apiBaseUrl: API, credentials: CREDENTIALS, refreshCookie: undefined, fetchFn })).toBeUndefined();
  });

  it('replays the cookie and returns the renewed token', async () => {
    let sentCookie: string | undefined;
    const fetchFn = ((_url: string, init?: RequestInit) => {
      sentCookie = (init?.headers as Record<string, string> | undefined)?.cookie;
      return Promise.resolve(new Response('{"accessToken":"renewed"}', { status: 200, headers: { 'content-type': 'application/json' } }));
    }) as unknown as typeof fetch;

    const refresh = buildMagicLinkRefresh({ apiBaseUrl: API, credentials: CREDENTIALS, refreshCookie: 'refresh_token=r1', fetchFn });
    const result = await refresh?.(signal);
    expect(result?.token).toBe('renewed');
    expect(sentCookie).toBe('refresh_token=r1');
  });

  it('throws when the refresh endpoint rejects the cookie', async () => {
    const fetchFn = (() => Promise.resolve(new Response('no', { status: 401 }))) as unknown as typeof fetch;
    const refresh = buildMagicLinkRefresh({ apiBaseUrl: API, credentials: CREDENTIALS, refreshCookie: 'refresh_token=r1', fetchFn });
    await expect(refresh?.(signal)).rejects.toThrow(MagicLinkFailed);
  });
});
