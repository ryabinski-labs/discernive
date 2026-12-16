/**
 * `EnvironmentProvider` — the seam docs/CONVENTIONS.md names alongside
 * `RepoSource`, `Transport`, `Mailer`, `ObjectStore`, `Queue`: one
 * interface, multiple implementations, future ones (Mode A / the sandbox)
 * are new implementations of this same interface, never a rewrite of it.
 *
 * An `EnvironmentProvider` resolves "where does Phase 3 point its testing
 * at" for a run (PRD §7.2). Two modes exist per PRD §2/§7.2:
 *
 *  - **Mode A — spin up from repo (default, M2).** Declared here as a
 *    seam only — see `mode-a.ts`.
 *  - **Mode B — deployed URL (this milestone).** User supplies a base
 *    URL, optional test credentials, and a signed non-production
 *    attestation. `provision()` runs readiness checks against that URL
 *    inside a fixed timebox — see `mode-b.ts`.
 *
 * `provision()` never throws. An unreachable, slow, or misconfigured
 * target is a normal outcome of provisioning, not an exceptional one — it
 * comes back as a `ProvisioningFailure` so the caller can mark every
 * capability `blocked` (see `blocked.ts`) and let the run continue to
 * hand-off (docs/CONVENTIONS.md — "a failing phase degrades ... it never
 * kills the run").
 */

import type { RetainedBrowser } from '../tools/browser.js';
import type { StoredCookie, StoredOriginState } from '../tools/target-session.js';

export type EnvironmentProviderKind = 'mode-a' | 'mode-b';

/** One resolved auth state a `TargetEnv` carries — never a raw credential. */
export interface ResolvedAuthState {
  /**
   * `'anonymous'` when no test credentials were supplied; `'credentialed'`
   * once a login smoke check has passed; `'self_provisioned'` when the product
   * has no accounts and the run watched its client mint an identity (ADR 0044);
   * `'login_failed'` when credentials were supplied, the login could not be
   * completed, and the run is proceeding across the product's public surface
   * only.
   *
   * None of the four is a variety of another, and the distances between them
   * are the whole reason they exist. `'anonymous'` states that nothing was
   * supplied — a run in that state is *expected* to be turned away by anything
   * behind auth. `'self_provisioned'` states that an identity was established
   * and verified, so a rejection from the product is a finding about the
   * product. Collapsing those two made a no-login product's every
   * authenticated call fail as a D1 defect when the platform had simply never
   * authenticated.
   *
   * `'login_failed'` is the one that carries an accusation, and it is aimed at
   * the platform. It says a login was asked for, attempted, and did not
   * happen — so every capability whose own map does not say `requires_session:
   * "no"` is blocked with the login's failure quoted as the cause, and only
   * the ones it does say that about are exercised. It exists because the
   * alternative was worse in both directions: failing provisioning outright
   * turned a whole product into coverage gaps over one unreachable inbox (all
   * 54 of offermettle's, 2026-09-06), and reusing `'anonymous'` would have
   * told every downstream reader that nothing had been asked for.
   */
  readonly kind: 'anonymous' | 'credentialed' | 'self_provisioned' | 'login_failed';
  /**
   * Whether a login was actually attempted and observed to succeed.
   * `false` for `'anonymous'`; always `true` for `'credentialed'` — a
   * failed login smoke check never reaches this field as
   * `loginVerified: false`, it becomes either a `ProvisioningFailure` or a
   * `'login_failed'` state.
   *
   * Also `true` for `'self_provisioned'`, on the same rule: the identity check
   * either observed a minted identity or the provision failed. The field name
   * predates the later states and is kept rather than widened — every consumer
   * reads it as "this run holds an identity the product should honour", which
   * is exactly what it still means, and `'login_failed'` is exactly the case
   * where it does not.
   */
  readonly loginVerified: boolean;
  /** Human-readable detail — e.g. which check ran and what it observed. Never contains the credential itself. */
  readonly detail?: string;
}

/**
 * The user-supplied, signed statement that a Mode B target is not a
 * production environment (PRD §7.2, §8.3 "explicit non-production
 * attestation"). The platform trusts this at face value here — hostname
 * heuristics live server-side in `backend/internal/safety`; this type
 * only carries the attestation so it can be recorded on the resolved
 * `TargetEnv` for audit.
 */
export interface NonProductionAttestation {
  /** User id (or email) who signed the attestation. */
  readonly signedBy: string;
  /** ISO 8601 timestamp the attestation was signed at. */
  readonly signedAt: string;
  /** The exact statement text the user affirmed. */
  readonly statement: string;
}

export type ReadinessCheckKind = 'dns' | 'tcp' | 'http' | 'login_smoke' | 'identity_mint' | 'identity_handoff';

export interface ReadinessCheckResult {
  readonly kind: ReadinessCheckKind;
  readonly ok: boolean;
  /** Human-readable outcome — e.g. "resolved to 127.0.0.1", "connection refused", "HTTP 503". */
  readonly detail: string;
  readonly durationMs: number;
}

/**
 * Machine-readable reasons a provisioning attempt failed. Every value here
 * is a stable string a caller (or a test) can `switch` on — this is the
 * "machine-readable reason" acceptance criteria requires, distinct from
 * the free-text `message` alongside it.
 */
export type ProvisioningFailureReason =
  | 'invalid_configuration'
  /**
   * Not a failure of the target at all: the environment provisioned and is
   * reachable, and the platform then declined to exercise it. Production
   * targets are readiness/recall-only until a structural action proxy
   * exists (see `../phases/testing.ts`). It lives in this union because
   * `blockAllCapabilities` is the one path that turns "no capability was
   * exercised" into schema-valid results — but it must never be reported
   * as `invalid_configuration`, which tells a customer their settings are
   * wrong when the settings are correct and the policy is ours.
   */
  | 'production_policy'
  | 'dns_unresolved'
  | 'tcp_unreachable'
  | 'http_non_2xx_3xx'
  | 'login_smoke_failed'
  /**
   * A no-login product (ADR 0044) was configured, the target came up, and the
   * run could not observe its client mint an identity — the app's onboarding
   * did not run, or it wrote nothing to origin storage.
   *
   * Distinct from `login_smoke_failed` because the operator's remedy is
   * different in kind: there is no credential to correct. It points at the
   * onboarding path (wrong origin, an app that needs an interaction before it
   * generates a key, storage blocked) and never at a wrong password, which is
   * what `login_smoke_failed` would send someone looking for.
   */
  | 'identity_not_minted'
  /**
   * The client minted an identity, and it did not survive being carried into a
   * second browser.
   *
   * A separate reason from `identity_not_minted` because the two point at
   * opposite halves of the problem and only one of them is the operator's.
   * `identity_not_minted` says the app never created an identity — a wrong
   * onboarding path, storage blocked, a first-run screen nothing drove. This
   * one says it did, and that what the run is able to carry between browsers
   * is not enough to reconstitute it.
   *
   * The case that named it: a client that encrypts its identity blob into
   * `localStorage` under a key held in IndexedDB as a non-extractable
   * `CryptoKey`. `identityPresent` sees the blob's key and passes; every batch
   * then gets the ciphertext and no key, and the app throws `OperationError`
   * on load. Left undetected this is the worst failure this module has,
   * because it is silent: provisioning reports ready, the target is broken by
   * the run itself, and every capability behind the identity is scored as a
   * defect in the product. See `env/self-provisioned.ts` `handoffVerdict`.
   *
   * It is not fixable by copying more storage. A non-extractable `CryptoKey`
   * is not serialisable by anything, Playwright's IndexedDB snapshot included
   * — it captures such a value as an empty object — so no widening of what is
   * carried makes this class of identity portable. Saying so plainly is the
   * remedy: the product is testable through a mode that never moves the
   * identity between browsers, and until one exists a run that names this
   * reason is a fact about the platform, not a verdict on the product.
   */
  | 'identity_not_portable'
  | 'provisioning_timeout';

export interface ProvisioningFailure {
  readonly status: 'provisioning_failed';
  readonly reason: ProvisioningFailureReason;
  readonly message: string;
  /** Every readiness check attempted before the failure, in order — including the one that failed. */
  readonly readinessChecks: readonly ReadinessCheckResult[];
}

export interface ProvisionedTargetEnv {
  readonly status: 'ready';
  readonly baseUrl: string;
  /**
   * Where the product's HTTP API is served, when that is a different origin
   * from `baseUrl`. Undefined means same-origin, which is the common case.
   */
  readonly apiBaseUrl?: string;
  /**
   * Every other origin the operator attested for this project (ADR 0051).
   * Absent or empty is the single-origin product and changes nothing.
   *
   * This is the authorization boundary for `Capability.origin`. A capability's
   * origin is written by a model from repository evidence; this list is
   * written by an operator and validated by the same gate `baseUrl` clears. A
   * claim that is not on it is demoted to the project default and disclosed,
   * never dialed — so the field can widen what a run measures, never what it
   * may reach.
   */
  readonly allowedOrigins?: readonly string[];
  readonly authState: ResolvedAuthState;
  readonly nonProductionAttestation: NonProductionAttestation;
  readonly targetEnvironment?: 'non_production' | 'production';
  readonly nonDestructiveOnly?: boolean;
  /**
   * The project's `production_authorization`: the operator's statement that
   * this production target may be exercised for real, writes included.
   *
   * It travels with the provisioned environment rather than staying inside
   * the provider because it is the *second* of the two ways a production
   * target may legitimately be tested, and every consumer that gates on the
   * first one has to be able to see it. When only `mode-b.ts` knew about it,
   * `phases/testing.ts` gated on `nonDestructiveOnly` alone and blocked all
   * 49 capabilities of an authorized target — see the comment on that gate.
   */
  readonly productionAuthorized?: boolean;
  readonly readinessChecks: readonly ReadinessCheckResult[];
}

/**
 * `provision()`'s return type. A discriminated union on `status` — success
 * and failure are both ordinary values, never a thrown exception vs. a
 * resolved value. See acceptance criterion 1.
 */
export type TargetEnv = ProvisionedTargetEnv | ProvisioningFailure;

/**
 * A live authenticated session, as the pipeline consumes it.
 *
 * Structural rather than the concrete `AuthSession` class so `types.ts` stays
 * free of implementation imports and a test can supply a stub.
 */
export interface SessionHandle {
  /** The `Authorization` header value to send, renewed first if it is near expiry. */
  authorization(signal: AbortSignal): Promise<string>;
  /** Every token this session has held, for the run's redaction set. */
  secrets(): readonly string[];
}

export interface EnvironmentProvider {
  readonly kind: EnvironmentProviderKind;

  /**
   * Resolves and readiness-checks the target environment. Always resolves
   * (never rejects) — an unreachable target, a non-2xx/3xx response, a
   * failed login smoke check, or exceeding the timebox all come back as a
   * `ProvisioningFailure`, not a thrown error.
   */
  provision(): Promise<TargetEnv>;

  /**
   * The live session `provision()` established, when the run is credentialed.
   *
   * Optional because not every provider authenticates, and deliberately
   * separate from the returned `TargetEnv`: a session holds a live bearer
   * token for the product under test, while `TargetEnv` is serialized into the
   * hand-off and the report. Keeping the two apart is what lets
   * `ResolvedAuthState` keep its promise never to carry a raw credential.
   *
   * Returns something with an `authorization()` accessor and a `secrets()`
   * list — the caller registers the latter for redaction before any evidence
   * is written.
   */
  session?(): SessionHandle | undefined;

  /**
   * The identity a no-login product's client minted during `provision()`
   * (ADR 0044), as origin storage for the testing phase to seed each batch's
   * browser with.
   *
   * Optional and kept off `TargetEnv` for exactly the reasons `session()` is:
   * for an E2E-encrypted product these values are a private key, and the
   * environment is serialized into the hand-off. Empty — never undefined
   * entries — for a provider or a product that has no such identity.
   */
  identityState?(): readonly StoredOriginState[];

  /**
   * The cookies the login `provision()` completed set, for the testing phase
   * to seed its first browser with.
   *
   * The companion to `session()`, and the half of a login that method cannot
   * express. `session()` hands back a bearer token, which authenticates
   * `http_request` and nothing else: a single-page app keeps its access token
   * in memory and renews it from an httpOnly cookie, so it never reads a
   * bearer off a request header the run added and has no way to learn that the
   * run is signed in. A browser that starts with an empty jar therefore boots
   * the app, finds no token, calls the refresh endpoint with nothing, and
   * lands on the logon screen — while the run's own provisioning log says
   * `credentialed`, which is true and unhelpful.
   *
   * offermettle's run 6d283fc0 on 2026-09-07 is the measurement: a completed
   * magic-link login, and 27 dimension rows blocked on "redirected to the
   * sign-in screen because the request was unauthenticated".
   *
   * Kept off `TargetEnv` for exactly the reasons `session()` is: these are
   * credentials and the environment is serialized into the hand-off. Empty —
   * never undefined entries — for a run with no login or a product that
   * issued no cookie.
   */
  sessionCookies?(): readonly StoredCookie[];

  /**
   * The browser the client minted in, still open, for a product whose identity
   * cannot be carried out of it.
   *
   * The companion to `identityState()` and the answer to what that method
   * cannot express. Origin storage is a snapshot, and a snapshot is enough
   * right up until the client keeps its identity behind a non-extractable
   * `CryptoKey` — at which point the run can copy the ciphertext and nothing
   * else, and every batch loads an app that throws. Returning the live context
   * instead means the testing phase never moves the identity at all.
   *
   * `undefined` for every provider and every product whose identity does
   * survive a snapshot, which is nearly all of them: this holds a Chromium open
   * for the length of the run, and `teardown()` is what ends it.
   */
  identityBrowser?(): RetainedBrowser | undefined;

  /**
   * Releases anything `provision()` acquired. Idempotent. Mode B never
   * executes the target — the deployed environment is the user's own — so
   * this is a no-op there; a real Mode A implementation tears down the
   * sandbox unconditionally (PRD FR-2.5).
   */
  teardown(): Promise<void>;
}
