/**
 * `mode-b` `EnvironmentProvider` — a user-supplied deployed URL (PRD §7.2
 * Mode B). The repo is still cloned for comprehension elsewhere in the
 * pipeline (`runner/src/repo/`); this provider never executes it — it
 * only readiness-checks the URL the user already pointed the run at.
 *
 * `provision()` sequences DNS -> TCP -> HTTP -> (optional) login smoke
 * inside a single 120s timebox (default; see `DEFAULT_TIMEOUT_MS`) and
 * never throws — every failure mode (unreachable, non-2xx/3xx, failed
 * login, timeout, bad config) comes back as a `ProvisioningFailure`.
 */
import { checkDns, checkHttp, checkIdentityMint, checkLoginSmoke, checkTcp, DeadlineExceeded, defaultDnsLookup, defaultLoginSmokeCheck, isMagicLinkCredentials, isSelfProvisionedCredentials, withDeadline } from './readiness.js';
import type { DnsLookupFn, FetchFn, IdentityMintCheck, LoginSmokeCheck, ModeBCredentials } from './readiness.js';
import type { OnboardingAgent } from './onboarding.js';
import type { RetainedBrowser } from '../tools/browser.js';
import type { StoredCookie, StoredOriginState } from '../tools/target-session.js';
import { acquireMagicLinkSession, buildMagicLinkRefresh, MagicLinkFailed } from './magic-link.js';
import type { MailboxReader } from './mailbox.js';
import { AuthSession } from './session.js';
import { normalizeOrigin } from '../phases/capability-origin.js';
import type { EnvironmentProvider, NonProductionAttestation, ProvisioningFailure, ProvisioningFailureReason, ReadinessCheckResult, ResolvedAuthState, TargetEnv } from './types.js';

/** PRD §7.2 / acceptance criterion 3: the overall provisioning timebox. */
export const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Headroom kept between the mail wait's own deadline and the provisioning
 * deadline that contains it.
 *
 * `acquireMagicLinkSession` writes the one sentence an operator can act on
 * when a passwordless login goes nowhere: no message carrying a token link
 * arrived, so either the product did not send it, it went to a different
 * address, or the link names a different query parameter. Until this reserve
 * existed that sentence was unreachable in production. The mail wait's budget
 * defaulted to `DEFAULT_MAIL_TIMEOUT_MS`, which is this module's entire
 * timebox, so the enclosing `withDeadline` — started later, with whatever the
 * DNS, TCP and HTTP checks had already spent taken off — always aborted first.
 * A dead heat lost too: `withDeadline` rewrites whatever error it catches into
 * `DeadlineExceeded` once its own signal has aborted.
 *
 * So every run against a magic-link product whose mail never arrived reported
 * `provisioning_timeout: Provisioning did not complete within the 120000ms
 * timebox`, which names the clock rather than the cause, and then blocked all
 * of its capabilities behind that. offermettle's runs on 2026-09-06 spent
 * 120.01s doing exactly that, twice, and the second report was as silent about
 * why as the first.
 *
 * The reserve has to cover a poll interval plus the poll in flight when the
 * budget runs out, because the loop only tests its own deadline between polls.
 */
export const MAGIC_LINK_MAIL_RESERVE_MS = 10_000;

export interface ModeBProviderConfig {
  readonly baseUrl: string;
  /** Optional second origin serving the product's HTTP API — see ProvisionedTargetEnv.apiBaseUrl. */
  readonly apiBaseUrl?: string;
  /** Every other origin the operator attested for this project — see ProvisionedTargetEnv.allowedOrigins (ADR 0051). */
  readonly allowedOrigins?: readonly string[];
  /** Optional — when supplied, `provision()` runs a login smoke check and, on success, resolves a `'credentialed'` auth state. */
  readonly credentials?: ModeBCredentials;
  /**
   * Names — never values — of credentials the project has configured that no
   * credential shape recognises. Non-empty means the operator asked for an
   * authenticated run and `modeBCredentials` could not build one, so
   * `provision()` fails with `invalid_configuration` instead of resolving
   * `anonymous`.
   *
   * This exists because the silent downgrade is indistinguishable, in the
   * report, from a product whose every page really is public. Run
   * dc3cc5d4 (2026-08-27) measured 98 example-math capabilities as a logged-out
   * visitor and blocked ~30 of them on a sign-in redirect, and nothing in the
   * run said the platform had never attempted a login — the blocks read as
   * the product's fault. `dispatch.credentialEnv` already refuses to drop a
   * credential silently, and for exactly this reason; this is the same rule
   * one layer up, where the names are matched to a shape.
   */
  readonly unrecognizedCredentialNames?: readonly string[];
  readonly attestation: NonProductionAttestation;
  readonly targetEnvironment?: 'non_production' | 'production';
  readonly nonDestructiveOnly?: boolean;
  /**
   * The project's `production_authorization`. Lets a production target run
   * with mutating methods; without it a production target is inspection-only.
   */
  readonly productionAuthorized?: boolean;
  /** Overrides `DEFAULT_TIMEOUT_MS`. Tests use a short value; production callers should leave this unset. */
  readonly timeoutMs?: number;
}

/** Injectable seams — every field defaults to the real implementation; tests override individual ones without a network. */
export interface ModeBProviderDeps {
  readonly dnsLookup?: DnsLookupFn;
  readonly fetchFn?: FetchFn;
  readonly loginSmokeCheck?: LoginSmokeCheck;
  /**
   * Where a passwordless login's email is read from. Required only for
   * `magic_link` credentials — without it, such a login cannot complete and
   * `provision()` fails with `login_smoke_failed` rather than silently
   * downgrading the run to anonymous.
   */
  readonly mailbox?: MailboxReader;
  /**
   * How a no-login product's identity is minted and observed. Defaults to the
   * real browser-driven check in `./self-provisioned.js`, which is imported
   * lazily there so a run against a product with a login never resolves
   * Playwright at all.
   */
  readonly identityMintCheck?: IdentityMintCheck;
  /**
   * Drives a no-login product's first-run screen when loading the app mints
   * nothing by itself. Absent means the identity check stays load-only, which
   * is the correct degradation rather than a gap: a product that needs
   * onboarding then fails provisioning with a reason that says so, instead of
   * a run silently proceeding without the identity it was supposed to hold.
   *
   * Separate from `identityMintCheck` because they compose — the default check
   * is what knows how to open a browser and read storage, and this is what
   * knows how to get past a screen once it is open.
   */
  readonly onboardingAgent?: OnboardingAgent;
}

function failure(reason: ProvisioningFailureReason, message: string, readinessChecks: readonly ReadinessCheckResult[]): ProvisioningFailure {
  return { status: 'provisioning_failed', reason, message, readinessChecks };
}

/**
 * The state a run lands in when a login was asked for, attempted, and did not
 * happen.
 *
 * This used to be `failure('login_smoke_failed', …)`, which stopped
 * provisioning and blocked every capability in the map. That answer was right
 * about one thing and wrong about the rest: nothing behind the login can be
 * measured, but a product is not only what is behind its login. offermettle's
 * run on 2026-09-06 blocked all 54 of its capabilities — including its pricing
 * page, its four public calculators, its blog reads, its lead capture and its
 * health check, none of which need an account — because one inbox never
 * received one email. The report carried no visual, usability, performance or
 * security score either, for a marketing site that was up and serving the
 * whole time.
 *
 * So the run continues, and the truth about the login travels with it in the
 * state rather than being lost with the environment. `loginVerified: false`
 * and the quoted reason are what the testing phase reads to block the gated
 * capabilities with an accurate cause, and what the report shows instead of a
 * score it did not earn.
 *
 * What this deliberately does **not** do is let an anonymous caller loose on
 * the whole map. A capability is exercised only where its own map says it
 * needs no session; everything else is blocked. Attempting a gated endpoint
 * without a session and scoring the 401 is the exact false negative ADR 0044
 * was written to remove, and it does not become acceptable because the reason
 * for having no session changed.
 */
function loginFailedState(detail: string): ResolvedAuthState {
  return { kind: 'login_failed', loginVerified: false, detail };
}

function invalidConfig(message: string): ProvisioningFailure {
  return failure('invalid_configuration', message, []);
}

/** Validates `config` up front and returns the parsed base URL, or `undefined` alongside a `ProvisioningFailure` explaining why. */
function parseConfig(config: ModeBProviderConfig): { url: URL } | { failure: ProvisioningFailure } {
  if (config.baseUrl.trim().length === 0) {
    return { failure: invalidConfig('Mode B requires a base_url; none was supplied.') };
  }
  let url: URL;
  try {
    url = new URL(config.baseUrl);
  } catch {
    return { failure: invalidConfig(`base_url "${config.baseUrl}" is not a valid absolute URL.`) };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { failure: invalidConfig(`base_url "${config.baseUrl}" must be http(s); got "${url.protocol}".`) };
  }
  if (config.attestation.signedBy.trim().length === 0 || config.attestation.signedAt.trim().length === 0 || config.attestation.statement.trim().length === 0) {
    return { failure: invalidConfig('Mode B requires a complete non-production attestation (signed_by, signed_at, statement) — none, or an incomplete one, was supplied.') };
  }
  // A production target is inspection-only unless its operator has explicitly
  // authorized more. `productionAuthorized` is the project's
  // `production_authorization` flag, which until now was checked only when
  // deciding whether a project could name a production URL at all — so an
  // authorized target still ran read-only and every capability behind a POST,
  // PATCH or DELETE came back blocked.
  //
  // The refusal stays for the unauthorized case, and deliberately stays here
  // rather than being left to the control plane: this process is what actually
  // issues the requests, and a guard that lives only in the caller is a guard
  // this file cannot rely on.
  if (
    config.targetEnvironment === 'production' &&
    config.nonDestructiveOnly !== true &&
    config.productionAuthorized !== true
  ) {
    return {
      failure: invalidConfig(
        'Production targets require an explicit non-destructive-only action policy, or production_authorization on the project.',
      ),
    };
  }
  if (config.credentials === undefined && (config.unrecognizedCredentialNames?.length ?? 0) > 0) {
    const names = [...(config.unrecognizedCredentialNames ?? [])].sort().join(', ');
    return {
      failure: invalidConfig(
        `This project configures credentials (${names}) that no supported login method uses, so the run could not sign in. ` +
          'Configure one of: `login_email` (with `mailbox_api_key`) for a passwordless product, `username` and `password` for a ' +
          'password form, or `login_method=self_provisioned` for a product with no login. Provisioning fails here rather than ' +
          'proceeding signed out, because every capability behind the login would otherwise be measured as a logged-out visitor ' +
          "and reported as the product's own failure.",
      ),
    };
  }
  if (config.credentials !== undefined) {
    if (isMagicLinkCredentials(config.credentials)) {
      if (config.credentials.email.trim().length === 0) {
        return {
          failure: invalidConfig(
            'This project signs in with an emailed link, but no AgentDraft inbox is connected for its tenant, so there is ' +
              'no address to send the link to. Connect one in Settings → Integrations and run again.',
          ),
        };
      }
    } else if (isSelfProvisionedCredentials(config.credentials)) {
      // Nothing to validate: a no-login product supplies no secret, and both
      // of its fields are optional with working defaults. The check that this
      // configuration is *right* is the identity check itself, which is the
      // only thing that can tell a product that mints an identity from one
      // that was simply pointed at the wrong origin.
    } else if (config.credentials.username.trim().length === 0 || config.credentials.password.trim().length === 0) {
      return { failure: invalidConfig('Mode B credentials were supplied but username/password is empty.') };
    }
  }
  return { url };
}

export class ModeBEnvironmentProvider implements EnvironmentProvider {
  readonly kind = 'mode-b' as const;

  private readonly dnsLookup: DnsLookupFn;
  private readonly fetchFn: FetchFn;
  private readonly loginSmokeCheck: LoginSmokeCheck;
  private readonly mailbox: MailboxReader | undefined;
  private readonly identityMintCheck: IdentityMintCheck | undefined;
  private readonly onboardingAgent: OnboardingAgent | undefined;
  private acquiredSession: AuthSession | undefined;
  private mintedIdentity: readonly StoredOriginState[] = [];
  private loginCookies: readonly StoredCookie[] = [];
  /**
   * The browser the client minted in, held open because the identity cannot
   * leave it. Undefined for every product whose identity survives a snapshot.
   */
  private retainedBrowser: RetainedBrowser | undefined;

  constructor(
    private readonly config: ModeBProviderConfig,
    deps: ModeBProviderDeps = {},
  ) {
    this.dnsLookup = deps.dnsLookup ?? defaultDnsLookup;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.loginSmokeCheck = deps.loginSmokeCheck ?? defaultLoginSmokeCheck;
    this.mailbox = deps.mailbox;
    this.onboardingAgent = deps.onboardingAgent;
    this.identityMintCheck = deps.identityMintCheck;
  }

  /**
   * The identity this run's target minted for itself, when the product has no
   * accounts (ADR 0044) — as origin storage for `phases/testing.ts` to seed
   * each batch's browser with.
   *
   * On the provider for exactly the reason `session()` is: for an
   * E2E-encrypted product these values are a private key, and a `TargetEnv` is
   * serialized into the hand-off and the report. Empty for every other kind of
   * product.
   */
  /** The cookies the completed login set — see `EnvironmentProvider.sessionCookies`. */
  sessionCookies(): readonly StoredCookie[] {
    return this.loginCookies;
  }

  identityState(): readonly StoredOriginState[] {
    return this.mintedIdentity;
  }

  /**
   * The live context a no-login product's identity lives in, when it could not
   * be carried out of one.
   *
   * Set only by the identity check, and only when its hand-off rehearsal
   * *disproved* portability. See `EnvironmentProvider.identityBrowser` for why
   * the snapshot in `identityState()` is not enough for such a product, and
   * `teardown()` for who ends it.
   */
  identityBrowser(): RetainedBrowser | undefined {
    return this.retainedBrowser;
  }

  /**
   * The live session `provision()` established, if any.
   *
   * Exposed here rather than on the returned `TargetEnv` because a `TargetEnv`
   * is serialized into the hand-off and the report, and this holds a bearer
   * token for the product under test. `ResolvedAuthState` documents that it
   * never carries a raw credential; keeping the session on the provider is
   * what makes that true while still letting the tool layer authenticate.
   */
  session(): AuthSession | undefined {
    return this.acquiredSession;
  }

  /**
   * Every attested origin other than the base URL, deduplicated and in a
   * stable order. `apiBaseUrl` is included because it is exactly as capable of
   * being down as any origin ADR 0051 added, and it never had a readiness
   * check of its own either.
   */
  private secondaryOrigins(): string[] {
    const baseOrigin = normalizeOrigin(this.config.baseUrl);
    const seen = new Set<string>();
    const origins: string[] = [];
    for (const candidate of [this.config.apiBaseUrl ?? '', ...(this.config.allowedOrigins ?? [])]) {
      const normalized = normalizeOrigin(candidate);
      if (normalized === null || normalized === baseOrigin || seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      origins.push(normalized);
    }
    return origins;
  }

  async provision(): Promise<TargetEnv> {
    const parsed = parseConfig(this.config);
    if ('failure' in parsed) {
      return parsed.failure;
    }
    const { url } = parsed;
    const hostname = url.hostname;
    const port = url.port !== '' ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;

    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadlineAt = Date.now() + timeoutMs;
    const checks: ReadinessCheckResult[] = [];
    const remaining = (): number => deadlineAt - Date.now();
    // What provisioning was waiting on, for the timeout message to name.
    //
    // `checks` cannot answer this: a check only lands there once it has
    // returned, so the one that ran the clock out is precisely the one
    // missing. Assigned before each await and never cleared, because the
    // only reader is the `DeadlineExceeded` branch below and the last
    // assignment before the throw is exactly what it wants.
    let inFlight = 'configuration';

    try {
      inFlight = 'DNS';
      const dns = await checkDns(hostname, remaining(), this.dnsLookup);
      checks.push(dns);
      if (!dns.ok) {
        return failure('dns_unresolved', `DNS resolution failed for "${hostname}": ${dns.detail}`, checks);
      }

      inFlight = 'TCP';
      const tcp = await checkTcp(hostname, port, remaining());
      checks.push(tcp);
      if (!tcp.ok) {
        return failure('tcp_unreachable', `TCP connection to ${hostname}:${String(port)} failed: ${tcp.detail}`, checks);
      }

      inFlight = 'HTTP';
      const http = await checkHttp(this.config.baseUrl, remaining(), this.fetchFn);
      checks.push(http);
      if (!http.ok) {
        return failure('http_non_2xx_3xx', `${this.config.baseUrl} did not respond with HTTP 2xx/3xx: ${http.detail}`, checks);
      }

      // ADR 0051 item 5. A product that is several services has several
      // origins that can be down independently, and before this the run
      // learned that from the first capability that needed one — as a finding
      // about the product, because a request to a host that is not answering
      // looks exactly like a broken endpoint.
      //
      // Once per *distinct* origin, not once per capability: five requests for
      // Example's 155 capabilities. Deduplicated by normalized origin so the
      // same host written with a trailing slash, a different case, or an
      // explicit default port is not probed twice.
      //
      // A failure here is recorded, never fatal, and deliberately does not
      // block the capabilities on that origin either. Two separate reasons,
      // and the second is the important one.
      //
      // First: the base URL is the target, so a target that is not answering
      // is a provisioning failure — but a secondary origin that is down leaves
      // the rest of the product perfectly testable, and failing the whole run
      // would trade one wrong finding for no report at all.
      //
      // Second: this check is not strong enough to block on. `checkHttp` wants
      // 2xx/3xx on `/`, and a service origin answering 404 there is completely
      // ordinary — bootstrap.example.dev serves GET /v1/params and very
      // plausibly nothing at its root. Blocking a capability because its
      // origin's root path 404s would be the same false negative in a new
      // place: a healthy service reported as untested, or worse, a healthy
      // service reported as down. So this is advisory. It tells a reader which
      // origin was already refusing connections when a finding against it
      // shows up, which is the question they would otherwise have no way to
      // answer.
      for (const origin of this.secondaryOrigins()) {
        inFlight = `HTTP (${origin})`;
        const secondary = await checkHttp(origin, remaining(), this.fetchFn);
        checks.push({ ...secondary, detail: `${origin}: ${secondary.detail}` });
      }

      let authState: ResolvedAuthState = { kind: 'anonymous', loginVerified: false };
      const credentials = this.config.credentials;
      if (credentials !== undefined) {
        // Credentials go to the origin that serves the API, not the one that
        // serves the pages. On a target whose API has its own host, POSTing a
        // login at the web origin reaches the SPA's static host, which answers
        // unknown paths with 200 and the app shell — so the check would score a
        // shell as a login. Falls back to baseUrl for same-origin targets.
        const authBaseUrl =
          this.config.apiBaseUrl !== undefined && this.config.apiBaseUrl.trim().length > 0
            ? this.config.apiBaseUrl.trim()
            : this.config.baseUrl;

        if (isSelfProvisionedCredentials(credentials)) {
          // The identity is minted against the origin that serves the *app*,
          // not the one that serves the API. That is the opposite of the
          // magic-link and password branches below, and deliberately so: those
          // present a secret to an auth endpoint, whereas here the client's own
          // code is what creates the identity, and that code only runs when the
          // page is loaded from the web origin.
          const identityMintCheck =
            this.identityMintCheck ??
            (await import('./self-provisioned.js')).createIdentityMintCheck(
              this.onboardingAgent === undefined ? {} : { onboardingAgent: this.onboardingAgent },
            );
          inFlight = 'identity mint';
          const minted = await checkIdentityMint(this.config.baseUrl, credentials, remaining(), identityMintCheck);
          checks.push(minted.check);
          if (!minted.check.ok) {
            return failure(
              'identity_not_minted',
              `This project is configured as a product with no accounts, but its client did not mint an identity: ${minted.check.detail}`,
              checks,
            );
          }
          if (minted.handoffCheck !== undefined) {
            if (!minted.handoffCheck.ok && minted.retained !== undefined) {
              // A disproven hand-off that the check answered by keeping its
              // browser open. The run is not stopped — it is relocated: every
              // batch renders inside this context, so the identity is never
              // carried and never has to survive being carried.
              //
              // The row is rewritten rather than pushed as a failure, because
              // as a failure it would be read as one. Nothing is wrong with
              // this target: an operator scanning a readiness table needs to
              // see what the run decided to do, and `identity_handoff` going
              // red beside a provision that succeeded is the opposite of that.
              // The rehearsal's own words are kept, because they name the
              // reason.
              this.retainedBrowser = minted.retained;
              checks.push({
                ...minted.handoffCheck,
                ok: true,
                detail:
                  `the identity cannot leave the browser that minted it (${minted.handoffCheck.detail}), so the run ` +
                  `will not move it: every test batch runs in that same browser`,
              });
            } else {
              checks.push(minted.handoffCheck);
              if (!minted.handoffCheck.ok) {
                // No retained context to fall back on — the rehearsal
                // disproved the hand-off and the check could not hold the
                // browser open. Stopping here is then the point: every batch
                // would run in a browser that did not mint this identity, so
                // the run would test an application it had itself broken and
                // score the breakage as the product's. A named provisioning
                // failure is worth more than a grade measured against a target
                // the run corrupted.
                return failure(
                  'identity_not_portable',
                  `This project's client minted an identity, but the run cannot carry it into the browsers that run the ` +
                    `tests: ${minted.handoffCheck.detail}. A client that keeps its identity behind a non-extractable ` +
                    `WebCrypto key stores that key where no snapshot can reach it, so nothing the run copies between ` +
                    `browsers will reconstitute it. Testing this product needs a session that is never handed over.`,
                  checks,
                );
              }
            }
          }
          this.mintedIdentity = minted.originState;
          authState = { kind: 'self_provisioned', loginVerified: true, detail: minted.check.detail };
        } else if (isMagicLinkCredentials(credentials)) {
          const mailbox = this.mailbox;
          if (mailbox === undefined) {
            return failure(
              'invalid_configuration',
              'Magic-link credentials were supplied but no mailbox was configured to read the login email from.',
              checks,
            );
          }
          const start = Date.now();
          inFlight = `magic-link login for ${credentials.email}`;
          try {
            const acquired = await withDeadline(
              (signal) =>
                acquireMagicLinkSession({
                  apiBaseUrl: authBaseUrl,
                  // The emailed link points at the page that completes the
                  // login, which on a split-origin target is the web origin
                  // rather than authBaseUrl. Both are declared so the origin
                  // check accepts the product's own mail and nothing else:
                  // this mailbox is shared with every other product the
                  // platform tests, and they all spell the link the same way.
                  webBaseUrl: this.config.baseUrl,
                  credentials,
                  mailbox,
                  // Strictly inside the deadline the `withDeadline` below
                  // enforces, so a mail that never arrives fails as itself
                  // rather than as a bare timeout — see
                  // MAGIC_LINK_MAIL_RESERVE_MS. Both budgets are kept: this
                  // one so the diagnosis survives, the outer one so a hang
                  // anywhere else in the flow (the request POST, the verify
                  // exchange) still cannot outlive provisioning.
                  mailTimeoutMs: Math.max(0, remaining() - MAGIC_LINK_MAIL_RESERVE_MS),
                  signal,
                  fetchFn: this.fetchFn,
                }),
              remaining(),
            );
            checks.push({ kind: 'login_smoke', ok: true, detail: acquired.detail, durationMs: Date.now() - start });
            // The other half of the session, and the half a browser can use.
            // Held here rather than on `TargetEnv` because these are
            // credentials and the environment is serialized into the hand-off.
            this.loginCookies = acquired.sessionCookies ?? [];
            this.acquiredSession = new AuthSession({
              token: acquired.token,
              ...(acquired.expiresAt === undefined ? {} : { expiresAt: acquired.expiresAt }),
              ...((): { refresh?: (signal: AbortSignal) => Promise<{ token: string; expiresAt?: Date }> } => {
                const refresh = buildMagicLinkRefresh({
                  apiBaseUrl: authBaseUrl,
                  credentials,
                  refreshCookie: acquired.refreshCookie,
                  fetchFn: this.fetchFn,
                });
                return refresh === undefined ? {} : { refresh };
              })(),
            });
            authState = { kind: 'credentialed', loginVerified: true, detail: acquired.detail };
          } catch (err) {
            if (err instanceof DeadlineExceeded) {
              throw err;
            }
            const detail = err instanceof MagicLinkFailed ? err.message : err instanceof Error ? err.message : String(err);
            checks.push({ kind: 'login_smoke', ok: false, detail, durationMs: Date.now() - start });
            authState = loginFailedState(`Passwordless login failed: ${detail}`);
          }
        } else {
          inFlight = 'credentialed login smoke';
          const login = await checkLoginSmoke(authBaseUrl, credentials, remaining(), this.loginSmokeCheck, this.fetchFn);
          checks.push(login);
          if (!login.ok) {
            authState = loginFailedState(`Credentialed login smoke check failed: ${login.detail}`);
          } else {
            authState = { kind: 'credentialed', loginVerified: true, detail: login.detail };
          }
        }
      }

      return {
        status: 'ready',
        baseUrl: this.config.baseUrl,
        // Passed through only when configured and non-empty, so the tools'
        // "same origin as the target" default is never overridden by a blank.
        ...(this.config.apiBaseUrl !== undefined && this.config.apiBaseUrl.trim().length > 0
          ? { apiBaseUrl: this.config.apiBaseUrl.trim() }
          : {}),
        // Same rule, same reason: passed through only when the operator
        // attested something, so an empty list never overrides a default with
        // a blank.
        ...(this.config.allowedOrigins !== undefined && this.config.allowedOrigins.length > 0
          ? { allowedOrigins: this.config.allowedOrigins }
          : {}),
        authState,
        nonProductionAttestation: this.config.attestation,
        targetEnvironment: this.config.targetEnvironment ?? 'non_production',
        nonDestructiveOnly: this.config.nonDestructiveOnly ?? false,
        // Carried onto the provisioned environment, not consumed and dropped
        // here. `parseConfig` above accepts a production target on *either*
        // of these two flags, so a consumer that can only see the first one
        // reads an authorized target as an unauthorized one.
        productionAuthorized: this.config.productionAuthorized ?? false,
        readinessChecks: checks,
      };
    } catch (err) {
      if (err instanceof DeadlineExceeded) {
        // Naming the check is the whole value of this message. A run that
        // reports only the clock leaves the operator with 54 blocked
        // capabilities and no way to tell a target that never answered from a
        // login that never completed — and those have nothing in common to
        // act on. Every check with a diagnosis of its own returns it rather
        // than reaching here; this is for the ones that genuinely ran out.
        return failure(
          'provisioning_timeout',
          `Provisioning did not complete within the ${String(timeoutMs)}ms timebox; it ran out during the ${inFlight} check.`,
          checks,
        );
      }
      // Belt-and-suspenders: provision() must never throw (acceptance
      // criterion 1). Every check function above already converts its own
      // failures into ok:false results, so this branch is unreachable in
      // practice — it exists so a defect in a check function degrades to a
      // structured failure instead of an uncaught rejection.
      return failure('invalid_configuration', `Unexpected error during provisioning: ${err instanceof Error ? err.message : String(err)}`, checks);
    }
  }

  /**
   * Closes the browser `provision()` held open, if it held one.
   *
   * Mode B never executes the target (PRD §7.2 — "the repo is still cloned for
   * comprehension and static analysis, but never executed"), so this was a
   * no-op for as long as provisioning acquired nothing. It acquires something
   * now: a product whose identity cannot leave the browser that minted it
   * leaves that browser open for the whole run, and nothing else can end it —
   * the testing phase deliberately will not, because a batch closing it would
   * destroy the identity partway through.
   *
   * Idempotent, and never throws: a Chromium that has already died is the
   * outcome this wanted, and a teardown that fails is a run that fails for a
   * reason nobody cares about.
   */
  async teardown(): Promise<void> {
    const retained = this.retainedBrowser;
    this.retainedBrowser = undefined;
    if (retained === undefined) return;
    try {
      await retained.close();
    } catch {
      // See above.
    }
  }
}
