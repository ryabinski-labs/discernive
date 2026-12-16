/**
 * Readiness checks for the Mode B `EnvironmentProvider` (`mode-b.ts`):
 * DNS resolution, TCP reachability, an HTTP 2xx/3xx probe of the base
 * URL, and an optional credentialed login smoke check. Each check is a
 * small, independently testable function; `mode-b.ts` sequences them
 * inside a shared timebox.
 *
 * Every check shares one timeout mechanism (`withDeadline`) so a single
 * remaining-budget calculation governs DNS, TCP, HTTP and login-smoke
 * alike — see acceptance criterion 3 (a 120s overall timebox, not 120s
 * per check).
 */
import { lookup as dnsLookupCallback } from 'node:dns';
import { connect as netConnect } from 'node:net';
import { promisify } from 'node:util';
import type { ReadinessCheckResult } from './types.js';
// Type-only, and deliberately circular with magic-link.ts (which imports
// FetchFn from here). Both sides erase at compile time, so this costs nothing
// at runtime and keeps each shape defined next to the code that implements it.
import type { MagicLinkCredentials } from './magic-link.js';
import type { RetainedBrowser } from '../tools/browser.js';
import type { StoredOriginState } from '../tools/target-session.js';

const dnsLookup = promisify(dnsLookupCallback);

/** Thrown internally when a check is cut off by the shared deadline. Caught once, at the top of `mode-b.ts`'s `provision()`. */
export class DeadlineExceeded extends Error {
  constructor() {
    super('readiness check exceeded the provisioning deadline');
    this.name = 'DeadlineExceeded';
  }
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

/**
 * Races `work` against `remainingMs`. `work` receives an `AbortSignal`
 * that fires when the deadline is hit, so an underlying `fetch`/socket can
 * cancel promptly instead of leaking. Throws `DeadlineExceeded` — never
 * lets `work`'s own timeout-shaped rejection escape ambiguously — when the
 * deadline wins the race, including immediately if `remainingMs <= 0`.
 *
 * IMPORTANT: `withDeadline` only *offers* the signal — it does not itself
 * race `work`'s promise against the abort. If `work` ignores the signal
 * and never settles (e.g. a lookup with no cancellation primitive), `await
 * work(signal)` hangs forever regardless of the timer. Every check below
 * that wraps a primitive without a native abort path (`checkDns`) must
 * additionally race its own promise against the signal — see
 * `raceAgainstAbort` — not just pass the signal through and hope.
 */
export async function withDeadline<T>(work: (signal: AbortSignal) => Promise<T>, remainingMs: number): Promise<T> {
  if (remainingMs <= 0) {
    throw new DeadlineExceeded();
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remainingMs);
  try {
    return await work(controller.signal);
  } catch (err) {
    if (controller.signal.aborted) {
      throw new DeadlineExceeded();
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Settles as soon as `signal` aborts (rejecting with `DeadlineExceeded`)
 * or `promise` settles, whichever comes first. Unlike simply passing a
 * signal down and trusting the callee to honor it, this makes the
 * *caller* stop waiting at the deadline even when `promise` itself has no
 * cancellation mechanism (Node's `dns.lookup` is exactly such a case) —
 * the underlying operation may still be running in the background, but
 * nothing here is left `await`-ing it past the deadline.
 */
function raceAgainstAbort<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new DeadlineExceeded());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new DeadlineExceeded());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * Injectable so tests can force a `dns_unresolved` result deterministically,
 * with no dependency on real resolver behavior. Defaults to Node's own
 * resolver. Takes the deadline's `AbortSignal` for parity with
 * `LoginSmokeCheck`/`FetchFn`, but a custom implementation is not required
 * to honor it — `checkDns` itself races the returned promise against the
 * same signal via `raceAgainstAbort`, so the deadline is enforced
 * regardless of whether `lookupFn` supports cancellation.
 */
export type DnsLookupFn = (hostname: string, signal: AbortSignal) => Promise<{ address: string; family: number }>;

export const defaultDnsLookup: DnsLookupFn = (hostname) => dnsLookup(hostname);

export async function checkDns(hostname: string, remainingMs: number, lookupFn: DnsLookupFn = defaultDnsLookup): Promise<ReadinessCheckResult> {
  const start = Date.now();
  try {
    const result = await withDeadline((signal) => raceAgainstAbort(signal, lookupFn(hostname, signal)), remainingMs);
    return { kind: 'dns', ok: true, detail: `resolved "${hostname}" to ${result.address}`, durationMs: Date.now() - start };
  } catch (err) {
    if (err instanceof DeadlineExceeded) {
      throw err;
    }
    return { kind: 'dns', ok: false, detail: describeError(err), durationMs: Date.now() - start };
  }
}

export async function checkTcp(host: string, port: number, remainingMs: number): Promise<ReadinessCheckResult> {
  const start = Date.now();
  try {
    await withDeadline(
      (signal) =>
        new Promise<void>((resolve, reject) => {
          const socket = netConnect({ host, port });

          // Once this promise settles (connect, error, or abort), nothing
          // below is still listening for a *specific* 'error' on this
          // socket. Node's EventEmitter contract for 'error' is: with zero
          // listeners attached, the error is thrown — from inside a libuv
          // callback, so it is an uncaught, UNCATCHABLE exception, not
          // reachable by any try/catch around checkTcp()/provision(). A
          // peer resetting the connection after we've already resolved
          // ok:true (which can happen at any time — including this
          // module's own test teardown closing a server without first
          // closing the sockets it accepted) must never be able to
          // trigger that. cleanup() always pins a permanent no-op 'error'
          // handler as its last step, so a late error always has
          // somewhere harmless to land, and always fully destroys the
          // socket — never just `end()`s it, which only half-closes the
          // write side and leaves the read side (and the underlying fd)
          // alive to still emit 'error' later.
          const cleanup = (): void => {
            socket.off('error', onError);
            socket.off('connect', onConnect);
            signal.removeEventListener('abort', onAbort);
            socket.on('error', () => undefined);
            socket.destroy();
          };
          const onError = (err: Error): void => {
            cleanup();
            reject(err);
          };
          const onConnect = (): void => {
            cleanup();
            resolve();
          };
          const onAbort = (): void => {
            cleanup();
            reject(new DeadlineExceeded());
          };

          socket.once('error', onError);
          socket.once('connect', onConnect);
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      remainingMs,
    );
    return { kind: 'tcp', ok: true, detail: `connected to ${host}:${String(port)}`, durationMs: Date.now() - start };
  } catch (err) {
    if (err instanceof DeadlineExceeded) {
      throw err;
    }
    return { kind: 'tcp', ok: false, detail: describeError(err), durationMs: Date.now() - start };
  }
}

/** Injectable so tests don't depend on the global `fetch`'s real network stack for anything beyond a local server. Defaults to the global `fetch`. */
export type FetchFn = typeof fetch;

export async function checkHttp(baseUrl: string, remainingMs: number, fetchFn: FetchFn = fetch): Promise<ReadinessCheckResult> {
  const start = Date.now();
  try {
    // redirect: 'manual' surfaces the real 3xx status instead of silently
    // following it — a 3xx on the base URL is itself a valid "the app is
    // up" signal (PRD §7.2 Mode B: "HTTP 2xx/3xx on base URL"), so status
    // is checked directly rather than only checking the final hop's status.
    const response = await withDeadline((signal) => fetchFn(baseUrl, { signal, redirect: 'manual' }), remainingMs);
    const ok = response.status >= 200 && response.status < 400;
    return { kind: 'http', ok, detail: `HTTP ${String(response.status)}`, durationMs: Date.now() - start };
  } catch (err) {
    if (err instanceof DeadlineExceeded) {
      throw err;
    }
    return { kind: 'http', ok: false, detail: describeError(err), durationMs: Date.now() - start };
  }
}

/** Credentials for a product that authenticates a stored username and password. */
export interface PasswordCredentials {
  /** Optional so credentials stored before passwordless support remain valid — absent means password. */
  readonly kind?: 'password';
  readonly username: string;
  readonly password: string;
  /** Path (relative to `baseUrl`) the default login smoke check POSTs to. Defaults to `/login`. */
  readonly loginPath?: string;
}

/**
 * A product with no accounts at all (ADR 0044), where the client generates the
 * identity and the public half of it *is* the account.
 *
 * Carries no secret, and that is the point: there is nothing for an operator to
 * paste. What it carries is the *declaration* — this product has no login — plus
 * enough detail to check that an identity was actually minted, because without a
 * check this shape is indistinguishable from an empty credentials form.
 */
export interface SelfProvisionedCredentials {
  readonly kind: 'self_provisioned';
  /**
   * Path (relative to `baseUrl`) whose load runs the app's onboarding.
   * Defaults to `/` — the common case, where the client mints a key on first
   * load of the app shell.
   */
  readonly onboardingPath?: string;
  /**
   * `localStorage` keys that must exist once onboarding has run, for the
   * identity to count as minted.
   *
   * Optional, and the difference between a real check and a hopeful one. With
   * it, the check asserts the exact thing the product's own client writes.
   * Without it the rule falls back to "the origin's storage went from empty to
   * non-empty", which a theme preference satisfies just as well as a keypair —
   * usable to get started, but it can pass a product that minted nothing.
   */
  readonly identityKeys?: readonly string[];
}

/**
 * What a run was given to log in with.
 *
 * A union rather than a single shape because a growing number of products have
 * no password to store: their entire auth contract is an emailed link or a
 * passkey. Modelling only username/password made those products'
 * authenticated surface permanently unreachable — and, worse, indistinguishable
 * in the report from a product whose login we simply failed to pass.
 *
 * `SelfProvisionedCredentials` extends that argument one step further, to
 * products with no auth contract to present at all. It is a member of this
 * union rather than a separate concept because every consumer already branches
 * here, and a product with no login still has to answer the one question this
 * union exists to answer: does this run hold an identity?
 */
export type ModeBCredentials = PasswordCredentials | MagicLinkCredentials | SelfProvisionedCredentials;

/** Narrows the union without relying on the optional discriminant being present. */
export function isMagicLinkCredentials(credentials: ModeBCredentials): credentials is MagicLinkCredentials {
  return credentials.kind === 'magic_link';
}

/** Narrows the union to a no-login product. */
export function isSelfProvisionedCredentials(credentials: ModeBCredentials): credentials is SelfProvisionedCredentials {
  return credentials.kind === 'self_provisioned';
}

/**
 * What an identity check observed: whether the client minted one, and the
 * origin storage it wrote, for the run to carry into every batch.
 */
export interface IdentityMintResult {
  readonly ok: boolean;
  readonly detail: string;
  /** The captured origin storage. Empty when `ok` is false. */
  readonly originState: readonly StoredOriginState[];
  /**
   * What happened when the captured state was carried into a second browser
   * and the app loaded again — the question every batch after provisioning
   * depends on, and the one nothing used to ask.
   *
   * Absent means the rehearsal did not run or could not conclude (no identity
   * to carry, or the deadline passed mid-check). Absent is deliberately not
   * the same as `portable: false`: an unproven hand-off leaves the run doing
   * what it has always done, whereas a *disproven* one stops it.
   */
  readonly handoff?: HandoffOutcome;
  /**
   * The browser the client minted in, still open, when the identity could not
   * be carried out of it.
   *
   * Present only alongside `handoff.portable === false`. It is what turns that
   * verdict from a provisioning failure into a run: the testing phase borrows
   * this context instead of seeding a fresh one, so the identity is never
   * moved and never has to survive being moved. See `RetainedBrowser`.
   *
   * Whoever receives this owes the close — a Chromium held for the length of a
   * run leaks a run's worth of memory if nobody ends it.
   */
  readonly retained?: RetainedBrowser;
}

/** Whether an identity survived a browser it was not minted in, and how that was concluded. */
export interface HandoffOutcome {
  readonly portable: boolean;
  readonly detail: string;
  readonly durationMs: number;
}

/**
 * Pluggable identity-mint strategy, the no-login analogue of `LoginSmokeCheck`.
 *
 * A seam for the same reason that one is: the default implementation drives a
 * real browser, and neither this module's other checks nor its tests should
 * have to. `env/self-provisioned.ts` holds the real one.
 */
export type IdentityMintCheck = (
  baseUrl: string,
  credentials: SelfProvisionedCredentials,
  signal: AbortSignal,
) => Promise<IdentityMintResult>;

/**
 * Runs an identity check inside the shared provisioning deadline, returning
 * both the readiness row and what was captured.
 *
 * Mirrors `checkLoginSmoke`, with one difference that matters: this one has a
 * payload. A login smoke check answers yes/no and the session is acquired
 * elsewhere; here the check *is* the acquisition, because the only way to know
 * an identity was minted is to hold what the client wrote.
 */
export async function checkIdentityMint(
  baseUrl: string,
  credentials: SelfProvisionedCredentials,
  remainingMs: number,
  identityMintCheck: IdentityMintCheck,
): Promise<{
  readonly check: ReadinessCheckResult;
  /**
   * The hand-off rehearsal's own row, when one ran. Reported separately from
   * `check` rather than folded into it because an operator reading a readiness
   * table needs to see which of the two failed: "the client minted an
   * identity" and "the run can carry it" are different findings with different
   * remedies, and a single row that went red for either would send someone
   * looking at the onboarding path for a problem that is not there.
   */
  readonly handoffCheck?: ReadinessCheckResult;
  readonly originState: readonly StoredOriginState[];
  /** The still-open browser the identity was minted in, when it could not leave it. */
  readonly retained?: RetainedBrowser;
}> {
  const start = Date.now();
  try {
    const result = await withDeadline((signal) => identityMintCheck(baseUrl, credentials, signal), remainingMs);
    return {
      check: { kind: 'identity_mint', ok: result.ok, detail: result.detail, durationMs: Date.now() - start },
      ...(result.handoff === undefined
        ? {}
        : {
            handoffCheck: {
              kind: 'identity_handoff',
              ok: result.handoff.portable,
              detail: result.handoff.detail,
              durationMs: result.handoff.durationMs,
            } satisfies ReadinessCheckResult,
          }),
      originState: result.originState,
      ...(result.retained === undefined ? {} : { retained: result.retained }),
    };
  } catch (err) {
    if (err instanceof DeadlineExceeded) {
      throw err;
    }
    return {
      check: { kind: 'identity_mint', ok: false, detail: describeError(err), durationMs: Date.now() - start },
      originState: [],
    };
  }
}

/**
 * Pluggable login-smoke strategy: given the base URL and credentials,
 * returns whether a login attempt was observed to succeed. The default
 * (`defaultLoginSmokeCheck`) is a best-effort heuristic — it cannot know a
 * target's actual auth contract — so a real integration is free to supply
 * its own via `ModeBProviderConfig.loginSmokeCheck`.
 */
export type LoginSmokeCheck = (baseUrl: string, credentials: PasswordCredentials, signal: AbortSignal, fetchFn: FetchFn) => Promise<{ readonly ok: boolean; readonly detail: string }>;

/**
 * Best-effort default: POSTs `{ username, password }` as JSON to
 * `credentials.loginPath` (default `/login`) and treats a non-error HTTP
 * status (2xx/3xx — a redirect-on-success login flow is common) as
 * success. This is a smoke check, not a full auth assertion: it cannot
 * distinguish "logged in" from "endpoint exists and accepted the shape",
 * which is exactly why it is overridable.
 *
 * One case it must not read as success is an HTML body. A static host fronting
 * a single-page app answers *any* unknown path with 200 and the app shell, so
 * a wrong origin, a wrong login path and a wrong password all come back
 * looking identical to a login. Verified against a live target on 2026-08-13:
 * POSTing a deliberately invalid password to the web origin returned
 * 200 text/html, which a status-only rule scores as a verified login and
 * hands the rest of the run a `credentialed` auth state it never earned.
 * Every capability behind auth then fails as a defect in the product under
 * test rather than reporting honestly as blocked.
 *
 * HTML here is genuinely ambiguous rather than merely unhelpful — a
 * server-rendered app re-renders its login page on failure with the same 200
 * and the same content type it uses on success — so this reports "could not
 * verify" instead of guessing in either direction.
 */
export const defaultLoginSmokeCheck: LoginSmokeCheck = async (baseUrl, credentials, signal, fetchFn) => {
  const loginPath = credentials.loginPath ?? '/login';
  const loginUrl = new URL(loginPath, baseUrl).toString();
  const response = await fetchFn(loginUrl, {
    method: 'POST',
    signal,
    redirect: 'manual',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: credentials.username, password: credentials.password }),
  });
  const where = `POST ${loginUrl} -> HTTP ${String(response.status)}`;
  if (response.status < 200 || response.status >= 400) {
    return { ok: false, detail: `login smoke ${where}` };
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.toLowerCase().includes('text/html')) {
    return {
      ok: false,
      detail:
        `login smoke ${where} returned HTML, which cannot be distinguished from a ` +
        `single-page-app shell served for an unmatched path. Point the run at the ` +
        `origin serving the API (api_base_url) and/or set credentials.loginPath to ` +
        `the real login endpoint.`,
    };
  }
  return { ok: true, detail: `login smoke ${where}` };
};

export async function checkLoginSmoke(
  baseUrl: string,
  credentials: PasswordCredentials,
  remainingMs: number,
  loginSmokeCheck: LoginSmokeCheck = defaultLoginSmokeCheck,
  fetchFn: FetchFn = fetch,
): Promise<ReadinessCheckResult> {
  const start = Date.now();
  try {
    const result = await withDeadline((signal) => loginSmokeCheck(baseUrl, credentials, signal, fetchFn), remainingMs);
    return { kind: 'login_smoke', ok: result.ok, detail: result.detail, durationMs: Date.now() - start };
  } catch (err) {
    if (err instanceof DeadlineExceeded) {
      throw err;
    }
    return { kind: 'login_smoke', ok: false, detail: describeError(err), durationMs: Date.now() - start };
  }
}
