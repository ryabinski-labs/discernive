/**
 * Where a capability is served, and whether an HTTP request could exercise it
 * at all (ADR 0051).
 *
 * ## The defect
 *
 * `Capability` carried no host. The testing phase told every producer one
 * `Base URL` and one `API base URL`, and every capability was probed against
 * them. A product served from more than two origins therefore had its other
 * services probed at the wrong one — and a wrong-origin probe does not fail
 * loudly. It returns someone else's 404, someone else's 401, or a single-page
 * app shell with 200 and `text/html`. Every one of those reads as a finding
 * about the product and is written up with full confidence.
 *
 * Run e315b7bb did exactly that to Example: their discovery service
 * (`bootstrap.example.dev`, whose `GET /v1/params` answers 200 unauthenticated),
 * their relay (a raw TCP listener on `relay.example.dev:9090`), their blog
 * (`publish.example.dev`) and their invite path (an SES Lambda with no HTTP
 * endpoint at all) were each probed at `mbx.example.dev` and each written up as
 * broken. Four of the six claims the customer disproved are this one bug.
 *
 * ## Two implementations, one set of rules
 *
 * These functions also exist in Go, at
 * `backend/internal/capabilities/{origin,protocol}.go`, where the control
 * plane needs them at ingest. This copy is the one that decides where a probe
 * is actually sent, so a divergence is not cosmetic — it is the runner dialing
 * a host the control plane would have refused. Neither copy owns the answer:
 * `capability-origin.cases.json` does, and both test suites assert against it
 * verbatim, expected reason text included.
 */
import type { Capability } from '../schemas/index.js';

/**
 * Surfaces reached over an origin, and therefore the only ones an origin has
 * anything to say about. A `cli`, `mobile` or `background` capability is not
 * exercised by pointing an HTTP client at a host.
 */
export const ORIGIN_BOUND_SURFACES: ReadonlySet<Capability['surface']> = new Set(['web', 'api']);

/** Protocol values a capability may carry. Absent is `http`. */
export const PROTOCOL_HTTP = 'http';
export const PROTOCOL_NON_HTTP = 'non_http';

export interface ResolvedOrigin {
  /** The origin to probe at. */
  readonly origin: string;
  /** True when `claimed` was refused and `origin` is the default instead. */
  readonly demoted: boolean;
  /** What was refused, for disclosure. Empty when nothing was. */
  readonly reason: string;
}

/**
 * Reduces a URL to `scheme://host[:port]` so that a trailing slash, an
 * uppercase host or an explicitly written default port all compare equal — an
 * allowlist that misses on `https://x.io/` vs `https://x.io` is an allowlist
 * that demotes correct origins.
 *
 * Anything that is not an absolute http(s) URL with a host is `null`, not a
 * best guess: a bare `mbx.example.dev` or a path like `/v1/params` must never
 * be promoted into an origin, because the promotion is where a wrong host
 * would come from. `URL.origin` already drops default ports and lowercases the
 * host; the scheme check is ours, because `ftp://files.example.dev` parses
 * cleanly and is not something this runner can probe.
 */
export function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  // An empty authority, refused before `new URL` gets to be creative about it.
  // WHATWG collapses the extra slash in "https:///v1" and reports `v1` as the
  // host — a hostname invented out of a path segment, which is the one thing
  // this function exists to never do. Go's url.Parse calls the same input
  // hostless and errors, so without this guard the two implementations
  // disagree about a string a model could plausibly write.
  if (!/^https?:\/\/(?![/?#])/i.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.hostname === '') return null;
  return url.origin;
}

/**
 * Decides which origin a capability is probed at.
 *
 * `claimed` is the capability's own `origin`, written by the comprehension
 * phase from repository evidence — so it is model-authored, and treated the
 * way this codebase treats every model-authored field. Empty means "the
 * project default", which is every capability on a single-origin product.
 *
 * A claim outside `allowed` is **demoted, not rejected**: the capability falls
 * back to `defaultOrigin` and the run discloses it, the same shape as
 * scoring's `RewrittenApplicability`. Two rules meet here and both matter. A
 * model must never be able to point the runner at a host the operator did not
 * attest — that is the SSRF boundary, and it is why the allowlist is the
 * authority rather than the claim. And a model-authored field must never fail
 * a run, which is why an unauthorized claim costs the capability its origin
 * and nothing more.
 */
export function resolveOrigin(claimed: string, allowed: readonly string[], defaultOrigin: string): ResolvedOrigin {
  if (claimed.trim() === '') {
    return { origin: defaultOrigin, demoted: false, reason: '' };
  }

  const normalizedClaim = normalizeOrigin(claimed);
  if (normalizedClaim === null) {
    return {
      origin: defaultOrigin,
      demoted: true,
      reason: `capability origin "${claimed}" is not an absolute http(s) origin; probing the project default instead`,
    };
  }

  for (const candidate of allowed) {
    // An unparseable allowlist entry admits nothing. It cannot widen what this
    // function permits, so it is skipped rather than treated as a wildcard.
    if (normalizeOrigin(candidate) === normalizedClaim) {
      return { origin: normalizedClaim, demoted: false, reason: '' };
    }
  }

  return {
    origin: defaultOrigin,
    demoted: true,
    reason: `capability origin "${claimed}" is not among the origins attested for this project; probing the project default instead`,
  };
}

export interface ClassifiedProtocol {
  /** False means the capability is blocked with `blockedReason` and never enters a batch. */
  readonly probeOverHttp: boolean;
  /** Why it was blocked. Empty when it was not. */
  readonly blockedReason: string;
  /** Why the protocol value was not understood. Empty when it was. */
  readonly demotionReason: string;
  /** True when the value was not one this function knows. */
  readonly demoted: boolean;
}

/**
 * Decides whether a capability can be probed over HTTP at all, before a
 * testing batch is built for it.
 *
 * This is the cost half of ADR 0051. A capability that cannot be reached still
 * costs a full producer turn per dimension today, and spends it inventing a
 * failure. Deciding this before the batch is built makes those turns cost
 * nothing.
 *
 * An unrecognized value is measured as HTTP and disclosed rather than allowed
 * to fail a run or silently drop a capability — model-authored, so a value
 * nobody anticipated must cost coverage nothing.
 */
export function classifyProtocol(protocol: string): ClassifiedProtocol {
  switch (protocol.trim().toLowerCase()) {
    case '':
    case PROTOCOL_HTTP:
      return { probeOverHttp: true, blockedReason: '', demotionReason: '', demoted: false };

    case PROTOCOL_NON_HTTP:
      return {
        probeOverHttp: false,
        // The reason has to describe the product's own shape. A blocked reason
        // that describes the runner ("no probe for this") reads as a platform
        // gap the operator should fix; this one is a fact about the service and
        // stays true however capable the runner gets.
        blockedReason: "This capability's service is not served over HTTP, so there is no request that could exercise it.",
        demotionReason: '',
        demoted: false,
      };

    default:
      return {
        probeOverHttp: true,
        blockedReason: '',
        demotionReason: `capability protocol "${protocol}" is not a protocol this runner recognizes; measured over HTTP`,
        demoted: true,
      };
  }
}

export interface ResolvedCapabilityOrigin {
  /** Where this capability is probed, or null for a surface no origin applies to. */
  readonly origin: string | null;
  readonly demoted: boolean;
  /** Names the capability as well as the refused origin, because this reason is read in a list of many. */
  readonly reason: string;
}

/**
 * The origin one capability is probed at, allowlist applied.
 *
 * The fallback is deliberately the *old* rule — an `api` capability to the
 * API origin when the product has a separate one, everything else to the
 * target — so a capability that names no origin, and a capability whose named
 * origin is refused, both land exactly where they would have landed before
 * this field existed. Demotion returns a capability to where it was already
 * being probed; it never sends one somewhere new.
 */
export function resolveCapabilityOrigin(
  capability: Capability,
  allowedOrigins: readonly string[],
  baseUrl: string,
  apiBaseUrl: string | undefined,
): ResolvedCapabilityOrigin {
  if (!ORIGIN_BOUND_SURFACES.has(capability.surface)) {
    return { origin: null, demoted: false, reason: '' };
  }

  const fallback =
    capability.surface === 'api'
      ? (normalizeOrigin(apiBaseUrl ?? '') ?? normalizeOrigin(baseUrl))
      : normalizeOrigin(baseUrl);
  if (fallback === null) {
    // No usable default to fall back to. Returning the unattested claim here
    // would be the one thing this function exists to prevent.
    return { origin: null, demoted: false, reason: '' };
  }

  const resolved = resolveOrigin(capability.origin ?? '', allowedOrigins, fallback);
  return {
    origin: resolved.origin,
    demoted: resolved.demoted,
    reason: resolved.demoted ? `${capability.capability_key}: ${resolved.reason}` : '',
  };
}
