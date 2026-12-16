import { describe, expect, it } from 'vitest';
import { ConfigError } from '../errors.js';
import { loadEnvConfig, requireActiveModelApiKey, requireGeminiApiKey } from './env.js';

describe('loadEnvConfig', () => {
  it('applies defaults when nothing is set', () => {
    const config = loadEnvConfig({});
    expect(config).toEqual({
      geminiApiKey: undefined,
      modelProvider: 'gemini',
      requireLiveModel: false,
      controlPlaneUrl: undefined,
      logLevel: 'info',
      maxBudgetUsd: 5,
      budgetEnforcement: 'continue',
      fixturesDir: 'fixtures',
      runnerHmacSecret: 'local-dev-insecure-runner-hmac-secret-do-not-use-in-prod',
      targetEnvironment: 'non_production',
      targetNonDestructiveOnly: false,
      targetProductionAuthorized: false,
      // An empty list, not undefined: a project that attested no extra origin
      // has attested no extra origin, and the runner should not have to tell
      // that apart from a variable the dispatcher forgot to send.
      targetAllowedOrigins: [],
      injectedCredentials: {},
      // Absent, not '': FR-M3's supplied-artifact branch downstream keys on
      // `!== undefined`, so an empty string would mean "an artifact was
      // supplied" for a run that supplied none — see the dedicated cases
      // below.
      mobileArtifactPath: undefined,
    });
  });

  // FR-M3 / SC-M03-c. The operator-side half of the supplied-artifact input.
  describe('RUNNER_MOBILE_ARTIFACT_PATH', () => {
    it('carries an operator-supplied artifact path through', () => {
      expect(loadEnvConfig({ RUNNER_MOBILE_ARTIFACT_PATH: '/artifacts/app.aab' }).mobileArtifactPath).toBe('/artifacts/app.aab');
    });

    // The case worth a test of its own, because every layer downstream of
    // here treats presence as the signal. `startMobileSession` branches on
    // `!== undefined`, so an empty or whitespace value would skip the build,
    // hand prepareArtifact a path that is not one, and report "the supplied
    // app artifact was refused" — a run that supplied nothing, told it its
    // artifact was rejected. A deployment that templates this variable and
    // leaves it blank is the ordinary way to get here.
    it.each(['', '   ', '\t'])('treats a blank value (%j) as no artifact at all', (blank) => {
      expect(loadEnvConfig({ RUNNER_MOBILE_ARTIFACT_PATH: blank }).mobileArtifactPath).toBeUndefined();
    });

    it('trims a path that arrived with surrounding whitespace', () => {
      expect(loadEnvConfig({ RUNNER_MOBILE_ARTIFACT_PATH: '  /artifacts/app.apk  ' }).mobileArtifactPath).toBe('/artifacts/app.apk');
    });
  });

  it('reads and coerces every variable', () => {
    const config = loadEnvConfig({
      GEMINI_API_KEY: 'test-gemini-key-123',
      CONTROL_PLANE_URL: 'https://control-plane.internal',
      RUNNER_LOG_LEVEL: 'debug',
      RUNNER_MAX_BUDGET_USD: '12.5',
      RUNNER_BUDGET_ENFORCEMENT: 'stop',
      RUNNER_FIXTURES_DIR: 'custom-fixtures',
      RUNNER_HMAC_SECRET: 'prod-runner-secret',
    });
    expect(config).toEqual({
      geminiApiKey: 'test-gemini-key-123',
      modelProvider: 'gemini',
      requireLiveModel: false,
      controlPlaneUrl: 'https://control-plane.internal',
      logLevel: 'debug',
      maxBudgetUsd: 12.5,
      budgetEnforcement: 'stop',
      fixturesDir: 'custom-fixtures',
      runnerHmacSecret: 'prod-runner-secret',
      targetEnvironment: 'non_production',
      targetNonDestructiveOnly: false,
      targetProductionAuthorized: false,
      // An empty list, not undefined: a project that attested no extra origin
      // has attested no extra origin, and the runner should not have to tell
      // that apart from a variable the dispatcher forgot to send.
      targetAllowedOrigins: [],
      injectedCredentials: {},
    });
  });

  // ADR 0051. The dispatcher joins the project's attested origins on a comma;
  // if this split is wrong the runner either refuses an origin the operator
  // authorized or, worse, admits something nobody did.
  it('splits TARGET_ALLOWED_ORIGINS on commas and drops blank entries', () => {
    const config = loadEnvConfig({
      TARGET_ALLOWED_ORIGINS: 'https://bootstrap.example-app.test, https://publish.example-app.test ,,',
    });
    expect(config.targetAllowedOrigins).toEqual(['https://bootstrap.example-app.test', 'https://publish.example-app.test']);
  });

  it('reads an unset TARGET_ALLOWED_ORIGINS as no extra origins, not as one blank origin', () => {
    expect(loadEnvConfig({}).targetAllowedOrigins).toEqual([]);
    expect(loadEnvConfig({ TARGET_ALLOWED_ORIGINS: '' }).targetAllowedOrigins).toEqual([]);
  });

  it('rejects an unrecognized budget enforcement mode rather than silently defaulting', () => {
    expect(() => loadEnvConfig({ RUNNER_BUDGET_ENFORCEMENT: 'ignore' })).toThrow(ConfigError);
  });

  // FR-2.1. The dispatcher decrypts a project's credentials and injects them
  // as environment variables, naming them in RUNNER_INJECTED_CREDENTIAL_NAMES
  // so the runner knows exactly which values are customer secrets and must be
  // registered for redaction — rather than guessing from its own config.
  it('collects injected credentials by the names the dispatcher listed', () => {
    const config = loadEnvConfig({
      RUNNER_INJECTED_CREDENTIAL_NAMES: 'username,password,STRIPE_TEST_KEY',
      username: 'qa@example.test',
      password: 'hunter2',
      STRIPE_TEST_KEY: 'sk_test_abc',
      UNLISTED_SECRET: 'must-not-be-collected',
    });

    expect(config.injectedCredentials).toEqual({
      username: 'qa@example.test',
      password: 'hunter2',
      STRIPE_TEST_KEY: 'sk_test_abc',
    });
  });

  it('skips a listed credential that is absent or empty rather than registering an empty secret', () => {
    // An empty known secret would match at every position in every string and
    // redact whole transcripts, so it must never be collected.
    const config = loadEnvConfig({
      RUNNER_INJECTED_CREDENTIAL_NAMES: 'username, MISSING ,EMPTY',
      username: 'qa@example.test',
      EMPTY: '',
    });

    expect(config.injectedCredentials).toEqual({ username: 'qa@example.test' });
  });

  it('collects nothing when the dispatcher injected nothing', () => {
    expect(loadEnvConfig({ password: 'ambient-not-injected' }).injectedCredentials).toEqual({});
  });

  it('rejects an invalid log level', () => {
    expect(() => loadEnvConfig({ RUNNER_LOG_LEVEL: 'verbose' })).toThrow(ConfigError);
  });

  it('rejects a non-numeric max budget', () => {
    expect(() => loadEnvConfig({ RUNNER_MAX_BUDGET_USD: 'lots' })).toThrow(ConfigError);
  });

  it('rejects a zero or negative max budget', () => {
    expect(() => loadEnvConfig({ RUNNER_MAX_BUDGET_USD: '0' })).toThrow(ConfigError);
    expect(() => loadEnvConfig({ RUNNER_MAX_BUDGET_USD: '-3' })).toThrow(ConfigError);
  });
});

describe('requireGeminiApiKey', () => {
  it('returns the key when set', () => {
    const config = loadEnvConfig({ GEMINI_API_KEY: 'test-gemini-key-123' });
    expect(requireGeminiApiKey(config)).toBe('test-gemini-key-123');
  });

  it('throws a ConfigError explaining the invariant when unset', () => {
    const config = loadEnvConfig({});
    expect(() => requireGeminiApiKey(config)).toThrow(/GEMINI_API_KEY is not set/);
  });
});

// The seam `record-command.ts` actually calls. It delegates to
// `requireGeminiApiKey` today because Gemini is the only runtime left, but the
// two are deliberately separate functions: a second provider would be added
// behind this one rather than at each call site. Tested here rather than
// assumed equivalent, so that a future dispatch bug shows up as a failing test
// instead of `runner record` resolving the wrong variable.
describe('requireActiveModelApiKey', () => {
  it('resolves the configured provider credential', () => {
    const config = loadEnvConfig({ GEMINI_API_KEY: 'test-gemini-key-123' });
    expect(requireActiveModelApiKey(config)).toBe('test-gemini-key-123');
  });

  it('throws a ConfigError naming the variable the provider needs', () => {
    const config = loadEnvConfig({});
    expect(() => requireActiveModelApiKey(config)).toThrow(ConfigError);
    expect(() => requireActiveModelApiKey(config)).toThrow(/GEMINI_API_KEY is not set/);
  });
});

// Replay-on-missing-credential is a real offline mode, so this flag is how a
// deployment says it is not allowed to use it. The default matters as much as
// the set case: flipping it on by accident would break CI, docker-compose and
// every shipped sample target, all of which run with no key on purpose.
describe('RUNNER_REQUIRE_LIVE_MODEL', () => {
  it('defaults to false, so offline callers keep replay', () => {
    expect(loadEnvConfig({}).requireLiveModel).toBe(false);
  });

  it('is true only for the exact string "true"', () => {
    expect(loadEnvConfig({ RUNNER_REQUIRE_LIVE_MODEL: 'true' }).requireLiveModel).toBe(true);
    // Anything else is false rather than an error: the guard must fail closed
    // toward the permissive default it has always had, never toward refusing
    // runs on a deployment that never opted in.
    for (const raw of ['', 'false', 'TRUE', '1', 'yes']) {
      expect(loadEnvConfig({ RUNNER_REQUIRE_LIVE_MODEL: raw }).requireLiveModel).toBe(false);
    }
  });
});

describe('RUNNER_MODEL_PROVIDER', () => {
  it('defaults to gemini', () => {
    expect(loadEnvConfig({}).modelProvider).toBe('gemini');
  });

  // A deployed environment may still carry RUNNER_MODEL_PROVIDER=anthropic
  // from before the Claude runtime was removed. Rejecting it is what turns a
  // stale setting into an error the operator can read, rather than a value
  // silently ignored while the run uses a provider they did not ask for.
  it('rejects the retired anthropic provider by name', () => {
    expect(() => loadEnvConfig({ RUNNER_MODEL_PROVIDER: 'anthropic' })).toThrow(ConfigError);
    expect(() => loadEnvConfig({ RUNNER_MODEL_PROVIDER: 'anthropic' })).toThrow(/must be one of gemini/);
  });
});
