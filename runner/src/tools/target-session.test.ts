/**
 * Tests for the run's shared cookie jar.
 *
 * The bug this module exists to fix was not subtle and not theoretical: Node's
 * `fetch` has no cookie jar, so a run could `POST /login`, get a 200, and be
 * anonymous on the very next request. Everything here is about that — the jar
 * holds, replays, scopes, expires and hands over a session — plus the rule
 * that a captured cookie is a credential and gets announced before anything
 * stores the header carrying it.
 */
import { describe, expect, it } from 'vitest';

import { TargetSessionStore, parseSetCookie } from './target-session.js';

const TARGET = new URL('http://127.0.0.1:7101/api/v1/login');

function headersWith(...setCookie: string[]): Headers {
  const headers = new Headers();
  for (const value of setCookie) headers.append('set-cookie', value);
  return headers;
}

describe('parseSetCookie', () => {
  it('defaults the path to the directory of the request, not the request itself', () => {
    // RFC 6265 §5.1.4. Getting this wrong is invisible and expensive: the
    // cookie is stored, looks present, and is then withheld from every
    // endpoint except the login route that set it.
    const cookie = parseSetCookie('sid=abc', TARGET, 0);
    expect(cookie?.path).toBe('/api/v1');
  });

  it('ignores a Domain that is not the request host or a parent of it', () => {
    // A target must not be able to set a cookie for an unrelated host — this
    // jar is handed to a browser that would otherwise carry it there.
    const cookie = parseSetCookie('sid=abc; Domain=attacker.example.net', TARGET, 0);
    expect(cookie?.domain).toBe('127.0.0.1');
    expect(cookie?.hostOnly).toBe(true);
  });

  it('reads flags and lets Max-Age win over Expires', () => {
    const cookie = parseSetCookie(
      'sid=abc; Path=/; Secure; HttpOnly; SameSite=Strict; Expires=Thu, 01 Jan 2099 00:00:00 GMT; Max-Age=60',
      TARGET,
      1_000,
    );
    expect(cookie).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Strict', path: '/', expiresAtMs: 61_000 });
  });

  it('returns null for a line with no name=value pair', () => {
    // RFC 6265 §5.2 takes the *first* pair as the cookie whatever it is
    // called, so `Path=/; Secure` is a cookie named "Path" and not malformed.
    // Only a line with no usable pair at all is rejected.
    expect(parseSetCookie('Secure', TARGET, 0)).toBeNull();
    expect(parseSetCookie('=abc; Path=/', TARGET, 0)).toBeNull();
  });
});

describe('TargetSessionStore', () => {
  it('replays a captured cookie on the next request — the whole point', () => {
    const store = new TargetSessionStore();
    store.capture(headersWith('sid=abc123; Path=/'), TARGET);

    expect(store.cookieHeaderFor(new URL('http://127.0.0.1:7101/notes'))).toBe('sid=abc123');
  });

  it('captures every cookie when a response sets several', () => {
    // `headers.get('set-cookie')` joins them with ", " and a cookie value or an
    // Expires date can contain a comma, so a store that read that string would
    // mangle the pair — and the one it mangles is as likely to be the session
    // as the CSRF token.
    const store = new TargetSessionStore();
    store.capture(headersWith('sid=abc; Path=/', 'csrf=xyz; Path=/'), TARGET);

    expect(store.cookieHeaderFor(new URL('http://127.0.0.1:7101/notes'))).toContain('sid=abc');
    expect(store.cookieHeaderFor(new URL('http://127.0.0.1:7101/notes'))).toContain('csrf=xyz');
  });

  it('announces each cookie value once, so the redaction set covers it', () => {
    const announced: string[] = [];
    const store = new TargetSessionStore({ onCredential: (value) => announced.push(value) });

    store.capture(headersWith('sid=live-session-token; Path=/'), TARGET);
    store.capture(headersWith('sid=live-session-token; Path=/'), TARGET);

    expect(announced).toEqual(['live-session-token']);
  });

  it('withholds a cookie from a host it was not set for', () => {
    const store = new TargetSessionStore();
    store.capture(headersWith('sid=abc; Path=/'), TARGET);

    expect(store.cookieHeaderFor(new URL('http://cdn.example.net/asset.js'))).toBeUndefined();
  });

  it('withholds a Secure cookie over plain http', () => {
    const store = new TargetSessionStore();
    store.capture(headersWith('sid=abc; Path=/; Secure'), new URL('https://app.example.com/login'));

    expect(store.cookieHeaderFor(new URL('http://app.example.com/notes'))).toBeUndefined();
    expect(store.cookieHeaderFor(new URL('https://app.example.com/notes'))).toBe('sid=abc');
  });

  it('honours a path scope rather than sending everything everywhere', () => {
    const store = new TargetSessionStore();
    store.capture(headersWith('admin=1; Path=/admin'), TARGET);

    expect(store.cookieHeaderFor(new URL('http://127.0.0.1:7101/admin/users'))).toBe('admin=1');
    expect(store.cookieHeaderFor(new URL('http://127.0.0.1:7101/notes'))).toBeUndefined();
  });

  it('drops a cookie the target explicitly cleared', () => {
    // A logout the run performs on purpose has to actually de-authenticate it.
    // Otherwise the next capability is tested against a session the product
    // believes it ended, and passes for a reason that is not true.
    const store = new TargetSessionStore({ now: () => 1_000 });
    store.capture(headersWith('sid=abc; Path=/'), TARGET);
    store.capture(headersWith('sid=; Path=/; Max-Age=0'), TARGET);

    expect(store.cookieHeaderFor(new URL('http://127.0.0.1:7101/notes'))).toBeUndefined();
  });

  it('stops sending a cookie once it has expired', () => {
    let now = 1_000;
    const store = new TargetSessionStore({ now: () => now });
    store.capture(headersWith('sid=abc; Path=/; Max-Age=60'), TARGET);

    expect(store.cookieHeaderFor(new URL('http://127.0.0.1:7101/notes'))).toBe('sid=abc');
    now = 62_000;
    expect(store.cookieHeaderFor(new URL('http://127.0.0.1:7101/notes'))).toBeUndefined();
  });

  it('hands the browser its cookies in Playwright shape, with -1 for a session cookie', () => {
    const store = new TargetSessionStore();
    store.capture(headersWith('sid=abc; Path=/'), TARGET);

    expect(store.browserCookies()).toEqual([
      { name: 'sid', value: 'abc', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' },
    ]);
  });

  it('takes a browser-side login back so http_request inherits it', () => {
    // The original bug with the two clients swapped: the model fills the login
    // form in the page, and every subsequent http_request would be anonymous.
    const announced: string[] = [];
    const store = new TargetSessionStore({ onCredential: (value) => announced.push(value) });

    store.syncFromBrowser([
      { name: 'sid', value: 'from-the-page', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
    ]);

    expect(store.cookieHeaderFor(new URL('http://127.0.0.1:7101/notes'))).toBe('sid=from-the-page');
    expect(announced).toEqual(['from-the-page']);
  });

  it('forgets a cookie the browser no longer holds, rather than merging', () => {
    // A logout in the page is visible only as an absence. Merging kept the
    // dead session alive in the jar, and the next navigation pushed it back
    // into the browser — so the run could never observe a signed-out product.
    const store = new TargetSessionStore();
    store.capture(headersWith('sid=abc; Path=/'), TARGET);

    store.syncFromBrowser([]);

    expect(store.size).toBe(0);
    expect(store.cookieHeaderFor(new URL('http://127.0.0.1:7101/notes'))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Origin storage — ADR 0044
// ---------------------------------------------------------------------------

describe('TargetSessionStore origin storage', () => {
  const APP = 'https://app.example.dev';
  const identity = [{ origin: APP, localStorage: [{ name: 'device.sk', value: 'a-private-key' }] }];

  it('holds a seeded identity and hands it back for the next context', () => {
    const store = new TargetSessionStore();
    expect(store.hasOriginState).toBe(false);

    store.seedOriginState(identity);

    expect(store.hasOriginState).toBe(true);
    expect(store.originStates()).toEqual(identity);
  });

  // For an E2E-encrypted product the seeded value is literally a private key,
  // and the first screenshot of a page that reads it would write it into a
  // durable artifact. Announcing it here is what puts it in the redaction set
  // before any capture happens.
  it('announces every seeded value as a credential', () => {
    const announced: string[] = [];
    const store = new TargetSessionStore({ onCredential: (value) => announced.push(value) });

    store.seedOriginState(identity);

    expect(announced).toEqual(['a-private-key']);
  });

  it('announces a seeded value once, however often it is re-seeded', () => {
    const announced: string[] = [];
    const store = new TargetSessionStore({ onCredential: (value) => announced.push(value) });

    store.seedOriginState(identity);
    store.seedOriginState(identity);

    expect(announced).toEqual(['a-private-key']);
  });

  // Deliberately narrower than announcing all origin storage. The identity is
  // known to be a credential; a product's own client state is not, and
  // blanket-redacting it would leave every artifact unreadable while telling
  // no one anything.
  it('does not announce ordinary storage the app wrote during the batch', () => {
    const announced: string[] = [];
    const store = new TargetSessionStore({ onCredential: (value) => announced.push(value) });

    store.syncOriginStateFromBrowser([{ origin: APP, localStorage: [{ name: 'theme', value: 'dark' }] }]);

    expect(announced).toEqual([]);
  });

  it('replaces an origin wholesale, so a key the app cleared stays cleared', () => {
    const store = new TargetSessionStore();
    store.seedOriginState([
      { origin: APP, localStorage: [{ name: 'device.sk', value: 'a' }, { name: 'draft', value: 'unsent' }] },
    ]);

    store.syncOriginStateFromBrowser([{ origin: APP, localStorage: [{ name: 'device.sk', value: 'a' }] }]);

    // A merge would resurrect `draft` — the same defect merging cookies had,
    // where a logout the run performed on purpose was silently undone.
    expect(store.originStates()).toEqual([{ origin: APP, localStorage: [{ name: 'device.sk', value: 'a' }] }]);
  });

  it('leaves an origin the context never visited alone rather than dropping it', () => {
    const store = new TargetSessionStore();
    store.seedOriginState(identity);

    // A context reports only the origins it actually loaded, so absence here
    // means "not visited", never "cleared".
    store.syncOriginStateFromBrowser([{ origin: 'https://other.example', localStorage: [{ name: 'x', value: 'y' }] }]);

    expect(store.originStates()).toHaveLength(2);
    expect(store.originStates()).toContainEqual(identity[0]);
  });

  it('keeps origin storage and cookies independent', () => {
    const store = new TargetSessionStore();
    store.seedOriginState(identity);

    expect(store.size).toBe(0);
    expect(store.browserCookies()).toEqual([]);
    expect(store.hasOriginState).toBe(true);
  });
});

/**
 * The jar outliving the store that holds it.
 *
 * A store's life is one testing batch or one assessment phase; the session it
 * holds is the run's. Where those disagreed the run signed itself out at a
 * boundary it had no reason to — the assessment phase started with an empty
 * jar and photographed the login screen of every cookie-session product,
 * publishing one blocked score per capability with `Redirected to login
 * screen` as the reason (example-math 3050122550b5ff39df0792cfcc375010, 31 of
 * them). These are the two halves of carrying it across.
 */
describe('TargetSessionStore hand-off between phases', () => {
  const APP = new URL('https://app.example.test/dashboard');

  it('round-trips a jar without losing what the Playwright view would flatten', () => {
    const source = new TargetSessionStore();
    source.capture(
      headersWith(
        // Host-only, and a session cookie: exactly the two attributes
        // `browserCookies()` encodes by convention (no leading dot, `-1`).
        'sid=abc; Path=/; HttpOnly; Secure; SameSite=Strict',
        'tenant=acme; Domain=example.test; Path=/dashboard; Max-Age=3600',
      ),
      APP,
    );

    const carried = new TargetSessionStore();
    carried.seedCookies(source.cookieJar());

    expect(carried.cookieJar()).toEqual(source.cookieJar());
    expect(carried.cookieHeaderFor(APP)).toBe(source.cookieHeaderFor(APP));

    const sid = carried.cookieJar().find((cookie) => cookie.name === 'sid');
    expect(sid?.hostOnly).toBe(true);
    expect(sid?.expiresAtMs).toBeUndefined();
    const tenant = carried.cookieJar().find((cookie) => cookie.name === 'tenant');
    expect(tenant?.hostOnly).toBe(false);
    expect(tenant?.domain).toBe('example.test');
  });

  it('does not export a cookie the clock has already ended', () => {
    let clock = 1_000_000;
    const store = new TargetSessionStore({ now: () => clock });
    store.capture(headersWith('sid=abc; Max-Age=60'), APP);
    expect(store.cookieJar()).toHaveLength(1);

    clock += 61_000;

    expect(store.cookieJar()).toEqual([]);
  });

  it('does not seed a cookie that expired while the jar was in transit', () => {
    // A jar sits between phases for as long as the phase in front of it takes,
    // and assessment runs for tens of minutes. Checking only on the way out
    // would install a dead session and report the run as authenticated.
    let clock = 1_000_000;
    const source = new TargetSessionStore({ now: () => clock });
    source.capture(headersWith('sid=abc; Max-Age=60'), APP);
    const inTransit = source.cookieJar();

    clock += 61_000;
    const carried = new TargetSessionStore({ now: () => clock });
    carried.seedCookies(inTransit);

    expect(carried.size).toBe(0);
  });

  // Why a jar is copied rather than one store shared. A store announces each
  // value once, to the phase that first saw it; the receiving phase has its
  // own recorder and its own pixel-masking list, and both have to learn a
  // cookie minted during an earlier phase or the next screenshot of a page
  // displaying it is written in the clear.
  it('announces every seeded cookie to the receiving store', () => {
    const source = new TargetSessionStore();
    source.capture(headersWith('sid=abc'), APP);

    const announced: string[] = [];
    const carried = new TargetSessionStore({ onCredential: (value) => announced.push(value) });
    carried.seedCookies(source.cookieJar());

    expect(announced).toEqual(['abc']);
  });

  it('merges into what the receiving store already holds', () => {
    // The opposite of `syncFromBrowser`, and deliberately: there an absent
    // cookie is a logout to honour, here the incoming jar is itself the record
    // of every logout the run performed, so there is nothing to subtract.
    const carried = new TargetSessionStore();
    carried.capture(headersWith('consent=yes; Path=/'), APP);

    const source = new TargetSessionStore();
    source.capture(headersWith('sid=abc; Path=/'), APP);
    carried.seedCookies(source.cookieJar());

    const header = carried.cookieHeaderFor(APP);
    expect(header).toContain('consent=yes');
    expect(header).toContain('sid=abc');
  });

  it('lets the seeded jar win where both name the same cookie', () => {
    const carried = new TargetSessionStore();
    carried.capture(headersWith('sid=stale; Path=/'), APP);

    const source = new TargetSessionStore();
    source.capture(headersWith('sid=current; Path=/'), APP);
    carried.seedCookies(source.cookieJar());

    expect(carried.cookieHeaderFor(APP)).toBe('sid=current');
  });
});

// ---------------------------------------------------------------------------
// The phase boundary vs. the run testing its own logout

/**
 * A run that tests "log out" must not lock itself out of the rest of itself.
 *
 * example-math run 840d9a82 exercised `api:auth:log-out` ("Clears session
 * cookies.") and `web:auth:log-out` ("Logs out the current user.") and scored
 * both `tested` on both dimensions — the testing phase did exactly its job.
 * What it handed the assessment phase afterwards was the state logout had just
 * emptied, and 29 of 41 web capabilities came back blocked behind a sign-in
 * wall. It is also why carrying the cookies (#320) and then the localStorage
 * (#323) across the boundary each measured as a no-op: the transport was never
 * broken, the source was empty by the time it was read.
 */
describe('TargetSessionStore hand-off after the run logs itself out', () => {
  const APP = new URL('https://app.example.test/dashboard');
  const SITE = new URL('https://app.example.test/notes');

  function browserCookie(name: string, value: string): Parameters<TargetSessionStore['syncFromBrowser']>[0][number] {
    return { name, value, domain: 'app.example.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' };
  }

  it('hands forward the live jar when the run never logs out', () => {
    // The unchanged path, and by far the common one. Nothing about this fix
    // may cost a run that behaved itself.
    const store = new TargetSessionStore();
    store.syncFromBrowser([browserCookie('sid', 'abc')]);

    expect(store.handoffCookieJar()).toEqual(store.cookieJar());
  });

  it('hands forward the session the run held before it tested logging out', () => {
    const store = new TargetSessionStore();
    store.syncFromBrowser([browserCookie('sid', 'abc')]);

    store.syncFromBrowser([]);

    // Within the phase the logout is real and immediate — that is the
    // capability working, and the product has to be observable signed out.
    expect(store.size).toBe(0);
    expect(store.cookieHeaderFor(SITE)).toBeUndefined();
    // Across the boundary it is not what the next phase should start from.
    expect(store.handoffCookieJar().map((cookie) => cookie.name)).toEqual(['sid']);
  });

  it('keeps holding the pre-logout session however long the batch runs on', () => {
    // Logout is rarely the last capability in a batch of 95. Every navigation
    // after it syncs another signed-out jar, and none of them may be mistaken
    // for the run signing back in.
    const store = new TargetSessionStore();
    store.syncFromBrowser([browserCookie('sid', 'abc')]);
    store.syncFromBrowser([]);

    store.syncFromBrowser([browserCookie('consent', 'yes')]);
    store.syncFromBrowser([browserCookie('consent', 'yes')]);

    expect(store.handoffCookieJar().map((cookie) => cookie.name)).toEqual(['sid']);
  });

  it('advances to the new session when the run logs back in', () => {
    // Regaining a cookie is not a loss, so the mark moves. Handing the stale
    // pre-logout session forward here would be the same bug pointing the
    // other way.
    const store = new TargetSessionStore();
    store.syncFromBrowser([browserCookie('sid', 'first')]);
    store.syncFromBrowser([]);
    store.syncFromBrowser([browserCookie('sid', 'second')]);

    expect(store.handoffCookieJar()).toEqual([expect.objectContaining({ name: 'sid', value: 'second' })]);
  });

  it('advances on a rotated session cookie, which keeps its name', () => {
    // The distinction the mark is measured on: a refresh changes the value, a
    // logout removes the name.
    const store = new TargetSessionStore();
    store.syncFromBrowser([browserCookie('sid', 'abc')]);
    store.syncFromBrowser([browserCookie('sid', 'refreshed')]);

    expect(store.handoffCookieJar()).toEqual([expect.objectContaining({ value: 'refreshed' })]);
  });

  it('carries the localStorage half of a session the same way', () => {
    // A product that keeps its token in localStorage clears it at the same
    // moment it clears the cookie, so retaining one without the other hands
    // the next phase half a session.
    const store = new TargetSessionStore();
    store.syncOriginStateFromBrowser([
      { origin: APP.origin, localStorage: [{ name: 'auth.token', value: 'live' }] },
    ]);

    store.syncOriginStateFromBrowser([{ origin: APP.origin, localStorage: [] }]);

    expect(store.originStates()).toEqual([{ origin: APP.origin, localStorage: [] }]);
    expect(store.handoffOriginStates()).toEqual([
      { origin: APP.origin, localStorage: [{ name: 'auth.token', value: 'live' }] },
    ]);
  });

  it('treats losing either half as a logout, and keeps both', () => {
    // The two are snapshotted together because they are one session. A cookie
    // that survives a localStorage clear must not advance the mark past the
    // token that did not.
    const store = new TargetSessionStore();
    store.syncFromBrowser([browserCookie('sid', 'abc')]);
    store.syncOriginStateFromBrowser([
      { origin: APP.origin, localStorage: [{ name: 'auth.token', value: 'live' }] },
    ]);

    store.syncOriginStateFromBrowser([{ origin: APP.origin, localStorage: [] }]);
    store.syncFromBrowser([browserCookie('sid', 'abc')]);

    expect(store.handoffOriginStates()[0]?.localStorage).toEqual([{ name: 'auth.token', value: 'live' }]);
  });

  it('does not treat an empty store at the start of a run as a session to hold', () => {
    // Otherwise the first real login reads as a gain against nothing and the
    // mark never leaves the empty state it started in.
    const store = new TargetSessionStore();
    store.syncFromBrowser([]);
    store.syncFromBrowser([browserCookie('sid', 'abc')]);

    expect(store.handoffCookieJar().map((cookie) => cookie.name)).toEqual(['sid']);
  });

  it('does not hand forward a retained cookie the clock has since ended', () => {
    // The retained jar waits out the rest of the testing phase, and the phase
    // that reads it runs for tens of minutes more. A dead session handed
    // across reports the run as authenticated and measures the login screen
    // anyway — the exact failure this is here to stop.
    let clock = 1_000_000;
    const store = new TargetSessionStore({ now: () => clock });
    store.syncFromBrowser([
      { ...browserCookie('sid', 'abc'), expires: (clock + 60_000) / 1000 },
    ]);
    store.syncFromBrowser([]);
    expect(store.handoffCookieJar()).toHaveLength(1);

    clock += 61_000;

    expect(store.handoffCookieJar()).toEqual([]);
  });
});
