/**
 * The one session a run holds against the target, shared by every tool that
 * talks to it.
 *
 * ## Why this exists
 *
 * A testing session authenticates once and is then expected to stay
 * authenticated for the rest of the run. Two things were quietly preventing
 * that, and between them they made every logged-in surface of a web product
 * unreachable:
 *
 * 1. **`http_request` had no cookie jar.** Node's `fetch` does not manage
 *    cookies — it neither stores `Set-Cookie` nor replays `Cookie`. So against
 *    a cookie-session product (which is most of them; `samples/target-web`'s
 *    own frontend sends `credentials: 'include'` and nothing else), a
 *    successful `POST /login` returned 200, the session cookie was dropped on
 *    the floor, and the very next request was anonymous again. The run could
 *    log in and never *be* logged in.
 * 2. **The browser was a separate, unauthenticated client.** Even where a
 *    bearer token was carried, it was carried by the runner's `fetch` calls
 *    only. Chromium ran with an empty cookie store and no `Authorization`
 *    header, so `browser_open('/dashboard')` photographed a login screen.
 *
 * The observable result was `browser_open` reporting success — it *did* open a
 * page — while the capability behind the login came back blocked. That is the
 * worst shape a gap can take here: a tool reporting success for a run that
 * measured nothing.
 *
 * ## Why it is one store rather than two
 *
 * Auth acquired through one tool has to be usable from the other. A session is
 * established by whichever tool the model reached for first — usually
 * `http_request` against a login endpoint — and the browser has to inherit it,
 * or the run holds a valid session it cannot use to look at anything. Keeping
 * one store also keeps one answer to "is this run authenticated", instead of
 * two clients that can disagree.
 *
 * ## Secrets
 *
 * A session cookie is a live credential for the product under test, and it
 * arrives in a response header this runner stores as evidence. So every value
 * captured here is announced through `onCredential` the moment it is seen —
 * *before* the exchange that carried it is recorded — and the run's redaction
 * set grows to cover it. Capturing cookies without that would have taken a gap
 * where the run could not log in and replaced it with one where it logged in
 * and wrote the credential into a durable artifact.
 */

/** One cookie, in the subset both `fetch` and Playwright need. */
export interface StoredCookie {
  readonly name: string;
  readonly value: string;
  /** Host for a host-only cookie; the `Domain` attribute's value otherwise. */
  readonly domain: string;
  /** True when no `Domain` attribute was sent — matches the exact host only. */
  readonly hostOnly: boolean;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite?: 'Strict' | 'Lax' | 'None';
  /** Epoch milliseconds, or `undefined` for a session cookie. */
  readonly expiresAtMs?: number;
}

/** Playwright's `BrowserContext.addCookies` shape, kept structural so this module does not import playwright. */
export interface PlaywrightCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  /** Seconds since epoch; `-1` for a session cookie, which is Playwright's own convention. */
  readonly expires: number;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite: 'Strict' | 'Lax' | 'None';
}

/**
 * RFC 6265 §5.3: a cookie is identified by name, domain and path together,
 * so replacing one means matching all three. NUL is the separator because it
 * cannot occur in any of the three, which means no crafted cookie can collide
 * with another by smuggling the delimiter into its own name. Written as an
 * escape rather than a raw byte so the file stays text to git and to review.
 */
function cookieKey(cookie: Pick<StoredCookie, 'name' | 'domain' | 'path'>): string {
  return `${cookie.domain}\u0000${cookie.path}\u0000${cookie.name}`;
}

/**
 * RFC 6265 §5.1.4 default path: everything up to and including the last `/`,
 * or `/` when the URI path has no non-trailing slash. Not simply the request
 * path — a cookie set on `/api/v1/login` with no `Path` attribute defaults to
 * `/api/v1`, and treating it as `/api/v1/login` would silently withhold it
 * from every other endpoint the run then tests.
 */
function defaultPath(urlPath: string): string {
  if (!urlPath.startsWith('/')) return '/';
  const lastSlash = urlPath.lastIndexOf('/');
  return lastSlash <= 0 ? '/' : urlPath.slice(0, lastSlash);
}

/** RFC 6265 §5.1.4 path-match. */
function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (cookiePath === requestPath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

/** RFC 6265 §5.1.3 domain-match, plus the host-only case where only an exact host counts. */
function domainMatches(cookie: StoredCookie, host: string): boolean {
  if (cookie.domain === host) return true;
  if (cookie.hostOnly) return false;
  return host.endsWith(`.${cookie.domain}`);
}

function parseSameSite(raw: string | undefined): 'Strict' | 'Lax' | 'None' | undefined {
  switch (raw?.toLowerCase()) {
    case 'strict':
      return 'Strict';
    case 'lax':
      return 'Lax';
    case 'none':
      return 'None';
    default:
      return undefined;
  }
}

/**
 * Parses one `Set-Cookie` line against the URL that produced it.
 *
 * Returns `null` for a line with no `name=value` pair. A `Domain` attribute
 * that is not the request host or a parent of it is *ignored* rather than
 * honoured, per RFC 6265 §5.3.6 — a target must not be able to set a cookie
 * for an unrelated host, and this store is handed to a browser that would
 * otherwise carry it there.
 */
export function parseSetCookie(line: string, url: URL, nowMs: number): StoredCookie | null {
  const parts = line.split(';');
  const pair = parts[0] ?? '';
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;

  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (name === '') return null;

  const attributes = new Map<string, string>();
  for (const part of parts.slice(1)) {
    const attrEq = part.indexOf('=');
    const key = (attrEq === -1 ? part : part.slice(0, attrEq)).trim().toLowerCase();
    const attrValue = attrEq === -1 ? '' : part.slice(attrEq + 1).trim();
    if (key !== '') attributes.set(key, attrValue);
  }

  const host = url.hostname;
  let domain = host;
  let hostOnly = true;
  const declaredDomain = attributes.get('domain')?.replace(/^\./, '').toLowerCase();
  if (declaredDomain !== undefined && declaredDomain !== '') {
    // Ignored, not rejected: the rest of the cookie is still valid and the
    // target may simply have sent a redundant Domain. Downgrading to host-only
    // keeps it usable while refusing to widen its reach.
    if (declaredDomain === host || host.endsWith(`.${declaredDomain}`)) {
      domain = declaredDomain;
      hostOnly = false;
    }
  }

  // Max-Age wins over Expires (RFC 6265 §5.3.2). A non-positive Max-Age is an
  // explicit delete and is represented as an already-past expiry, so `capture`
  // removes it rather than storing a cookie the target just cleared.
  let expiresAtMs: number | undefined;
  const maxAge = attributes.get('max-age');
  if (maxAge !== undefined && maxAge !== '' && Number.isFinite(Number(maxAge))) {
    expiresAtMs = nowMs + Number(maxAge) * 1000;
  } else {
    const expires = attributes.get('expires');
    if (expires !== undefined && expires !== '') {
      const parsed = Date.parse(expires);
      if (!Number.isNaN(parsed)) expiresAtMs = parsed;
    }
  }

  const rawPath = attributes.get('path');
  return {
    name,
    value,
    domain,
    hostOnly,
    path: rawPath !== undefined && rawPath.startsWith('/') ? rawPath : defaultPath(url.pathname),
    secure: attributes.has('secure'),
    httpOnly: attributes.has('httponly'),
    ...((): { sameSite?: 'Strict' | 'Lax' | 'None' } => {
      const sameSite = parseSameSite(attributes.get('samesite'));
      return sameSite === undefined ? {} : { sameSite };
    })(),
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
  };
}

/**
 * Reads every `Set-Cookie` line off a response.
 *
 * `Headers.getSetCookie()` is the only correct accessor — `get('set-cookie')`
 * joins multiple cookies with `, `, and a cookie value or an `Expires` date may
 * itself contain a comma, so splitting that string back apart is not reliably
 * possible. The fallback exists only for a `Headers`-alike from a test stub or
 * an older runtime, where a single cookie is the normal case.
 */
function setCookieLines(headers: Headers): string[] {
  const getter = (headers as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getter === 'function') {
    return getter.call(headers);
  }
  const joined = headers.get('set-cookie');
  return joined === null ? [] : [joined];
}

/**
 * One origin's `localStorage`, in the shape Playwright's `storageState` uses.
 *
 * Cookies are not the only place a session lives. A product with no accounts
 * (ADR 0044) has an identity its own client generated — for an E2E-encrypted
 * product, a private key — and it is written here, never to a cookie and never
 * to an `Authorization` header. A store that models only cookies cannot hold
 * such a run's identity at all.
 */
export interface StoredOriginState {
  readonly origin: string;
  readonly localStorage: readonly { readonly name: string; readonly value: string }[];
}

export interface TargetSessionStoreOptions {
  /**
   * Called once with each new cookie value, before the exchange carrying it is
   * recorded. Wired to the run's redaction set — see the module doc.
   */
  readonly onCredential?: (value: string) => void;
  readonly now?: () => number;
}

/**
 * The cookies a run has accumulated against its target, and the two views of
 * them the tools need: a `Cookie` request header for `fetch`, and Playwright's
 * cookie array for the browser context.
 */
export class TargetSessionStore {
  private readonly cookies = new Map<string, StoredCookie>();
  /** origin -> that origin's localStorage. See `StoredOriginState`. */
  private readonly originState = new Map<string, StoredOriginState>();
  private readonly announced = new Set<string>();
  private readonly onCredential: ((value: string) => void) | undefined;
  private readonly now: () => number;
  /**
   * The high-water mark of the two maps above: the most recent state that had
   * not *lost* anything relative to the one before it. See `handoffCookieJar`.
   */
  private retainedCookies: Map<string, StoredCookie> | undefined;
  private retainedOriginState: Map<string, StoredOriginState> | undefined;

  constructor(options: TargetSessionStoreOptions = {}) {
    this.onCredential = options.onCredential;
    this.now = options.now ?? Date.now;
  }

  /** How many live cookies are held — for the one-line status the tools report back to the model. */
  get size(): number {
    this.evictExpired();
    return this.cookies.size;
  }

  /**
   * Records every `Set-Cookie` on a response from `url`.
   *
   * Call this *before* the exchange is handed to the evidence recorder: the
   * response that establishes a session is the same response that carries the
   * credential in a header this runner stores, so the redaction set has to
   * learn the value first or the artifact is written in the clear.
   */
  capture(headers: Headers, url: URL): void {
    for (const line of setCookieLines(headers)) {
      const cookie = parseSetCookie(line, url, this.now());
      if (cookie === null) continue;

      const key = cookieKey(cookie);
      if (cookie.expiresAtMs !== undefined && cookie.expiresAtMs <= this.now()) {
        // An explicit delete (Max-Age=0, or an Expires in the past). Dropping
        // it matters: a logout the run performs on purpose must actually
        // de-authenticate the browser too, or the next capability is tested
        // against a session the product believes it ended.
        this.cookies.delete(key);
        continue;
      }

      this.put(cookie);
    }
  }

  /**
   * Takes the browser's cookie store back into this one.
   *
   * The other direction of the same problem. When interactions are permitted
   * the model may log in *through the page* — fill the form, click submit —
   * and the resulting session lives only in Chromium. Without this, the run
   * would then be authenticated in the browser and anonymous over
   * `http_request`, which is the original bug with the two clients swapped.
   *
   * A replace rather than a merge, because a cookie's *absence* is the whole
   * signal for a logout: a session ended — by the page, or by the server
   * clearing it — shows up only as a cookie the context no longer holds. A
   * merge kept the dead value and re-injected it on the next navigation, so a
   * logout the run performed on purpose was silently undone and the product
   * could never be observed signed out.
   *
   * Safe as a replace because `syncCookies('in')` pushes the whole jar into
   * the context before every navigation, so the context is never missing a
   * cookie the jar holds for any reason other than a deletion.
   */
  syncFromBrowser(cookies: readonly PlaywrightCookie[]): void {
    this.cookies.clear();
    for (const cookie of cookies) {
      const hostOnly = !cookie.domain.startsWith('.');
      this.put({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain.replace(/^\./, ''),
        hostOnly,
        path: cookie.path === '' ? '/' : cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        // Playwright's -1 means "session cookie", not "expired at the epoch".
        ...(cookie.expires > 0 ? { expiresAtMs: cookie.expires * 1000 } : {}),
      });
    }
    this.retain();
  }

  /**
   * Installs the identity a no-login product's client minted at provisioning
   * time (ADR 0044), so every batch's browser starts as the same user.
   *
   * Seeded rather than merged into whatever the context already holds, and
   * called before the first navigation — the identity is the *precondition*
   * for the app's own storage, not a peer of it.
   *
   * Every value is announced as a credential. That is deliberately narrower
   * than announcing all origin storage: this is the state a provisioning step
   * captured *as the run's identity*, so for an E2E-encrypted product it is
   * literally a private key, and it lands in evidence the moment a page that
   * reads it is photographed or a DOM snapshot is taken. Ordinary storage the
   * app writes later (`syncOriginStateFromBrowser`) is not announced, because
   * blanket-redacting a product's own client state would leave the artifacts
   * unreadable and tell no one anything.
   */
  seedOriginState(states: readonly StoredOriginState[]): void {
    for (const state of states) {
      this.originState.set(state.origin, state);
      for (const entry of state.localStorage) {
        if (entry.value.length > 0 && !this.announced.has(entry.value)) {
          this.announced.add(entry.value);
          this.onCredential?.(entry.value);
        }
      }
    }
  }

  /**
   * Takes a context's origin storage back into this store before that context
   * is destroyed.
   *
   * `phases/testing.ts` closes Chromium at the end of every batch — "a
   * Chromium left running outlives the batch and, in a pod with several
   * batches, accumulates" — so without this the identity, and everything the
   * app derived from it, dies with the first batch and the next one comes back
   * as a stranger.
   *
   * A per-origin replace: an app that clears a key is stating something, and
   * merging would resurrect it exactly the way merging cookies resurrected a
   * session the run had deliberately ended. Origins absent from `states` are
   * left alone rather than dropped, since a context only reports the origins
   * it actually visited.
   */
  syncOriginStateFromBrowser(states: readonly StoredOriginState[]): void {
    for (const state of states) {
      this.originState.set(state.origin, state);
    }
    this.retain();
  }

  /**
   * Every origin's storage, in Playwright's `storageState().origins` shape —
   * for seeding a freshly created context.
   */
  originStates(): StoredOriginState[] {
    return [...this.originState.values()];
  }

  /**
   * The origin storage to hand the *next phase*, which is not always the
   * storage this store holds now. See `handoffCookieJar` for why.
   */
  handoffOriginStates(): StoredOriginState[] {
    return [...(this.retainedOriginState ?? this.originState).values()];
  }

  /** Whether this store holds any origin storage at all — lets a caller skip the seeding round-trip entirely. */
  get hasOriginState(): boolean {
    return this.originState.size > 0;
  }

  /**
   * Every live cookie, exactly as stored — for handing this run's session to
   * the next phase.
   *
   * The lossless counterpart to `browserCookies()`. That view is shaped for
   * Playwright and throws away two things on the way: `hostOnly` becomes a
   * leading dot on the domain, and a session cookie's absent expiry becomes
   * `-1`. Round-tripping a jar through it would work, but only because
   * `syncFromBrowser` reconstructs both by convention, and a phase hand-off is
   * not the place to depend on that. Expired cookies are evicted first, so a
   * snapshot can never carry a session the clock has already ended.
   */
  cookieJar(): StoredCookie[] {
    this.evictExpired();
    return [...this.cookies.values()];
  }

  /**
   * The jar to hand the *next phase*, which is not always the jar this store
   * holds now.
   *
   * `cookieJar()` above answers "what is the session right now", and every
   * caller inside a phase wants exactly that — a logout the run performed has
   * to be visible to the very next request, or the product can never be
   * observed signed out. But the phase *boundary* asks a different question,
   * and for a long time it was given the same answer.
   *
   * A testing phase exercises the capabilities it was given, and on a product
   * of any size two of them are "log out". example-math run 840d9a82 tested
   * `api:auth:log-out` ("Clears session cookies.") and `web:auth:log-out`
   * ("Logs out the current user.") and scored both `tested` on both
   * dimensions — the run did its job. Then the phase ended, the jar it handed
   * forward was the one that logout had just emptied, and the assessment phase
   * measured 29 of 41 web capabilities against a sign-in wall. The run
   * authenticated correctly, tested correctly, and then locked itself out of
   * its own second half.
   *
   * That is why two previous attempts to carry the session across the boundary
   * — the cookie half, then the `localStorage` half — both measured as no-ops.
   * Neither was wrong; the transport was never the problem. The source was
   * empty by the time it was read.
   *
   * So this returns the high-water mark instead: the most recent state that
   * did not lose anything relative to the one before it (`retain`). A run that
   * never logs out hands forward its live jar, unchanged. A run that logs out
   * hands forward the last jar it held before it did. A run that logs out and
   * back in hands forward the new session, because regaining a cookie is not a
   * loss.
   *
   * The cost is that a cookie the product retired on purpose can ride one
   * phase further than it should. That is worth it: an extra dead cookie is
   * ignored by the server, whereas a missing live one costs a third of the
   * run's coverage and reports it as a defect in the product.
   */
  handoffCookieJar(): StoredCookie[] {
    const nowMs = this.now();
    return [...(this.retainedCookies ?? this.cookies).values()].filter(
      (cookie) => cookie.expiresAtMs === undefined || cookie.expiresAtMs > nowMs,
    );
  }

  /**
   * Installs a jar an earlier phase accumulated.
   *
   * A store's life is a batch (`phases/testing.ts`) or a phase
   * (`phases/assessment.ts`); the *session* it holds is supposed to be the
   * run's. Where those two disagree the run silently signs out at a boundary
   * it has no reason to: the assessment phase built an empty jar and measured
   * D3, D5 and D6 against the login screen of every cookie-session product,
   * publishing a blocked score per capability with `Redirected to login
   * screen` as the reason. Nothing was wrong with the session — it just was
   * not carried.
   *
   * A merge rather than a replace, because the destination is a store that has
   * already been seeded with the run's minted identity and may already hold
   * cookies of its own; the caller decides the order, and later wins per
   * `cookieKey`. That is the opposite of `syncFromBrowser`, and deliberately
   * so — there, an absent cookie is a logout to be honoured; here, the source
   * jar *is* the record of every logout the run performed, so there is nothing
   * to subtract.
   *
   * Expired entries are dropped on the way in as well as on the way out: a jar
   * can sit between phases for as long as the phase in front of it takes.
   *
   * Every value goes through `put`, so it is announced to *this* store's
   * `onCredential` and lands in the receiving phase's redaction set. That is
   * the whole reason a jar is copied rather than a store shared — a shared
   * store announces a cookie once, to the phase that first saw it, and the
   * next phase's browser would mask nothing when it photographs a page
   * displaying the same value.
   */
  seedCookies(cookies: readonly StoredCookie[]): void {
    const nowMs = this.now();
    for (const cookie of cookies) {
      if (cookie.expiresAtMs !== undefined && cookie.expiresAtMs <= nowMs) continue;
      this.put(cookie);
    }
  }

  /**
   * Advances the high-water mark, unless this sync lost something.
   *
   * "Lost" is measured on keys rather than values: a rotated session cookie
   * keeps its name, so a refresh advances the mark, while a logout removes the
   * name entirely and does not. Both maps are held to the same rule and
   * snapshotted together — a session is a jar *and* the storage beside it, and
   * a product that keeps its token in `localStorage` clears it at exactly the
   * moment it clears the cookie.
   *
   * Nothing is retained until something has been seen: an empty store at the
   * start of a run must not become a high-water mark that a real session is
   * then measured against as a loss.
   */
  private retain(): void {
    if (this.cookies.size === 0 && this.originState.size === 0) return;
    if (this.retainedCookies !== undefined && this.retainedOriginState !== undefined) {
      const lost =
        [...this.retainedCookies.keys()].some((key) => !this.cookies.has(key)) ||
        [...this.retainedOriginState].some(([origin, state]) => {
          const held = this.originState.get(origin);
          if (held === undefined) return true;
          const names = new Set(held.localStorage.map((entry) => entry.name));
          return state.localStorage.some((entry) => !names.has(entry.name));
        });
      if (lost) return;
    }
    this.retainedCookies = new Map(this.cookies);
    this.retainedOriginState = new Map(this.originState);
  }

  private put(cookie: StoredCookie): void {
    this.cookies.set(cookieKey(cookie), cookie);
    if (cookie.value.length > 0 && !this.announced.has(cookie.value)) {
      this.announced.add(cookie.value);
      this.onCredential?.(cookie.value);
    }
  }

  /** The `Cookie` header value for a request to `url`, or `undefined` when nothing matches. */
  cookieHeaderFor(url: URL): string | undefined {
    const matching = this.matching(url);
    if (matching.length === 0) return undefined;
    return matching.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }

  /**
   * Every live cookie, in Playwright's `addCookies` shape.
   *
   * Not filtered by URL: the browser holds them and applies its own matching
   * per request, which is the behaviour a real user agent has and the one the
   * product under test was built against.
   */
  browserCookies(): PlaywrightCookie[] {
    this.evictExpired();
    return [...this.cookies.values()].map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      // Playwright's leading dot is how a non-host-only cookie is expressed.
      domain: cookie.hostOnly ? cookie.domain : `.${cookie.domain}`,
      path: cookie.path,
      expires: cookie.expiresAtMs === undefined ? -1 : Math.floor(cookie.expiresAtMs / 1000),
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite: cookie.sameSite ?? 'Lax',
    }));
  }

  private matching(url: URL): StoredCookie[] {
    this.evictExpired();
    const isSecure = url.protocol === 'https:';
    const host = url.hostname;
    const path = url.pathname === '' ? '/' : url.pathname;

    return (
      [...this.cookies.values()]
        .filter((cookie) => domainMatches(cookie, host))
        .filter((cookie) => pathMatches(cookie.path, path))
        .filter((cookie) => !cookie.secure || isSecure)
        // RFC 6265 §5.4: longer paths first, so a more specific cookie shadows
        // a general one in the order a server reads them.
        .sort((a, b) => b.path.length - a.path.length)
    );
  }

  private evictExpired(): void {
    const nowMs = this.now();
    for (const [key, cookie] of this.cookies) {
      if (cookie.expiresAtMs !== undefined && cookie.expiresAtMs <= nowMs) {
        this.cookies.delete(key);
      }
    }
  }
}
