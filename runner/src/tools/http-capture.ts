/**
 * The recording HTTP tool the testing session drives the target through.
 *
 * Two gaps close on the same mechanism, which is why it is built this way
 * rather than as a passive recorder:
 *
 * 1. **Evidence is captured, not narrated.** The runner performs the request
 *    and records the real bytes (`../evidence/recorder.ts`). A model that runs
 *    `curl` in a Bash tool call and retypes the body into its structured
 *    output produces a plausible-looking string, not an artifact — and a
 *    report that renders it as a captured response is making a claim nobody
 *    checked.
 * 2. **Method policy becomes structural.** `docs/system-gap-review-2026-08-10.md`
 *    blocks all agent-driven testing against production because "no structural
 *    action proxy currently guarantees GET/HEAD-only behavior". A prompt asking
 *    the model nicely is not a guarantee; a tool that refuses the call is. When
 *    `nonDestructiveOnly` is set, this tool cannot be made to issue a mutating
 *    method, whatever the session decides it wants to do.
 *
 * Egress is confined to the provisioned target. The tool takes a *path* and
 * resolves it against the target's base URL, so the ordinary argument cannot
 * reach an arbitrary host. A project whose API is served from its own origin
 * may configure that second origin, in which case an absolute URL onto it is
 * also accepted — still an allowlist, still built in Go from validated project
 * configuration, never from anything the model supplies.
 */
import type { CapturedEvidence, EvidenceRecorder } from '../evidence/recorder.js';
import type { TargetSessionStore } from './target-session.js';

/**
 * The slice of `AuthSession` this tool needs. Structural rather than a direct
 * import so a test can authenticate with a two-line stub, and so the tool layer
 * gains no dependency on how a session was obtained.
 */
export interface SessionAuthorization {
  authorization(signal: AbortSignal): Promise<string>;
}

/**
 * Merges the session's `Authorization` into the model's headers.
 *
 * The model's own value wins when it supplied one. That is deliberate: testing
 * that a bad token is rejected, or that an endpoint refuses anonymous access,
 * are real capabilities, and a tool that silently overwrote the header would
 * make them impossible to exercise — every negative auth test would come back
 * authenticated and pass for the wrong reason.
 */
async function withSessionAuth(
  headers: Record<string, string> | undefined,
  session: SessionAuthorization | undefined,
  signal: AbortSignal,
): Promise<Record<string, string> | undefined> {
  if (session === undefined) {
    return headers;
  }
  const supplied = Object.keys(headers ?? {}).some((name) => name.toLowerCase() === 'authorization');
  if (supplied) {
    return headers;
  }
  return { ...(headers ?? {}), authorization: await session.authorization(signal) };
}

/**
 * Attaches the run's accumulated cookies, on the same terms as the
 * `Authorization` header above: the model's own `Cookie` wins when it supplied
 * one, so "this endpoint rejects a forged session" stays a testable capability
 * rather than one the transport quietly makes pass.
 */
function withSessionCookies(
  headers: Record<string, string> | undefined,
  store: TargetSessionStore | undefined,
  url: URL,
): Record<string, string> | undefined {
  if (store === undefined) {
    return headers;
  }
  const supplied = Object.keys(headers ?? {}).some((name) => name.toLowerCase() === 'cookie');
  if (supplied) {
    return headers;
  }
  const cookie = store.cookieHeaderFor(url);
  return cookie === undefined ? headers : { ...(headers ?? {}), cookie };
}

/**
 * Whether the request as actually sent identified the caller.
 *
 * Reported back to the model on every response, because the tool adds these
 * headers on its own. A run that cannot see the difference between "this
 * endpoint allows anonymous access" and "the transport signed my request for
 * me" will file the first as a critical finding when the second is true.
 */
function carriesSession(headers: Record<string, string> | undefined): boolean {
  return Object.keys(headers ?? {}).some((name) => {
    const lower = name.toLowerCase();
    return lower === 'cookie' || lower === 'authorization';
  });
}

/**
 * Methods that cannot change server state, and the only ones a non-destructive
 * run may issue.
 *
 * OPTIONS belongs here on the same footing as GET and HEAD: RFC 9110 defines it
 * as safe and idempotent, and a preflight is the *only* way to observe a CORS
 * contract. Omitting it did not make a run safer, it made one class of
 * capability permanently unobservable — a run that cannot preflight reports
 * "blocked", which reads as a finding about the target when it is a limit of
 * this tool.
 */
export const NON_DESTRUCTIVE_METHODS = ['GET', 'HEAD', 'OPTIONS'] as const;
export const ALL_METHODS = ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/** How much of a response body is quoted back to the model. The full bytes are always stored. */
export const PREVIEW_LIMIT = 4_000;
/** Ceiling on a stored artifact. A target streaming megabytes is not evidence, it is a bill. */
export const CAPTURE_LIMIT = 256 * 1024;

/**
 * Trims a response body to `CAPTURE_LIMIT`, measured in bytes.
 *
 * It was measured in `String.length` — UTF-16 code units — while the label said
 * "bytes", so a body of multi-byte characters was stored well over the ceiling
 * it claimed to honour and the number in the artifact was wrong about its own
 * contents.
 */
function truncateToLimit(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= CAPTURE_LIMIT) {
    return text;
  }
  // A byte-boundary slice can cut a multi-byte character in half, and the
  // decode replaces that one character. Dropping it keeps the replacement
  // character — the exact artefact of corruption this path exists to
  // eliminate — from appearing in a stored body at all.
  const head = bytes.subarray(0, CAPTURE_LIMIT).toString('utf8').replace(/\uFFFD$/u, '');
  return `${head}\n\n[truncated at ${String(CAPTURE_LIMIT)} bytes of ${String(bytes.length)}]`;
}

/**
 * What the exchange artifact says where a non-text body would go.
 *
 * The exchange stays text — a request line and a header block are text, they
 * carry contracts a reader needs (CORS, caching, `content-encoding`), and they
 * are the part that can hold a credential and so must stay redactable. The
 * bytes become their own artifact beside it, and this line is the join between
 * them.
 */
function describeBinaryBody(contentType: string, size: number, bodyEvidenceID: string | null, withheld: string | null): string {
  const head = `[binary body: ${contentType}, ${String(size)} bytes]`;
  return bodyEvidenceID === null ? `${head}\n[body not stored: ${withheld ?? 'unknown reason'}]` : `${head}\n[body evidence_id: ${bodyEvidenceID}]`;
}

export interface HttpCaptureConfig {
  /** The provisioned target every request is resolved against. Nothing else is reachable. */
  readonly baseUrl: string;
  /**
   * The product's API origin, when it is served from somewhere other than
   * `baseUrl`. Absolute URLs onto this origin are permitted alongside
   * `baseUrl`; relative paths still resolve against `baseUrl`.
   */
  readonly apiBaseUrl?: string;
  /**
   * Every other origin the operator attested for this project (ADR 0051's
   * `Project.AllowedOrigins`, arriving as `TARGET_ALLOWED_ORIGINS`). Absolute
   * URLs onto these are permitted alongside `baseUrl` and `apiBaseUrl`;
   * relative paths still resolve against `baseUrl`.
   *
   * Two origins was enough for a product whose API lives on its own host. It
   * is not enough for a product that is several services, and probing the
   * wrong one fails silently: the request comes back as another service's 404,
   * another service's 401, or a single-page app shell with 200 and text/html,
   * every one of which reads as a finding about the product.
   *
   * This widens how many entries the allowlist may hold. It does not widen who
   * decides them: these come from validated project configuration, a
   * capability's model-authored `origin` is checked *against* this list rather
   * than added to it, and nothing in a requested path can extend it.
   */
  readonly allowedOrigins?: readonly string[];
  /** When true, a mutating method is refused rather than attempted (PRD §10.4). */
  readonly nonDestructiveOnly: boolean;
  /**
   * The live session established at provisioning, when the run is credentialed.
   *
   * Requests carry it automatically. The alternative — telling the model the
   * token and trusting it to attach it — would put a live credential in the
   * prompt, the transcript and every stored fixture, which is exactly what the
   * redaction layer exists to prevent. Injecting at the transport keeps the
   * token in one place that never gets serialized.
   */
  readonly session?: SessionAuthorization;
  /**
   * The run's cookie jar, shared with the browser (`./target-session.ts`).
   *
   * Node's `fetch` has none of its own, so without this a login performed
   * through this tool is forgotten by the very next call — see that module's
   * doc. Absent means the tool behaves exactly as it did before: no cookie is
   * stored, none is sent.
   */
  readonly sessionStore?: TargetSessionStore;
  readonly recorder: EvidenceRecorder;
  /** Per-request ceiling. */
  readonly timeoutMs?: number;
  /** Injected so no test makes a real network call. */
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** One tool call's result: the text the model sees, and whether it was a refusal/failure. */
function outcome(text: string, isError = false): HttpToolOutcome {
  return { text, isError };
}

/**
 * Resolves `path` against the target, refusing anything that would leave the
 * origins the run is permitted to touch. `new URL(path, base)` treats an
 * absolute URL in `path` as a replacement rather than a suffix, so the origin
 * has to be re-checked after resolution — the check is on the result, not on
 * the input's shape, because input shapes have more spellings than a validator
 * will think of.
 *
 * `baseUrl` may be a single origin or several. Several is how a product whose
 * API is served from its own host is reachable at all: a relative path still
 * resolves against the *first* (the web target, so `/pricing` keeps meaning
 * what it always meant), while an absolute URL is admitted if it lands on any
 * permitted origin. Widening is deliberate and bounded — the permitted set is
 * built from validated project configuration in Go, never from anything the
 * model supplies, so this stays an allowlist that happens to have two entries
 * rather than a check the model can talk its way past.
 *
 * Before this, an SPA's CDN made the failure mode invisible rather than loud:
 * a request for `/health` aimed at the web origin returns 200 text/html (the
 * SPA shell) instead of failing, so a run could not distinguish "no such
 * endpoint" from "wrong origin". Run dd0d91df lost 44 api:* capabilities to
 * exactly that, reported as 44 separately-worded blocks (issue #150).
 */
export function resolveTargetUrl(baseUrl: string | readonly string[], path: string): URL | null {
  const candidates = (typeof baseUrl === 'string' ? [baseUrl] : baseUrl).filter((u) => u.length > 0);
  const permitted: URL[] = [];
  for (const candidate of candidates) {
    try {
      permitted.push(new URL(candidate));
    } catch {
      // A malformed configured origin is skipped rather than fatal: the
      // remaining origins still constrain the run, and an empty permitted set
      // resolves to null below, which is the same refusal as before.
    }
  }
  const primary = permitted[0];
  if (primary === undefined) {
    return null;
  }
  let resolved: URL;
  try {
    resolved = new URL(path, primary);
  } catch {
    return null;
  }
  return permitted.some((base) => resolved.origin === base.origin) ? resolved : null;
}

/**
 * The lines that tell the model a response refused *this run* rather than
 * describing the product.
 *
 * Two statuses mean exactly that, and a producer reading only the number gets
 * both of them wrong in the same direction. Example disproved two findings of
 * run e315b7bb that were this mistake twice: a High filed against a correct
 * 429 carrying a Retry-After, and a Critical filed against a flow the run
 * never authenticated its way into.
 *
 * `backend/internal/runs/turned_away.go` demotes such a finding after the
 * fact, from the call record rather than from prose, so the score is safe
 * either way. This is here for what a later demotion cannot recover: the turns
 * spent inventing a mechanism for a failure that did not happen, and the
 * capability that could have been retried inside the same session instead.
 *
 * Deliberately silent on an authenticated 401/403 — a product refusing an
 * identity it issued itself is the opposite finding, and the one a customer is
 * paying to be told about.
 */
export function describeRefusal(status: number, headers: Headers, sentWithSession: boolean): string[] {
  if (status === 429) {
    // Read from the response, not asked of the model. The header is the
    // target's own answer to "when should I come back", and it is the one
    // fact that turns a dead end into a capability this session can still
    // test. The control plane cannot see it — EvidenceCall carries no headers
    // on purpose — so this is the only place it is ever available.
    const retryAfter = headers.get('retry-after');
    return [
      '',
      `The target rate-limited this request${retryAfter === null ? '' : ` and asked for ${retryAfter}s (Retry-After: ${retryAfter})`}.`,
      'That is its rate limiter working, not a defect: this response describes how fast we called, not what the capability does.',
      'Wait, then retry. If it keeps refusing, emit a BLOCKED: checkpoint for the capability and file no finding — a run that was throttled measured nothing.',
    ];
  }
  if ((status === 401 || status === 403) && !sentWithSession) {
    return [
      '',
      'This call carried no session, so a refusal is the target behaving correctly and says nothing about the capability.',
      'Re-send it with the run\'s session before concluding anything. If you have no credential that works here, emit a BLOCKED: checkpoint and file no finding.',
    ];
  }
  return [];
}

/** Renders one exchange as the text the artifact stores — request line, response status, headers, body. */
/**
 * Response headers as sorted `name: value` lines.
 *
 * Sorted rather than in wire order so that two runs against the same endpoint
 * produce byte-identical header blocks — a diff between them is then a change
 * in the target, not a reshuffle by its server.
 */
function renderHeaderLines(headers: ExchangeHeaders): readonly string[] {
  const entries = headers instanceof Headers ? [...headers.entries()] : Object.entries(headers);
  return entries.map(([name, value]) => `${name}: ${value}`).sort();
}

/**
 * Either shape a response's headers arrive in: `Headers` from a `fetch` this
 * process made, a plain record from one the *page* made and marshalled back
 * across the Playwright boundary (`./page-request.ts`). Both render into the
 * same artifact text on purpose — a reader comparing the two clients' evidence
 * should be looking at a difference in the product, not in the formatter.
 */
export type ExchangeHeaders = Headers | Record<string, string>;

export function renderExchange(
  method: string,
  url: URL,
  status: number,
  statusText: string,
  headers: ExchangeHeaders,
  body: string,
): string {
  const headerLines = renderHeaderLines(headers);
  return [
    `${method} ${url.pathname}${url.search}`,
    '',
    `HTTP ${String(status)} ${statusText}`,
    ...headerLines,
    '',
    body,
  ].join('\n');
}

/**
 * Builds the in-process MCP server exposing `http_request`. Returns the
 * server config `buildQueryOptions` passes through to the SDK, or null when
 * there is no reachable target — a session with no target must not be handed a
 * tool that cannot work, because a tool that always errors teaches the model
 * to stop using it and fall back to Bash.
 */
/** The arguments `http_request` accepts, independent of how a provider delivered them. */
export interface HttpRequestArgs {
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  /**
   * Send with no session at all — no run cookie, no bearer token.
   *
   * Required for any negative authorization test. Without it a request the
   * model *intends* to be anonymous still carries whatever session the run has
   * accumulated, comes back 200, and reads as "this endpoint needs no auth"
   * when the endpoint in fact rejects a genuine anonymous caller.
   */
  readonly anonymous?: boolean;
}

/** One `http_request` call's result: the text the model sees, and whether it was a refusal/failure. */
export interface HttpToolOutcome {
  readonly text: string;
  readonly isError: boolean;
}

/**
 * The provider-neutral `http_request` implementation.
 *
 * Extracted from `createHttpCaptureServer` so the Claude MCP adapter and the
 * Gemini function-calling adapter share one copy of it. That matters more
 * here than anywhere else in the runner: this function is where the
 * non-destructive method policy is *enforced* (not requested in a prompt),
 * where origin containment keeps a session token from reaching a
 * model-named third-party host, and where the evidence id a finding may
 * cite is minted. Two providers running two copies of that logic is two
 * chances for them to disagree about what is allowed.
 *
 * Returns `null` when the target has no resolvable origin, exactly as
 * before — a run with no target gets no tool rather than a tool that fails
 * at call time.
 */
export interface HttpCaptureRuntime {
  readonly description: string;
  readonly allowedMethods: readonly string[];
  run(args: HttpRequestArgs): Promise<HttpToolOutcome>;
}

export function createHttpCaptureRuntime(config: HttpCaptureConfig): HttpCaptureRuntime | null {
  const permittedOrigins = [config.baseUrl, config.apiBaseUrl ?? '', ...(config.allowedOrigins ?? [])].filter(
    (u) => u.length > 0,
  );
  if (resolveTargetUrl(permittedOrigins, '/') === null) {
    return null;
  }
  const fetchImpl = config.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const allowedMethods = config.nonDestructiveOnly ? NON_DESTRUCTIVE_METHODS : ALL_METHODS;

  const description =
    `Send an HTTP request to the target under test and capture the exchange as durable evidence. ` +
      `Allowed methods: ${allowedMethods.join(', ')}. ` +
      `Use this instead of curl: only requests made through this tool produce an evidence_id, and a finding ` +
      `may only cite an evidence_id this tool returned. Paths are relative to the target's base URL. ` +
      `Once the run has signed in, every request carries that session automatically; pass "anonymous": true to send ` +
      `one without it, which is the only way to establish what an unauthenticated caller can reach.` +
      (config.apiBaseUrl === undefined || config.apiBaseUrl.length === 0
        ? ''
        : ` This product's HTTP API is served from a different origin: ${config.apiBaseUrl}. ` +
          `A relative path still resolves against the web target, so to reach an API endpoint pass the ` +
          `absolute URL (e.g. "${config.apiBaseUrl.replace(/\/+$/, '')}/health"). Requesting an API path ` +
          `relative to the web target will not error — a single-page app's CDN answers unknown paths with ` +
          `200 and the HTML shell — so an HTML body where you expected JSON means you aimed at the wrong ` +
          `origin, not that the endpoint is missing.`);

  return {
    description,
    allowedMethods,
    async run(args: HttpRequestArgs): Promise<HttpToolOutcome> {
      const method = args.method.toUpperCase();
      if (!(allowedMethods as readonly string[]).includes(method)) {
        // Refused, not attempted. This is the guarantee the production gate
        // needs: the policy is enforced where the request would be made, not
        // asked for in a prompt the model may reinterpret.
        return outcome(
          `Refused: ${method} is not permitted for this run. This target is under a non-destructive policy, ` +
            `so only ${NON_DESTRUCTIVE_METHODS.join(', ')} requests may be issued. Report the capability as ` +
            `blocked rather than attempting to work around this.`,
          true,
        );
      }

      const url = resolveTargetUrl(permittedOrigins, args.path);
      if (url === null) {
        return outcome(
          `Refused: "${args.path}" does not resolve inside the target under test. Only paths on the target are reachable.`,
          true,
        );
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        // Safe to attach unconditionally: `resolveTargetUrl` returned non-null
        // above, so the request is already proven to land on a permitted
        // origin. A token can therefore never be sent to a third-party host
        // the model named.
        const headers =
          args.anonymous === true
            ? args.headers
            : withSessionCookies(
                await withSessionAuth(args.headers, config.session, controller.signal),
                config.sessionStore,
                url,
              );
        const sentWithSession = carriesSession(headers);
        const response = await fetchImpl(url, {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? undefined : args.body,
          signal: controller.signal,
          redirect: 'manual',
        });

        // Before the recorder sees anything. This response may be the one that
        // established the session, in which case its own `Set-Cookie` header
        // is a live credential and is about to be written into a stored
        // artifact — `capture` announces the value to the redaction set, so
        // the artifact below is redacted rather than retroactively unfixable.
        config.sessionStore?.capture(response.headers, url);

        // The bytes exactly as they arrived, decoded by nobody yet.
        //
        // `await response.text()` stood here, and it is lossy in a way nothing
        // downstream can detect or undo: it decodes as UTF-8 and substitutes
        // U+FFFD for every sequence that is not valid UTF-8. A run that
        // fetched a wasm module stored 327,565 bytes of which 28.8% were that
        // one replacement character, labelled `application/wasm` — and because
        // the digest is taken after the damage, the artifact verified against
        // itself while being unrecoverable. `BodyEncoding` in
        // `../evidence/recorder.ts` already described this failure precisely,
        // for screenshots; this path simply never took the binary-safe route
        // that was built beside it.
        const bytes = Buffer.from(await response.arrayBuffer());
        const contentType = response.headers.get('content-type') ?? 'text/plain';
        const summary = `${method} ${url.pathname}${url.search} → ${String(response.status)}`;
        // The same four facts the summary formats into prose, kept as
        // structure so a reader can be shown the call this run actually
        // issued rather than the model's account of it. Taken from the
        // resolved URL and the real response, so none of it is model-authored
        // — `args.path` never reaches here unresolved.
        const call = {
          method,
          path: `${url.pathname}${url.search}`,
          status: response.status,
          authenticated: sentWithSession,
        };

        // The round trip decides, not the declared content type.
        //
        // A body is safe to store as text exactly when decoding and re-encoding
        // it returns the byte sequence we started with, because that is what it
        // means for the decode to have lost nothing. Branching on `Content-Type`
        // instead would trust the target's own label — and a server that serves
        // binary under `text/plain`, or a format nobody put on a list, is the
        // case that produced the corrupt artifact in the first place. A target
        // cannot mislabel its way past this check.
        const asText = bytes.toString('utf8');
        const storableAsText = Buffer.from(asText, 'utf8').equals(bytes);

        let captured: CapturedEvidence;
        if (storableAsText) {
          captured = config.recorder.record({
            kind: 'api_response',
            contentType,
            summary,
            body: renderExchange(method, url, response.status, response.statusText, response.headers, truncateToLimit(asText)),
            call,
          });
        } else {
          // Two artifacts, because a binary exchange is two different things: a
          // text envelope that must stay redactable, and bytes that must stay
          // exact. Storing them as one would force a choice between an artifact
          // that is not the resource and an artifact that cannot be scrubbed.
          //
          // The body is stored only when it can be stored *whole and clean*.
          // A truncated binary is not a smaller piece of evidence, it is a file
          // that no longer verifies against the resource it claims to be, and
          // an unredactable body carrying the run's own session token is a
          // credential written to durable storage. In both cases the envelope
          // says so, which is worth more than a plausible-looking artifact that
          // is silently neither.
          const withheld =
            bytes.length > CAPTURE_LIMIT
              ? `exceeds the ${String(CAPTURE_LIMIT)}-byte capture ceiling, and a partial binary would not verify against the resource`
              : config.recorder.carriesKnownSecret(bytes)
                ? 'carries a credential this run knows about, and binary bytes cannot be redacted without corrupting them'
                : null;
          const body =
            withheld === null
              ? config.recorder.recordBinary({ kind: 'api_response', contentType, summary: `${summary} (body)`, bytes, call })
              : null;
          captured = config.recorder.record({
            kind: 'api_response',
            contentType: 'text/plain',
            summary,
            body: renderExchange(
              method,
              url,
              response.status,
              response.statusText,
              response.headers,
              describeBinaryBody(contentType, bytes.length, body?.evidence_id ?? null, withheld),
            ),
            call,
          });
        }

        // The model is handed the id and a preview. It never supplies content,
        // so there is no path by which a finding's evidence is something the
        // model wrote rather than something the target sent.
        // Built from the *stored* artifact, not from the raw bytes. `record`
        // redacts before it hashes, so `captured.body` is the redacted text
        // while `stored` is not. Previewing `stored` handed the model a
        // credential the artifact itself had been careful to strip — and put
        // it in the session transcript, which is recorded as a fixture — for a
        // secret the recorder had already been told about. A session cookie
        // minted mid-run reaches `knownSecrets` through
        // `tools/target-session.ts` precisely so it never lands anywhere
        // durable; this was the one path back out.
        const redacted = captured.body;
        const preview = redacted.length > PREVIEW_LIMIT ? `${redacted.slice(0, PREVIEW_LIMIT)}\n[preview truncated]` : redacted;
        return outcome(
          [
            `HTTP ${String(response.status)} ${response.statusText}`,
            `evidence_id: ${captured.evidence_id}`,
            `Cite this exact evidence_id in any finding this request supports.`,
            sentWithSession
              ? 'Sent WITH the run\'s session. This says nothing about anonymous access — re-send with "anonymous": true before concluding an endpoint needs no authentication.'
              : 'Sent with NO session, so this is what an unauthenticated caller sees.',
            ...describeRefusal(response.status, response.headers, sentWithSession),
            '',
            // Whole contracts live only in headers — CORS, caching, redirects,
            // content negotiation, rate limits, cookie flags. They were being
            // written to the stored artifact and withheld from the one reader
            // who decides whether a capability passed, so a run could hold the
            // proof and still report the capability unobservable.
            ...renderHeaderLines(response.headers),
            '',
            preview,
          ].join('\n'),
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        // A failed request is a real observation about the target, so it is
        // reported plainly — but nothing is recorded, because there is no
        // exchange to store and an artifact describing our own client error
        // would be evidence about us, not about the product.
        return outcome(`Request failed: ${method} ${url.pathname}${url.search} — ${reason}`, true);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
