/**
 * Issuing a request from *inside* the target's own origin, and remembering
 * which endpoints answered when we did (ADR 0044, the half its consequences
 * section left open).
 *
 * ## What this is for
 *
 * A product with no accounts hands the run an identity in the form of origin
 * storage: a private key the app's own JavaScript wrote and the app's own
 * JavaScript signs with. `phases/identity-reach.ts` draws the honest
 * conclusion from that — `http_request` runs in Node, cannot compute a MAC
 * over an ECDH shared secret, and so every capability on any other origin was
 * removed from the batch and reported as a coverage gap.
 *
 * That conclusion is right about `http_request` and wrong about the browser.
 * A `fetch()` evaluated in the page is not the runner asking the product a
 * question from outside; it is the product's own execution context making the
 * call. Whatever the app installed there applies to it:
 *
 *  - a `globalThis.fetch` the client replaced with a signing wrapper, which is
 *    how most E2EE web clients attach their proof — read at call time, inside
 *    the page, so a patched one is the one that runs;
 *  - a service worker mediating `fetch` and signing on the way past;
 *  - a non-extractable `CryptoKey` in IndexedDB, which page code may *use*
 *    even though nothing may serialise it — the exact key ADR 0044's last
 *    amendment found could not be carried between browsers;
 *  - cookies and CORS credentials for the origin, via `credentials: 'include'`.
 *
 * None of that is a signing scheme reimplemented in the runner, which ADR 0044
 * lists under "deliberately not done" and should stay there. The runner still
 * cannot mint a proof. It borrows an environment that already can.
 *
 * ## Why a ledger, and why it is keyed by path and not by origin
 *
 * Borrowing the environment does not *guarantee* the call was signed — the app
 * may install nothing, and then a page-context request is an unsigned request
 * with a nicer provenance. So reach stops being asserted up front and becomes
 * something the run observes: an endpoint that answered anything other than
 * "prove who you are" was demonstrably reached.
 *
 * Keying that by origin alone would be unsound in the one direction that
 * matters. A health check needs no proof, answers 200 to anybody, and would
 * witness its whole origin as reachable — after which a 401 from a genuinely
 * gated endpoint on that origin would be admitted as a product defect. That is
 * precisely the false negative ADR 0044 exists to prevent, rebuilt out of
 * better parts. So a witness covers one origin *and one path*, and a
 * capability is admitted only when its own entry points were the ones that
 * answered.
 *
 * The residual error is over-blocking: an endpoint the model never happened to
 * call, or called by a path that does not match how comprehension wrote its
 * entry point, stays blocked and shows up as a coverage gap. That is the
 * survivable half of ADR 0044's own tradeoff, and it is inherited here on
 * purpose.
 */

/**
 * The two answers that mean "you did not prove who you are", and therefore the
 * two that do not witness reach.
 *
 * Everything else does, including 5xx. That is deliberate and is the more
 * interesting half of the rule: a 500 from an endpoint means the request got
 * past the door and broke something behind it, which is a defect this run
 * should be allowed to report. Treating it as "out of reach" would suppress a
 * genuine finding in the name of a limit that did not apply.
 */
export const UNSIGNED_REJECTION_STATUSES: ReadonlySet<number> = new Set([401, 403]);

/** One witnessed endpoint, as `https://host/path`. Query and fragment are dropped — the same endpoint with different arguments is the same endpoint. */
export function reachKey(origin: string, pathname: string): string {
  return `${origin}${pathname}`;
}

/**
 * Which endpoints answered a page-context request during this batch.
 *
 * Lives for the batch, not the run: the browser is destroyed between batches
 * (`phases/testing.ts`), and a witness is a statement about a request that was
 * actually made, so carrying one into a batch that made no such request would
 * be asserting an observation nobody made.
 */
/** The slice of `PageReachLedger` a consumer needs to ask "was this endpoint reached". Structural so a test can witness with a two-line stub. */
export interface ReachWitness {
  has(origin: string, pathname: string): boolean;
}

export class PageReachLedger implements ReachWitness {
  private readonly witnessed = new Set<string>();

  /** Records that `url` answered with `status`, unless that status was a refusal to accept the caller's identity. */
  witness(url: URL, status: number): void {
    if (UNSIGNED_REJECTION_STATUSES.has(status)) return;
    this.witnessed.add(reachKey(url.origin, url.pathname));
  }

  has(origin: string, pathname: string): boolean {
    return this.witnessed.has(reachKey(origin, pathname));
  }

  /** Every witnessed endpoint, for the phase's notes — a reader is owed the list a coverage decision was made from. */
  entries(): string[] {
    return [...this.witnessed].sort();
  }

  get size(): number {
    return this.witnessed.size;
  }
}

/** What `pageFetch` is handed. A fully resolved URL: the origin allowlist is applied by the caller, never inside the page. */
export interface PageFetchRequest {
  readonly url: string;
  readonly method: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  /** Bytes of response body to bring back. Enforced in the page so a large download is never marshalled across the boundary at all. */
  readonly limit: number;
}

/** What comes back out of the page. `error` is set only when `fetch` itself rejected, in which case no status exists. */
export interface PageFetchResult {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly truncated: boolean;
  readonly error?: string;
}

/**
 * The payload evaluated inside the page.
 *
 * Serialised to source by Playwright and re-parsed in the page's realm, so it
 * closes over nothing: every value it needs arrives in `request`, and every
 * global it touches must exist in a browser. Kept in this module rather than
 * inline in `browser.ts` so it can be tested against a stub `globalThis.fetch`
 * without launching Chromium.
 *
 * `globalThis.fetch` is read at call time, not captured — a client that
 * replaced `window.fetch` with its own signing wrapper is the case this whole
 * module exists for, and hoisting the reference would route around it.
 *
 * `credentials: 'include'` because a request the page makes to its own product
 * should carry what the page carries. `redirect: 'manual'` to match
 * `http-capture.ts`: a redirect is an observation, not something to follow
 * silently past.
 */
export async function pageFetch(request: PageFetchRequest): Promise<PageFetchResult> {
  try {
    const response = await globalThis.fetch(request.url, {
      method: request.method,
      headers: request.headers ?? {},
      body: request.body,
      credentials: 'include',
      redirect: 'manual',
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      headers[name] = value;
    });
    const raw = await response.text();
    return {
      status: response.status,
      statusText: response.statusText,
      headers,
      body: raw.length > request.limit ? raw.slice(0, request.limit) : raw,
      truncated: raw.length > request.limit,
    };
  } catch (error) {
    return {
      status: 0,
      statusText: '',
      headers: {},
      body: '',
      truncated: false,
      // A page-context fetch fails for reasons a Node one does not — CORS
      // above all — and the distinction matters to the model: a CORS rejection
      // is the browser refusing to let this page see the answer, not the
      // product refusing to answer.
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
