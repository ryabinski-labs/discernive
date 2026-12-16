/**
 * Completing a passwordless (magic-link) login end to end, so a run against a
 * product with no password can still reach the capabilities behind its login.
 *
 * The flow is: ask the product to email a link, wait for that mail to arrive
 * in a mailbox the run controls, pull the token out of the link, and exchange
 * it for a session.
 *
 * Two properties of this flow are load-bearing and easy to get wrong.
 *
 * **The request step proves nothing.** A well-built magic-link endpoint
 * answers 200 whether or not the address has an account, precisely so that it
 * does not leak which addresses are registered. (example-math's does, with a
 * comment saying so; its rate limiter also returns 200 rather than 429 for the
 * same reason.) So the HTTP status of the request step carries no information
 * about whether anything was sent, and treating it as success would reproduce
 * the app-shell false pass this module's sibling `defaultLoginSmokeCheck` was
 * fixed for on 2026-08-13 — a confident `credentialed` state that no evidence
 * supports. Only a session actually issued by the verify step counts here.
 *
 * **The token is single-use and short-lived.** It is consumed by verification,
 * so a retry cannot re-verify the same token, and the mail that carried it is
 * worthless once used. Retries must therefore restart from the request step —
 * and the request step is usually rate-limited (example-math: 3 per 15 minutes
 * per address), so retries are a scarce resource, not a free loop.
 */
import type { FetchFn } from './readiness.js';
import type { MailboxReader } from './mailbox.js';
import { MailboxUnavailable } from './mailbox.js';
import { parseSetCookie } from '../tools/target-session.js';
import type { StoredCookie } from '../tools/target-session.js';

/** Credentials for a product whose login is an emailed link rather than a password. */
export interface MagicLinkCredentials {
  readonly kind: 'magic_link';
  /** The address the run controls and the product should send the link to. */
  readonly email: string;
  /** Where to ask for a link. Relative to the API origin. */
  readonly requestPath?: string;
  /** Where to exchange the token for a session. Relative to the API origin. */
  readonly verifyPath?: string;
  /** Where to renew an expiring session. Relative to the API origin. */
  readonly refreshPath?: string;
  /** Query parameter carrying the token in the emailed URL. */
  readonly tokenParam?: string;
  /**
   * Hosts whose links may be trusted to carry this product's token, when they
   * are neither the target nor a relative of it — a product that sends login
   * mail from a link-tracking domain, say. Setting this widens the origin
   * check in `acquireMagicLinkSession`; leaving it unset keeps the check
   * pinned to the target's own hosts.
   */
  readonly linkHosts?: readonly string[];
}

export const DEFAULT_REQUEST_PATH = '/auth/request-link';
export const DEFAULT_VERIFY_PATH = '/auth/verify';
export const DEFAULT_REFRESH_PATH = '/auth/refresh';
export const DEFAULT_TOKEN_PARAM = 'token';

/** How long to wait for the mail to land before giving up. Real delivery is seconds; this is generous. */
export const DEFAULT_MAIL_TIMEOUT_MS = 120_000;
/** Gap between mailbox polls. */
export const DEFAULT_POLL_INTERVAL_MS = 3_000;

/**
 * Field names a verify response might carry the session token under.
 *
 * Sniffed rather than configured because the alternative is asking an operator
 * to name it, and an operator who gets it wrong gets a failure that reads like
 * "login broken" rather than "field misnamed". The names are checked in
 * priority order so a response carrying both a session token and some other
 * `token` field resolves to the session.
 *
 * `sessionToken`/`session_token` sit above the bare `token` for that same
 * reason and below the `access*` pair so no response that already resolved
 * changes meaning. They were missing, and the product that named the omission
 * is this one: Discernive's own `POST /auth/verify` answers
 * `{"session_token": …, "user": …}`, so a run pointed at app.discernive.com
 * got a 200 carrying a perfectly good session and rejected it. The list is the
 * whole mechanism — a name absent from it is not a degraded login, it is no
 * login — and the cost of finding out is high: the token is single-use, so a
 * retry restarts from a request step that is usually rate-limited.
 */
const ACCESS_TOKEN_FIELDS = [
  'accessToken',
  'access_token',
  'sessionToken',
  'session_token',
  'token',
  'jwt',
  'idToken',
  'id_token',
] as const;

export interface AcquiredSession {
  readonly token: string;
  /** Present only when the response stated a lifetime; absent means unknown, not infinite. */
  readonly expiresAt?: Date;
  /**
   * The cookie pair the verify step set, ready to replay on the refresh
   * request, when the product issued one.
   *
   * Renewal usually rides a cookie rather than the access token — example-math
   * sets an httpOnly `refresh_token` scoped to `/auth` — and `fetch` keeps no
   * cookie jar, so a session whose Set-Cookie is dropped here simply cannot be
   * renewed. This is itself a credential and belongs in the redaction set.
   */
  readonly refreshCookie?: string;
  /**
   * The same `Set-Cookie` lines, parsed whole, for seeding a browser with.
   *
   * `refreshCookie` above cannot be reused for this: it is reduced to
   * `name=value` pairs for replaying on one `fetch`, and a browser needs the
   * domain, path, secure and expiry attributes that reduction throws away.
   *
   * Without these the run signs in and the browser does not. A single-page app
   * keeps its access token in memory and renews it from an httpOnly cookie, so
   * Chromium starting with an empty jar boots the app, finds no token, calls
   * the refresh endpoint with nothing, and lands on the logon screen. The
   * bearer token the run holds does not help: the app never reads one off a
   * request header it did not send itself. offermettle's run 6d283fc0 on
   * 2026-09-07 provisioned as `credentialed` and still blocked 27 dimension
   * rows on "redirected to the sign-in screen because the request was
   * unauthenticated".
   *
   * These are credentials and belong in the redaction set — see the caller.
   */
  readonly sessionCookies?: readonly StoredCookie[];
  /** Human-readable, credential-free description of what was observed. */
  readonly detail: string;
}

/**
 * Reduces a `Set-Cookie` header to the `name=value` pair a later request should
 * send back, dropping the attributes (`Path`, `HttpOnly`, `Expires`, …) that
 * belong to the response direction only.
 *
 * Multiple cookies are joined with `; ` so a product that sets more than one on
 * login has all of them replayed.
 */
export function cookiePairsFrom(setCookie: readonly string[]): string | undefined {
  const pairs = setCookie
    .map((raw) => raw.split(';', 1)[0]?.trim() ?? '')
    .filter((pair) => pair.length > 0 && pair.includes('='));
  return pairs.length === 0 ? undefined : pairs.join('; ');
}

/** Reads every Set-Cookie value from a response across the shapes runtimes expose them in. */
function readSetCookies(headers: Headers): readonly string[] {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === 'function') {
    // Node 18.14+/undici. The only form that keeps multiple cookies separate;
    // `get('set-cookie')` folds them into one comma-joined string that cannot
    // be split reliably, because Expires values contain commas too.
    return getSetCookie.call(headers);
  }
  const single = headers.get('set-cookie');
  return single === null ? [] : [single];
}

export class MagicLinkFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MagicLinkFailed';
  }
}

/** A token found in a message body, with the host whose link carried it. */
export interface TokenLink {
  readonly token: string;
  /** Lowercased hostname of the link the token came from. */
  readonly host: string;
}

/**
 * Pulls every login token out of a message body, each tagged with the host
 * that issued it.
 *
 * Scans for URLs rather than matching a bare token-shaped string anywhere in
 * the text, which keeps an unsubscribe footer, a tracking pixel or a support
 * address from being mistaken for a credential.
 *
 * The host is returned rather than discarded because the caller must check it.
 * A run's mailbox is not private to the product under test — AgentDraft routes
 * exactly one address per agent and discards tagged variants (see
 * `mailbox.ts`), so every product the platform tests delivers its login mail
 * to the same inbox, and they all spell the link the same way:
 * `https://<their-host>/auth/verify?token=...`. Returning the first token
 * found regardless of host is how run a3e579df sent Nightlamp's live sign-in
 * token to offermettle.com and got a 401 back.
 *
 * Returns an empty list rather than throwing: "this message is not the login
 * mail" is an ordinary outcome while polling a shared inbox.
 */
export function extractTokenLinks(body: string, tokenParam: string = DEFAULT_TOKEN_PARAM): readonly TokenLink[] {
  // Trailing punctuation is excluded from the match so a link at the end of a
  // sentence, or wrapped in angle brackets by a mail client, still parses.
  const urlPattern = /https?:\/\/[^\s<>"')\]]+/g;
  const found: TokenLink[] = [];
  for (const raw of body.match(urlPattern) ?? []) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    const token = url.searchParams.get(tokenParam);
    if (token !== null && token.length > 0) {
      found.push({ token, host: url.hostname.toLowerCase() });
    }
  }
  return found;
}

/**
 * Whether a link's host may be trusted to carry this target's token.
 *
 * Exact match, or one host is a sub-domain of the other: a product served at
 * `foo.com` may legitimately send links to `app.foo.com`, and a target
 * configured as `app.foo.com` may receive links pointing at `foo.com`. The
 * dot is required on both sides so `evil-foo.com` does not pass as a relative
 * of `foo.com`.
 */
export function hostIsRelated(linkHost: string, expected: string): boolean {
  const a = linkHost.toLowerCase();
  const b = expected.toLowerCase();
  return a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
}

/** Hostname of a URL, or undefined when it will not parse. */
function hostOf(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Reads the session token out of a verify response, tolerating the common field spellings. */
export function extractAccessToken(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  for (const field of ACCESS_TOKEN_FIELDS) {
    const value = record[field];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Reads a JWT's `exp` claim without verifying the signature.
 *
 * Verification is deliberately not attempted and would not be possible — the
 * signing key belongs to the product under test. That is fine for this use:
 * the claim is read only to decide when to renew, and the consequence of
 * trusting a forged one is a needless refresh. Nothing is authorized on it.
 *
 * This matters because the more careful an API is, the less likely it is to
 * state a lifetime in the response body: example-math returns only the token, and
 * its 15-minute expiry is legible nowhere else. Without this, such a session
 * looks immortal and silently dies mid-run.
 */
export function expiryFromJwt(token: string): Date | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return undefined;
  }
  const payloadSegment = parts[1];
  if (payloadSegment === undefined || payloadSegment.length === 0) {
    return undefined;
  }
  try {
    const json = Buffer.from(payloadSegment.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const claims: unknown = JSON.parse(json);
    if (claims === null || typeof claims !== 'object') {
      return undefined;
    }
    const exp = (claims as Record<string, unknown>).exp;
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) {
      return undefined;
    }
    return new Date(exp * 1_000);
  } catch {
    return undefined;
  }
}

/**
 * Reads a lifetime hint and converts it to an absolute instant.
 *
 * Explicit response fields win over the token's own claim: a product that
 * states a lifetime is describing the session it will honor, which may be
 * shorter than what the token encodes.
 */
function extractExpiry(payload: unknown, now: number, token?: string): Date | undefined {
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    const seconds = record.expiresIn ?? record.expires_in;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
      return new Date(now + seconds * 1_000);
    }
    const at = record.expiresAt ?? record.expires_at;
    if (typeof at === 'string') {
      const parsed = new Date(at);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed;
      }
    }
  }
  return token === undefined ? undefined : expiryFromJwt(token);
}

export interface MagicLinkFlowOptions {
  readonly apiBaseUrl: string;
  /**
   * The origin serving the product's pages, when it differs from the API's.
   * A magic link points at the page that completes the login, not at the API
   * endpoint that redeems it, so on a split-origin target this is usually the
   * host the emailed link actually carries.
   */
  readonly webBaseUrl?: string;
  readonly credentials: MagicLinkCredentials;
  readonly mailbox: MailboxReader;
  readonly signal: AbortSignal;
  readonly fetchFn: FetchFn;
  /** Injected in tests so polling does not spend real time. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly mailTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new MagicLinkFailed('magic-link login was aborted while waiting for the email to arrive.'));
      },
      { once: true },
    );
  });
}

/**
 * Runs the whole passwordless login and returns the session it produced.
 *
 * Throws `MagicLinkFailed` with an operator-actionable message on every failure
 * path rather than returning a falsy session, so a caller cannot accidentally
 * treat "no session" as "anonymous is fine".
 */
export async function acquireMagicLinkSession(options: MagicLinkFlowOptions): Promise<AcquiredSession> {
  const { apiBaseUrl, credentials, mailbox, signal, fetchFn } = options;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const mailTimeoutMs = options.mailTimeoutMs ?? DEFAULT_MAIL_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  const requestUrl = new URL(credentials.requestPath ?? DEFAULT_REQUEST_PATH, apiBaseUrl).toString();
  const verifyUrl = new URL(credentials.verifyPath ?? DEFAULT_VERIFY_PATH, apiBaseUrl).toString();
  const tokenParam = credentials.tokenParam ?? DEFAULT_TOKEN_PARAM;

  // Captured before the request so a message that raced in between the two is
  // still attributable to this attempt.
  const requestedAt = new Date(now());

  const requestResponse = await fetchFn(requestUrl, {
    method: 'POST',
    signal,
    redirect: 'manual',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: credentials.email }),
  });
  // A non-2xx here is still worth failing on — it means the endpoint is wrong
  // or the address was rejected outright. A 2xx, though, is explicitly *not*
  // treated as progress; see this module's header.
  if (requestResponse.status < 200 || requestResponse.status >= 400) {
    throw new MagicLinkFailed(
      `magic-link request POST ${requestUrl} -> HTTP ${String(requestResponse.status)}. ` +
        `Set credentials.requestPath to the product's real link-request endpoint if this is not it.`,
    );
  }

  // The hosts a link may legitimately come from: the API origin, the web
  // origin when the target splits them, and anything the operator named
  // explicitly. Deduplicated so the error message below does not repeat itself.
  const expectedHosts = [
    ...new Set(
      [hostOf(apiBaseUrl), ...(options.webBaseUrl === undefined ? [] : [hostOf(options.webBaseUrl)])]
        .filter((h): h is string => h !== undefined)
        .concat((credentials.linkHosts ?? []).map((h) => h.toLowerCase())),
    ),
  ];

  const deadline = now() + mailTimeoutMs;
  let token: string | undefined;
  let polls = 0;
  // Hosts that sent a token link this attempt but were not the target's. Kept
  // so a failure can name them instead of reporting a bare timeout.
  const rejectedHosts = new Set<string>();
  while (token === undefined) {
    let messages;
    try {
      messages = await mailbox.messagesTo(credentials.email, requestedAt, signal);
    } catch (err) {
      if (err instanceof MailboxUnavailable) {
        // Not retried: a rejected key or a malformed response will be just as
        // rejected next poll, and burning the timeout on it buries the cause.
        throw new MagicLinkFailed(`magic-link login could not read the mailbox: ${err.message}`);
      }
      throw err;
    }
    polls += 1;
    for (const message of messages) {
      for (const link of extractTokenLinks(message.bodyText, tokenParam)) {
        if (expectedHosts.some((expected) => hostIsRelated(link.host, expected))) {
          token = link.token;
          break;
        }
        // Never sent onward. Redeeming another product's token against this
        // target cannot succeed, and the attempt would hand that product's
        // live single-use credential to an origin it was never issued for.
        rejectedHosts.add(link.host);
      }
      if (token !== undefined) {
        break;
      }
    }
    if (token !== undefined) {
      break;
    }
    if (now() >= deadline) {
      const waited = String(Math.round(mailTimeoutMs / 1000));
      if (rejectedHosts.size > 0) {
        throw new MagicLinkFailed(
          `magic-link login timed out after ${waited}s: mail carrying a "${tokenParam}" link did arrive, but ` +
            `none of it came from this target. Links were seen from ${[...rejectedHosts].sort().join(', ')}; ` +
            `expected ${expectedHosts.join(', ')}. This mailbox receives login mail for every product the ` +
            `platform tests, so a token from another product was not redeemed here — it would not be accepted, ` +
            `and sending it would hand that product's live single-use credential to a different origin. ` +
            `The target most likely never sent its own link: a magic-link endpoint answers 200 whether or not ` +
            `the address has an account, so check that the configured address is registered with the product. ` +
            `If the product's links legitimately come from another host, set credentials.linkHosts.`,
        );
      }
      throw new MagicLinkFailed(
        `magic-link login timed out after ${waited}s: no message carrying a ` +
          `"${tokenParam}" link arrived for the configured address across ${String(polls)} mailbox polls. ` +
          `Either the product did not send it, it went to a different address, or the link uses a different ` +
          `query parameter (set credentials.tokenParam).`,
      );
    }
    await sleep(pollIntervalMs, signal);
  }

  const verifyResponse = await fetchFn(verifyUrl, {
    method: 'POST',
    signal,
    redirect: 'manual',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  const where = `POST ${verifyUrl} -> HTTP ${String(verifyResponse.status)}`;
  if (verifyResponse.status < 200 || verifyResponse.status >= 400) {
    throw new MagicLinkFailed(`magic-link verification ${where}.`);
  }

  let payload: unknown;
  try {
    payload = await verifyResponse.json();
  } catch {
    // Same reasoning as the app-shell guard in readiness.ts: a non-JSON body
    // here is overwhelmingly an SPA shell served for an unmatched path, which
    // is indistinguishable from success by status alone.
    throw new MagicLinkFailed(
      `magic-link verification ${where} did not return JSON, so no session could be read from it. ` +
        `A single-page app's host answers unmatched paths with 200 and HTML, so this usually means the ` +
        `request reached the web origin rather than the API origin (set api_base_url), or verifyPath is wrong.`,
    );
  }

  const sessionToken = extractAccessToken(payload);
  if (sessionToken === undefined) {
    throw new MagicLinkFailed(
      `magic-link verification ${where} returned JSON with no recognizable session token ` +
        `(looked for ${ACCESS_TOKEN_FIELDS.join(', ')}).`,
    );
  }

  const expiresAt = extractExpiry(payload, now(), sessionToken);
  const setCookies = readSetCookies(verifyResponse.headers);
  const refreshCookie = cookiePairsFrom(setCookies);
  // Parsed against the verify URL, because that is the request that produced
  // them and a Set-Cookie with no Domain is host-only to exactly that host.
  const verifyUrlParsed = new URL(verifyUrl);
  const nowMs = now();
  const sessionCookies = setCookies
    .map((line) => parseSetCookie(line, verifyUrlParsed, nowMs))
    .filter((cookie): cookie is StoredCookie => cookie !== null);
  return {
    token: sessionToken,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(refreshCookie === undefined ? {} : { refreshCookie }),
    ...(sessionCookies.length === 0 ? {} : { sessionCookies }),
    detail: `magic-link login verified via ${where} after ${String(polls)} mailbox poll(s)`,
  };
}

export interface MagicLinkRefreshOptions {
  readonly apiBaseUrl: string;
  readonly credentials: MagicLinkCredentials;
  readonly refreshCookie: string | undefined;
  readonly fetchFn: FetchFn;
  readonly now?: () => number;
}

/**
 * Builds the renewal callback an `AuthSession` calls as its token nears expiry.
 *
 * Returns undefined when the product issued no cookie to renew with, so the
 * session is honestly non-renewable rather than carrying a callback that can
 * only ever fail.
 */
export function buildMagicLinkRefresh(
  options: MagicLinkRefreshOptions,
): ((signal: AbortSignal) => Promise<{ token: string; expiresAt?: Date }>) | undefined {
  const { apiBaseUrl, credentials, refreshCookie, fetchFn } = options;
  if (refreshCookie === undefined) {
    return undefined;
  }
  const now = options.now ?? Date.now;
  const refreshUrl = new URL(credentials.refreshPath ?? DEFAULT_REFRESH_PATH, apiBaseUrl).toString();

  return async (signal: AbortSignal) => {
    const response = await fetchFn(refreshUrl, {
      method: 'POST',
      signal,
      redirect: 'manual',
      headers: { 'content-type': 'application/json', cookie: refreshCookie },
    });
    if (response.status < 200 || response.status >= 400) {
      throw new MagicLinkFailed(`session refresh POST ${refreshUrl} -> HTTP ${String(response.status)}.`);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new MagicLinkFailed(`session refresh POST ${refreshUrl} did not return JSON.`);
    }
    const token = extractAccessToken(payload);
    if (token === undefined) {
      throw new MagicLinkFailed(`session refresh POST ${refreshUrl} returned JSON with no recognizable session token.`);
    }
    const expiresAt = extractExpiry(payload, now(), token);
    return expiresAt === undefined ? { token } : { token, expiresAt };
  };
}
