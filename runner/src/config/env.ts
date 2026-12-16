import { Ajv } from 'ajv';
import type { Schema } from 'ajv';
import { ConfigError } from '../errors.js';
import type { BudgetEnforcement } from '../budget.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Which agent runtime drives a live run. `'gemini'` is now the only one:
 * `'anthropic'` was kept selectable while the fixture corpus still contained
 * Claude recordings, so a fixture could be compared against the runtime that
 * produced it, and was removed once every committed fixture had been
 * re-recorded under Gemini.
 *
 * The variable itself is kept rather than deleted. `RUNNER_MODEL_PROVIDER` is
 * on the dispatcher's environment allowlist and may be set in a deployed
 * environment; parsing it and rejecting an unsupported value is what turns a
 * stale `anthropic` setting into an error the operator can read, instead of a
 * value silently ignored while the run uses a provider they did not ask for.
 */
export type ModelProvider = 'gemini';

export const MODEL_PROVIDERS = ['gemini'] as const;

const DEFAULT_MODEL_PROVIDER: ModelProvider = 'gemini';

const BUDGET_ENFORCEMENTS = ['stop', 'continue'] as const satisfies readonly BudgetEnforcement[];

/** Typed, validated view of the runner process's environment. */
export interface EnvConfig {
  /**
   * Gemini API key for the agent runtime (`sdk/gemini/client.ts`). Held only
   * by the runner process itself and never present in a sandbox (see
   * docs/CONVENTIONS.md Hard invariant 8 / PRD AR-8). Optional here because
   * commands that drive no live model (e.g. `replay`) don't need it;
   * `requireGeminiApiKey` enforces it for the ones that do.
   */
  readonly geminiApiKey: string | undefined;
  /** Which agent runtime drives a live run — see `ModelProvider`. */
  readonly modelProvider: ModelProvider;
  /**
   * Whether this deployment is only ever allowed to drive a live model.
   *
   * Replay-on-missing-credential is a first-class offline mode (see
   * `cli/commands/run-command.ts`), and docker-compose deliberately declares
   * `${GEMINI_API_KEY:-}` so a developer with no key gets it. In production
   * that same fallback is the worst possible behaviour: the runner completes
   * every run against committed fixtures and reports normally, so the platform
   * scores green having tested nothing live. `infra/production/README.md`
   * documents the trap; this flag is how production opts out of it.
   *
   * Set `true` only where a silent replay would be a lie about the product.
   * Default `false`, so CI, samples and local development keep the offline
   * mode they rely on.
   */
  readonly requireLiveModel: boolean;
  /** Base URL the runner streams `SDKMessage` events to. Unset in the scaffold. */
  readonly controlPlaneUrl: string | undefined;
  readonly logLevel: LogLevel;
  /** Default per-run cost ceiling in USD, mirrors the SDK's `maxBudgetUsd` (PRD FR-8.2). */
  readonly maxBudgetUsd: number;
  /**
   * What reaching `maxBudgetUsd` does to a run in flight. `'continue'`
   * (the default) finishes measuring and reports the overrun; `'stop'`
   * holds the ceiling hard and reports the untested remainder as
   * `blocked (budget)`. See `budget.ts` for why continuing is the default.
   */
  readonly budgetEnforcement: BudgetEnforcement;
  /** Directory `record`/`replay` resolve bare fixture names against. */
  readonly fixturesDir: string;
  /**
   * Shared secret `POST /internal/runs/{id}/events` is HMAC-signed with —
   * the runner-side mirror of `backend/internal/config.Config.RunnerHMACSecret`.
   * Defaults to the same published local-dev-only value the backend
   * defaults to in `APP_ENV=local` (`DefaultRunnerHMACSecretLocal` in
   * `backend/internal/config/config.go`) so `docker compose up` works with
   * zero extra setup; any real deployment must set this explicitly to match
   * whatever the control plane is configured with.
   */
  readonly runnerHmacSecret: string;
  /**
   * Mode B target base URL (PRD §7.2) — when set, `run-command.ts` builds a
   * `ModeBEnvironmentProvider` from this plus the attestation fields below
   * and passes it as `runPipeline`'s `environmentProvider`, so capability
   * testing runs against a real target instead of every capability landing
   * `blocked` with "No environment provider was configured for this run."
   * Unset by default — a bare `runner run` with nothing configured still
   * completes (degraded, all-blocked), matching the pre-existing behavior.
   * A dispatcher sets this from the project's stored `base_url` when it
   * execs the runner for a real run.
   */
  readonly targetBaseUrl: string | undefined;
  /** TARGET_API_BASE_URL — the API's own origin, when it differs from targetBaseUrl. */
  readonly targetApiBaseUrl: string | undefined;
  /**
   * TARGET_ALLOWED_ORIGINS — every other origin the operator attested for this
   * project, comma-separated (ADR 0051's `Project.AllowedOrigins`).
   *
   * Two origins was enough for a product whose API lives on its own host; it
   * is not enough for a product that is several services. This is the
   * authorization boundary for a capability's own `origin`: a model may name
   * one, only an operator may attest one, and a claim that is not on this list
   * is demoted to the project default rather than dialed. Empty for a
   * single-origin product, which changes nothing.
   */
  readonly targetAllowedOrigins: readonly string[];
  /** User id (or email) the non-production attestation is recorded as signed by. Required alongside targetBaseUrl. */
  readonly targetAttestationSignedBy: string | undefined;
  /** ISO 8601 timestamp the attestation was signed at. Required alongside targetBaseUrl. */
  readonly targetAttestationSignedAt: string | undefined;
  /** The exact statement text affirmed. Defaults to a fixed statement when targetBaseUrl is set and this is omitted. */
  readonly targetAttestationStatement: string | undefined;
  readonly targetEnvironment: 'non_production' | 'production';
  readonly targetNonDestructiveOnly: boolean;
  /**
   * The project's `production_authorization`, set by the dispatcher. A
   * production target runs inspection-only without it.
   */
  readonly targetProductionAuthorized: boolean;
  /**
   * The project's configured credentials, decrypted by the dispatcher and
   * injected into this process's environment for the length of this run
   * (PRD FR-2.1). The dispatcher names them in
   * `RUNNER_INJECTED_CREDENTIAL_NAMES`; the values are read from the
   * environment here and never travel any other way.
   *
   * Every value is registered as a known secret for redaction, so a
   * credential that a model happens to echo back into a finding, a
   * transcript, or a recorded fixture is replaced before anything is
   * persisted (see redact/redact.ts's `knownSecrets` layer).
   */
  readonly injectedCredentials: Readonly<Record<string, string>>;
  /**
   * `RUNNER_MOBILE_ARTIFACT_PATH` — FR-M3's secondary input: an app binary an
   * operator put on this host, installed instead of one built from the
   * repository. Undefined for every ordinary run, and deliberately never the
   * empty string; see the parse in `loadEnvConfig`.
   *
   * A path, not an upload. FR-M3 describes a customer-facing artifact upload
   * and that does not exist — this is the operator-side half, which is what
   * makes the build-can't-run case testable at all.
   */
  readonly mobileArtifactPath?: string;
}

export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

const DEFAULT_LOG_LEVEL: LogLevel = 'info';
const DEFAULT_MAX_BUDGET_USD = 5;
const DEFAULT_BUDGET_ENFORCEMENT: BudgetEnforcement = 'continue';
const DEFAULT_FIXTURES_DIR = 'fixtures';

/**
 * Mirrors `DefaultRunnerHMACSecretLocal` in `backend/internal/config/config.go`
 * byte-for-byte — see that constant's doc comment for why it's deliberately
 * fixed and public. Duplicated here (rather than imported) because the
 * runner and backend are separate language toolchains with no shared
 * dependency; docker-compose.yml sets `RUNNER_HMAC_SECRET` identically for
 * both services so local dev never actually relies on this literal
 * matching by coincidence, but it must still match if it's ever read.
 */
const DEFAULT_RUNNER_HMAC_SECRET_LOCAL = 'local-dev-insecure-runner-hmac-secret-do-not-use-in-prod';

/** Used only when TARGET_BASE_URL is set and TARGET_ATTESTATION_STATEMENT is not — the fixed statement text every Mode B project attestation in this milestone affirms (backend/internal/projects.Service enforces the same non_production_attestation=true invariant before a project's base_url is ever usable). */
const DEFAULT_TARGET_ATTESTATION_STATEMENT =
  'This target is not a production environment and running automated tests against it is authorized.';

const ENV_CONFIG_SCHEMA: Schema = {
  type: 'object',
  properties: {
    geminiApiKey: { type: ['string', 'null'] },
    modelProvider: { type: 'string', enum: [...MODEL_PROVIDERS] },
    requireLiveModel: { type: 'boolean' },
    controlPlaneUrl: { type: ['string', 'null'] },
    logLevel: { type: 'string', enum: LOG_LEVELS },
    maxBudgetUsd: { type: 'number', exclusiveMinimum: 0 },
    budgetEnforcement: { type: 'string', enum: BUDGET_ENFORCEMENTS },
    fixturesDir: { type: 'string', minLength: 1 },
    runnerHmacSecret: { type: 'string', minLength: 1 },
    targetBaseUrl: { type: ['string', 'null'] },
    targetApiBaseUrl: { type: ['string', 'null'] },
    targetAllowedOrigins: { type: 'array', items: { type: 'string' } },
    targetAttestationSignedBy: { type: ['string', 'null'] },
    targetAttestationSignedAt: { type: ['string', 'null'] },
    targetAttestationStatement: { type: ['string', 'null'] },
    targetEnvironment: { type: 'string', enum: ['non_production', 'production'] },
    targetNonDestructiveOnly: { type: 'boolean' },
    targetProductionAuthorized: { type: 'boolean' },
    mobileArtifactPath: { type: ['string', 'null'] },
    injectedCredentials: { type: 'object', additionalProperties: { type: 'string' } },
  },
  required: [
    'requireLiveModel',
    'logLevel',
    'maxBudgetUsd',
    'budgetEnforcement',
    'fixturesDir',
    'runnerHmacSecret',
    'targetEnvironment',
    'targetNonDestructiveOnly',
    'targetProductionAuthorized',
    'injectedCredentials',
  ],
  additionalProperties: false,
};

const ajv = new Ajv({ allErrors: true });
const validateEnvConfig = ajv.compile(ENV_CONFIG_SCHEMA);

/** Minimal shape of `process.env` this module reads from. */
export type EnvSource = Readonly<Partial<Record<string, string>>>;

function parseModelProvider(raw: string | undefined): ModelProvider {
  if (raw === undefined || raw === '') {
    return DEFAULT_MODEL_PROVIDER;
  }
  if ((MODEL_PROVIDERS as readonly string[]).includes(raw)) {
    return raw as ModelProvider;
  }
  throw new ConfigError(`RUNNER_MODEL_PROVIDER must be one of ${MODEL_PROVIDERS.join(', ')}; got "${raw}".`);
}

function parseLogLevel(raw: string | undefined): LogLevel {
  if (raw === undefined) {
    return DEFAULT_LOG_LEVEL;
  }
  if ((LOG_LEVELS as readonly string[]).includes(raw)) {
    return raw as LogLevel;
  }
  throw new ConfigError(`RUNNER_LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}; got "${raw}".`);
}

function parseMaxBudgetUsd(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_MAX_BUDGET_USD;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new ConfigError(`RUNNER_MAX_BUDGET_USD must be a positive number; got "${raw}".`);
  }
  return value;
}

function parseBudgetEnforcement(raw: string | undefined): BudgetEnforcement {
  if (raw === undefined) {
    return DEFAULT_BUDGET_ENFORCEMENT;
  }
  if ((BUDGET_ENFORCEMENTS as readonly string[]).includes(raw)) {
    return raw as BudgetEnforcement;
  }
  throw new ConfigError(`RUNNER_BUDGET_ENFORCEMENT must be one of ${BUDGET_ENFORCEMENTS.join(', ')}; got "${raw}".`);
}

/**
 * Collects the credential values the dispatcher injected, using the names
 * it listed in `RUNNER_INJECTED_CREDENTIAL_NAMES`.
 *
 * The name list is what makes this explicit rather than heuristic: the
 * runner never has to guess which environment entries came from a
 * customer's project config, so it can register exactly those values as
 * known secrets without also registering its own configuration. A named
 * variable that is absent from the environment is skipped rather than
 * treated as an empty string, since an empty known secret would match
 * everywhere and redact the entire transcript.
 */
function readInjectedCredentials(env: EnvSource): Readonly<Record<string, string>> {
  const raw = env.RUNNER_INJECTED_CREDENTIAL_NAMES;
  if (raw === undefined || raw.trim().length === 0) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const name of raw.split(',')) {
    const key = name.trim();
    if (key.length === 0) continue;
    const value = env[key];
    if (value === undefined || value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Loads and validates the runner's environment configuration. Raw env
 * strings are parsed and defaulted, then the whole candidate is re-checked
 * against a JSON Schema via ajv — so a config built any other way (tests,
 * future callers) is still guaranteed to match `EnvConfig`'s shape.
 */
export function loadEnvConfig(env: EnvSource = process.env): EnvConfig {
  const candidate: EnvConfig = {
    geminiApiKey: env.GEMINI_API_KEY,
    modelProvider: parseModelProvider(env.RUNNER_MODEL_PROVIDER),
    // Absent means "replay is permitted", matching every non-production
    // caller. Production sets this explicitly rather than relying on the
    // credential being present, so the guarantee does not depend on the very
    // thing it is guarding.
    requireLiveModel: env.RUNNER_REQUIRE_LIVE_MODEL === 'true',
    controlPlaneUrl: env.CONTROL_PLANE_URL,
    logLevel: parseLogLevel(env.RUNNER_LOG_LEVEL),
    maxBudgetUsd: parseMaxBudgetUsd(env.RUNNER_MAX_BUDGET_USD),
    budgetEnforcement: parseBudgetEnforcement(env.RUNNER_BUDGET_ENFORCEMENT),
    // FR-M3. Absent for every ordinary run; the runner builds the app from
    // the repository it was given, which is the only source traceable to the
    // commit under test. An operator sets this only when the build path
    // cannot run on this host. A value that is blank or whitespace is treated
    // as unset rather than passed on, because downstream an empty string is
    // "an artifact was supplied" and would turn a run that supplied none into
    // one whose supplied artifact was refused.
    mobileArtifactPath: (env.RUNNER_MOBILE_ARTIFACT_PATH ?? '').trim() === '' ? undefined : env.RUNNER_MOBILE_ARTIFACT_PATH?.trim(),
    fixturesDir: env.RUNNER_FIXTURES_DIR ?? DEFAULT_FIXTURES_DIR,
    runnerHmacSecret: env.RUNNER_HMAC_SECRET ?? DEFAULT_RUNNER_HMAC_SECRET_LOCAL,
    targetBaseUrl: env.TARGET_BASE_URL,
    targetApiBaseUrl: env.TARGET_API_BASE_URL,
    // Split on the separator the dispatcher joined on. An entry that is blank
    // after trimming is dropped rather than kept: an empty string in an
    // origin allowlist is not a permission, and `resolveTargetUrl` would
    // silently skip it anyway — dropping it here keeps the list a reader can
    // audit against what the operator actually attested.
    targetAllowedOrigins: (env.TARGET_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
    targetAttestationSignedBy: env.TARGET_ATTESTATION_SIGNED_BY,
    targetAttestationSignedAt: env.TARGET_ATTESTATION_SIGNED_AT,
    targetAttestationStatement:
      env.TARGET_ATTESTATION_STATEMENT ?? (env.TARGET_BASE_URL !== undefined ? DEFAULT_TARGET_ATTESTATION_STATEMENT : undefined),
    targetEnvironment: env.TARGET_ENVIRONMENT === 'production' ? 'production' : 'non_production',
    targetNonDestructiveOnly: env.TARGET_NON_DESTRUCTIVE_ONLY === 'true',
    // Absent means unauthorized, deliberately: a dispatcher that failed to
    // send this must produce an inspection-only run, never a mutating one.
    targetProductionAuthorized: env.TARGET_PRODUCTION_AUTHORIZED === 'true',
    injectedCredentials: readInjectedCredentials(env),
  };

  if (!validateEnvConfig(candidate)) {
    const details = (validateEnvConfig.errors ?? [])
      .map((error) => `${error.instancePath || '(root)'} ${error.message ?? ''}`.trim())
      .join('; ');
    throw new ConfigError(`Invalid runner environment configuration: ${details}`);
  }

  return candidate;
}

/**
 * The credential for whichever provider this run is configured to use, or
 * `undefined` when it is absent or blank.
 *
 * Blank counts as absent deliberately: docker-compose.yml declares the key
 * variables explicitly (`${GEMINI_API_KEY:-}`) so they are documented, which
 * means the value is `""` rather than genuinely unset whenever the operator
 * has not supplied one. Treating `""` as configured would send the runner
 * into live mode with no credential instead of into replay.
 */
export function activeModelApiKey(config: EnvConfig): string | undefined {
  const key = config.geminiApiKey;
  return key === undefined || key.trim().length === 0 ? undefined : key;
}

/**
 * The credential for the configured provider, or a ConfigError naming the
 * variable that provider actually needs.
 *
 * For commands that cannot fall back to replay — `runner record` drives a live
 * session by definition. Kept as a distinct function from
 * `requireGeminiApiKey` even though there is one provider left: it is the seam
 * every caller already names, and a second provider would be added behind it
 * rather than at each call site.
 */
export function requireActiveModelApiKey(config: EnvConfig): string {
  return requireGeminiApiKey(config);
}

/** Returns the Gemini API key, or throws a ConfigError explaining what's missing. */
export function requireGeminiApiKey(config: EnvConfig): string {
  if (config.geminiApiKey === undefined || config.geminiApiKey.length === 0) {
    throw new ConfigError(
      'GEMINI_API_KEY is not set. It is required for commands that drive a live model run ' +
        '(never read from a customer sandbox — see docs/CONVENTIONS.md Hard invariant 8). ' +
        'Note the dispatcher forwards only the variables named in runnerEnvironment(); a key set ' +
        'in the cluster but absent from that allowlist never reaches the runner.',
    );
  }
  return config.geminiApiKey;
}
