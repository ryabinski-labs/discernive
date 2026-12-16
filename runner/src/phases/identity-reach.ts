/**
 * Which capabilities a self-provisioned identity can actually be used for
 * (ADR 0044, the half left open by commit 355b3c4).
 *
 * ## The gap this closes
 *
 * A product with no accounts hands the run an identity in the form of origin
 * storage — a private key the app's own JavaScript wrote and the app's own
 * JavaScript signs with. `tools/browser.ts` seeds it back into every context,
 * so a capability driven through the browser is genuinely authenticated.
 *
 * `http_request` is not. It sends bytes; it cannot compute a MAC over an ECDH
 * shared secret, and no amount of forwarding storage to it would change that.
 * So every request it makes to an endpoint gated on the identity proof is
 * rejected — and, until this module existed, that rejection was scored as a
 * functional failure of the customer's product.
 *
 * That is the same false negative ADR 0044 was written to remove, surviving on
 * the other half of the target. The ADR fixed the case where blank credentials
 * made the whole run anonymous; this fixes the case where a correct identity
 * exists but cannot reach past its own origin. A report that says "your API is
 * broken" when the truth is "we could not sign a request" is worse than a
 * report that says nothing, because the reader acts on it.
 *
 * ## Why the rule is origin equality and not something cleverer
 *
 * Origin is what storage is scoped by, so it is the exact boundary the
 * identity stops at — not an approximation of one. A capability whose entry
 * points all resolve to an origin the identity covers can be exercised with
 * it; one that names any other origin cannot, and this run has no way to find
 * out which of its endpoints would have answered an unsigned request anyway.
 *
 * The cost is real and worth stating plainly: an API endpoint that needs no
 * proof at all — a health check, a public parameters document — is blocked
 * here alongside the ones that do. That is over-blocking, and it shows up as a
 * coverage gap rather than as a score. It is the survivable error of the two.
 * Reporting "not tested" for something that would have passed understates the
 * run; reporting "failed" for something that was never reachable states a
 * defect that does not exist.
 */
import type { Capability } from '../schemas/index.js';
import type { ReachWitness } from '../tools/page-request.js';

export type { ReachWitness };

/** Surfaces reached over an origin, and therefore bounded by where the identity lives. A `cli`, `mobile` or `background` capability is not exercised through origin storage at all, so this rule has nothing to say about it. */
const ORIGIN_BOUND_SURFACES: ReadonlySet<Capability['surface']> = new Set(['web', 'api']);

/**
 * The origin an entry point names, or null when it names no origin of its own.
 *
 * Entry points are written by the comprehension model and are not URLs by
 * contract — `/login`, `POST /v1/fetch` and `https://mbx.example.dev/v1/fetch`
 * are all shapes it emits. Only the last carries an origin; the first two are
 * relative to the target and resolved by the caller from the surface.
 */
interface EntryPointTarget {
  /** The origin the entry point names, or null when it is relative and the caller resolves it from the surface. */
  readonly origin: string | null;
  /** The path it addresses, or null when it names no path at all — comprehension also writes prose like "Settings screen". */
  readonly pathname: string | null;
}

function entryPointTarget(entryPoint: string): EntryPointTarget {
  // `POST /v1/fetch` — take the last whitespace-separated token so a method
  // prefix does not defeat the parse.
  const candidate = entryPoint.trim().split(/\s+/).pop() ?? '';
  if (/^https?:\/\//i.test(candidate)) {
    try {
      const url = new URL(candidate);
      return { origin: url.origin, pathname: url.pathname };
    } catch {
      return { origin: null, pathname: null };
    }
  }
  // A relative entry point carries a path and no origin. Query and fragment
  // are dropped for the same reason `tools/page-request.ts`'s `reachKey` drops
  // them: the same endpoint with different arguments is the same endpoint.
  if (candidate.startsWith('/')) {
    return { origin: null, pathname: candidate.split(/[?#]/)[0] ?? null };
  }
  return { origin: null, pathname: null };
}

function entryPointOrigin(entryPoint: string): string | null {
  return entryPointTarget(entryPoint).origin;
}

function originOf(url: string | undefined): string | null {
  if (url === undefined) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Capability key -> the attested origin ADR 0051 resolved it to, for the ones
 * served somewhere other than their surface's default. Built by the testing
 * phase, which is where the operator's allowlist is known; empty here means
 * "every capability sits on its surface's origin", which is every
 * single-origin product and the behaviour that predates the field.
 */
export type ResolvedOrigins = ReadonlyMap<string, string>;

const EMPTY_RESOLVED_ORIGINS: ResolvedOrigins = new Map();

/**
 * The origin a capability's relative entry points resolve against.
 *
 * A capability that named its own attested origin resolves there; everything
 * else keeps the original rule — `api` to the API origin when the product has
 * a separate one, `web` to the target. Only *attested* origins reach this map,
 * so a model-authored claim the operator never authorized cannot change where
 * a capability is judged to live, only where it is disclosed as having claimed
 * to live.
 */
function surfaceFallback(
  capability: Capability,
  baseUrl: string,
  apiBaseUrl: string | undefined,
  resolvedOrigins: ResolvedOrigins,
): string | null {
  const resolved = resolvedOrigins.get(capability.capability_key);
  if (resolved !== undefined) {
    return originOf(resolved);
  }
  return capability.surface === 'api' ? (originOf(apiBaseUrl) ?? originOf(baseUrl)) : originOf(baseUrl);
}

/**
 * Every origin a capability would be exercised against.
 *
 * An entry point that names its own origin wins. One that does not falls back
 * to the origin its surface is served from: `api` to the API base URL when the
 * product has a separate one, `web` to the target itself. The fallback matters
 * more than the explicit case — comprehension writes bare paths far more often
 * than absolute URLs, and a rule that only understood absolute URLs would
 * decide that example-app's entire API surface was on the web origin and reachable.
 */
export function capabilityOrigins(
  capability: Capability,
  baseUrl: string,
  apiBaseUrl: string | undefined,
  resolvedOrigins: ResolvedOrigins = EMPTY_RESOLVED_ORIGINS,
): readonly string[] {
  if (!ORIGIN_BOUND_SURFACES.has(capability.surface)) {
    return [];
  }
  const fallback = surfaceFallback(capability, baseUrl, apiBaseUrl, resolvedOrigins);
  const origins = new Set<string>();
  for (const entryPoint of capability.entry_points) {
    const explicit = entryPointOrigin(entryPoint);
    const resolved = explicit ?? fallback;
    if (resolved !== null) origins.add(resolved);
  }
  // A capability with no usable entry point at all still sits on its surface's
  // origin. Returning nothing here would mark it unbounded and therefore
  // reachable, which is a guess dressed as a fact.
  if (origins.size === 0 && fallback !== null) origins.add(fallback);
  return [...origins];
}

/** One endpoint a capability would be exercised against, resolved the same way `capabilityOrigins` resolves origins. */
export interface CapabilityTarget {
  readonly origin: string;
  readonly pathname: string;
}

/**
 * The concrete endpoints a capability names, origin and path together.
 *
 * `capabilityOrigins` answers "where does this live"; this answers "which
 * requests would exercise it", which is the finer question a reach *witness*
 * has to be matched against. An entry point that names no path at all
 * contributes nothing here — there is no request to recognise — and a
 * capability left with no targets can never be admitted by
 * `deferredCapabilityReached` below. That is the intended direction: a
 * capability whose entry points cannot be turned into requests stays blocked
 * rather than being admitted on a guess.
 */
export function capabilityRequestTargets(
  capability: Capability,
  baseUrl: string,
  apiBaseUrl: string | undefined,
  resolvedOrigins: ResolvedOrigins = EMPTY_RESOLVED_ORIGINS,
): readonly CapabilityTarget[] {
  if (!ORIGIN_BOUND_SURFACES.has(capability.surface)) {
    return [];
  }
  const fallback = surfaceFallback(capability, baseUrl, apiBaseUrl, resolvedOrigins);
  const seen = new Map<string, CapabilityTarget>();
  for (const entryPoint of capability.entry_points) {
    const target = entryPointTarget(entryPoint);
    const origin = target.origin ?? fallback;
    if (origin === null || target.pathname === null) continue;
    seen.set(`${origin}${target.pathname}`, { origin, pathname: target.pathname });
  }
  return [...seen.values()];
}

/**
 * The `blocked_reason` for a capability the identity could not be used on.
 *
 * Factored out because it is now produced from two places at two different
 * times — up front for a run with no browser, and after the batch for one
 * whose page-context requests did not witness the endpoint — and the two must
 * not drift into saying different things about the same limit. `attempted`
 * is the only difference between them, and it is a material one: a reader
 * deciding whether to trust a coverage gap needs to know whether the platform
 * declined to try or tried and could not.
 */
export function identityOutOfReachReason(
  identityOrigins: readonly string[],
  offOrigins: readonly string[],
  attempted: boolean,
): string {
  return (
    `identity_out_of_reach: this product has no accounts — its identity is a key its own client holds in ` +
    `origin storage for ${identityOrigins.join(', ')}, and only code running on that origin can sign with it. ` +
    `This capability is reached at ${offOrigins.join(', ')}, where the platform can send a request but ` +
    `cannot prove the identity, so it was not tested. This is a limit of the platform, not an observation ` +
    `about the product: an endpoint here may well be correct, and one that needs no proof at all would have ` +
    `answered normally.` +
    (attempted
      ? ` The run did try: it issued the request from inside the product's own page, so any signing wrapper, ` +
        `service worker or stored key the client installs would have applied. No endpoint of this capability ` +
        `answered that request with anything other than a refusal to accept the caller, so the identity is ` +
        `not demonstrably carried here and no verdict is reported.`
      : '')
  );
}

/**
 * Why a capability was not exercised by a run whose login did not complete.
 *
 * The state this belongs to (`ResolvedAuthState.kind === 'login_failed'`) is
 * the one where credentials were configured, presented, and did not produce a
 * session. Everything the capability map does not positively mark
 * `requires_session: "no"` is blocked with this, and the reason quotes the
 * login's own failure — because that failure is the only actionable sentence
 * in the whole report, and the operator reading a coverage gap is exactly the
 * person who has to act on it.
 *
 * `unknown` is treated as needing a session, and the asymmetry is deliberate.
 * Blocking a public capability costs it one dimension's measurement in one
 * run. Attempting a gated one without a session produces a 401 that a producer
 * can write up as broken authentication in the customer's product — the false
 * negative ADR 0044 exists to remove, which does not become acceptable because
 * the reason for holding no session changed from "none was configured" to "the
 * one configured did not work".
 */
export function sessionUnavailableReason(loginDetail: string | undefined): string {
  return (
    `session_unavailable: this capability was not marked as reachable without a logged-in session, and this ` +
    `run holds none — the login it was configured with was attempted and did not complete. ` +
    `${loginDetail ?? 'No detail about the login attempt was recorded.'} ` +
    `So it was excluded before the batch was built rather than called anonymously: a request without a ` +
    `session would have been refused, and a refusal of the caller is not evidence about the product. ` +
    `Capabilities this product's map marks as needing no session were tested normally, and their results are ` +
    `in this report. Fix the login and this capability is measured on the next run.`
  );
}

export interface IdentityReach {
  /** Capabilities the minted identity can be used for. Prompted and tested as normal. */
  readonly reachable: Capability[];
  /** Capabilities on an origin the identity does not cover, with no way left to try. Blocked with `reason`, never tested and never scored. */
  readonly unreachable: Capability[];
  /**
   * Off-origin capabilities kept in the batch anyway, because a page-context
   * request may carry the identity to them (`tools/page-request.ts`).
   *
   * These are in `reachable` too — they are prompted and tested. The name is
   * about what is still undecided: whether each one is admitted is settled
   * after the batch by `deferredCapabilityReached`, from what the run actually
   * observed rather than from what its origins predicted. Empty unless
   * `pageContextAvailable`, so a run without a browser behaves exactly as it
   * did before this existed.
   */
  readonly deferred: Capability[];
  /** For each deferred capability key, the origins it is reached at that the identity does not directly cover. */
  readonly deferredOffOrigins: ReadonlyMap<string, readonly string[]>;
  /** `blocked_reason` text for everything in `unreachable`; null when nothing was excluded up front. */
  readonly reason: string | null;
}

/**
 * Splits a batch by whether the minted identity reaches it.
 *
 * A capability is reachable when **every** origin it names is one the identity
 * covers. Mixed capabilities — an entry point on the app and another on the
 * API — go to `unreachable` rather than being tested halfway: a result that
 * covers one of its two entry points is not a verdict on the capability, and
 * scoring it as one is how the partial case turns back into a false negative.
 *
 * `identityOrigins` empty means no identity was minted, which is not this
 * module's situation to judge — an anonymous or credentialed run keeps its own
 * semantics and every capability comes back reachable.
 *
 * ## `pageContextAvailable`
 *
 * The origin rule above is a prediction, and it was the only thing available
 * while the runner's sole HTTP client ran in Node. A batch that has a browser
 * can do better than predict: it can issue the request from inside the app's
 * own page and see. So when that is possible the off-origin capabilities are
 * *deferred* rather than removed — kept in the batch, tested, and judged
 * afterwards on whether their endpoints actually answered.
 *
 * The safety property ADR 0044 insists on is unchanged, because the default
 * on the deferred path is still to block: a capability is admitted only by a
 * witness, and no witness means the same blocked result the prediction would
 * have produced. What changes is that the run can now be *wrong in the
 * generous direction only when it has evidence*.
 */
export function partitionByIdentityReach(
  capabilities: readonly Capability[],
  identityOrigins: readonly string[],
  baseUrl: string,
  apiBaseUrl: string | undefined,
  pageContextAvailable = false,
  resolvedOrigins: ResolvedOrigins = EMPTY_RESOLVED_ORIGINS,
): IdentityReach {
  const empty: ReadonlyMap<string, readonly string[]> = new Map();
  if (identityOrigins.length === 0) {
    return { reachable: [...capabilities], unreachable: [], deferred: [], deferredOffOrigins: empty, reason: null };
  }
  const covered = new Set(identityOrigins);
  const reachable: Capability[] = [];
  const offOrigin: Capability[] = [];
  const perCapability = new Map<string, readonly string[]>();
  const offOrigins = new Set<string>();
  for (const capability of capabilities) {
    const origins = capabilityOrigins(capability, baseUrl, apiBaseUrl, resolvedOrigins);
    const off = origins.filter((origin) => !covered.has(origin));
    if (off.length === 0) {
      reachable.push(capability);
      continue;
    }
    offOrigin.push(capability);
    perCapability.set(capability.capability_key, off);
    for (const origin of off) offOrigins.add(origin);
  }
  if (offOrigin.length === 0) {
    return { reachable, unreachable: [], deferred: [], deferredOffOrigins: empty, reason: null };
  }
  if (pageContextAvailable) {
    return {
      // Everything, in the order comprehension wrote it: nothing is removed on
      // this path, so rebuilding the list from the two halves would only risk
      // reordering the prompt for no gain.
      reachable: [...capabilities],
      unreachable: [],
      deferred: offOrigin,
      deferredOffOrigins: perCapability,
      reason: null,
    };
  }
  return {
    reachable,
    unreachable: offOrigin,
    deferred: [],
    deferredOffOrigins: empty,
    reason: identityOutOfReachReason(identityOrigins, [...offOrigins], false),
  };
}

/**
 * Whether a deferred capability earned its place in the results.
 *
 * The rule is deliberately strict in the same way the origin rule is: **every**
 * off-origin the capability names must have answered on one of *that
 * capability's own* entry-point paths. A witness on a neighbouring endpoint
 * does not transfer, because the endpoint that answers without a proof and the
 * endpoint that demands one commonly sit on the same host — that is what an
 * API with a health check is — and letting one speak for the other rebuilds
 * the false negative out of evidence instead of assumption.
 */
export function deferredCapabilityReached(
  capability: Capability,
  offOrigins: readonly string[],
  baseUrl: string,
  apiBaseUrl: string | undefined,
  witness: ReachWitness,
  resolvedOrigins: ResolvedOrigins = EMPTY_RESOLVED_ORIGINS,
): boolean {
  if (offOrigins.length === 0) return true;
  const targets = capabilityRequestTargets(capability, baseUrl, apiBaseUrl, resolvedOrigins);
  return offOrigins.every((origin) =>
    targets.some((target) => target.origin === origin && witness.has(target.origin, target.pathname)),
  );
}
