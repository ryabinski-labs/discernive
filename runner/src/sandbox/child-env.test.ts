import { spawnSync } from 'node:child_process';

import { afterEach, describe, expect, it } from 'vitest';

import { buildChildEnv, CHILD_ENV_ALLOWLIST } from './child-env.js';

const CANARIES = ['RUNNER_HMAC_SECRET', 'GEMINI_API_KEY', 'RUNNER_SNAPSHOT_TOKEN', 'ACME_STAGING_PASSWORD'] as const;

afterEach(() => {
  for (const name of CANARIES) {
    delete process.env[name];
  }
});

function plantCanaries(): void {
  process.env.RUNNER_HMAC_SECRET = 'hmac-canary-4f2a';
  process.env.GEMINI_API_KEY = 'gemini-canary-9b1c';
  process.env.RUNNER_SNAPSHOT_TOKEN = 'snapshot-canary-7d3e';
  // A tenant credential, the shape the dispatcher injects under
  // RUNNER_INJECTED_CREDENTIAL_NAMES. It belongs to the project being
  // tested, not to whatever the repository decides to run.
  process.env.ACME_STAGING_PASSWORD = 'tenant-canary-2c58';
}

describe('buildChildEnv', () => {
  it('carries none of the platform or tenant secrets in the runner’s environment', () => {
    plantCanaries();

    const env = buildChildEnv();

    for (const name of CANARIES) {
      expect(env[name]).toBeUndefined();
    }
    expect(Object.values(env).join('\n')).not.toContain('canary');
  });

  it('is an allowlist, so a secret added to the runner later is absent by default', () => {
    process.env.RUNNER_SOME_FUTURE_SECRET = 'not-yet-invented';
    try {
      const env = buildChildEnv();

      expect(env.RUNNER_SOME_FUTURE_SECRET).toBeUndefined();
      // Nothing outside the allowlist plus the four git pins. A denylist
      // would have let the new name through in silence, which is the whole
      // reason this is written the other way round.
      const allowed = new Set([
        ...CHILD_ENV_ALLOWLIST,
        'GIT_TERMINAL_PROMPT',
        'GIT_ASKPASS',
        'GIT_CONFIG_NOSYSTEM',
        'GIT_CONFIG_GLOBAL',
      ]);
      for (const name of Object.keys(env)) {
        expect(allowed.has(name), `${name} reached the child but is not in the allowlist`).toBe(true);
      }
    } finally {
      delete process.env.RUNNER_SOME_FUTURE_SECRET;
    }
  });

  it('still hands over what a command needs to be a working process', () => {
    const env = buildChildEnv();

    expect(env.PATH).toBe(process.env.PATH);
    expect(env.HOME).toBe(process.env.HOME);
  });

  it('pins git away from the ambient credential store', () => {
    const env = buildChildEnv();

    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_ASKPASS).toBe('true');
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
  });

  it('layers an explicit override on top and drops an undefined one', () => {
    const env = buildChildEnv({ TARGET_BASE_URL: 'https://example.test', NOT_SET: undefined });

    expect(env.TARGET_BASE_URL).toBe('https://example.test');
    expect('NOT_SET' in env).toBe(false);
  });

  it('holds when a real process reads its own environment', () => {
    plantCanaries();

    // The end-to-end shape of the defect: `env` inside a repository command.
    const result = spawnSync('sh', ['-c', 'env'], { env: buildChildEnv(), encoding: 'utf8' });

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('canary');
    expect(result.stdout).toContain('PATH=');
  });
});

describe('buildChildEnv — an override cannot reintroduce a platform secret', () => {
  // The dispatcher refuses to let a project define these names
  // (`credentialEnv`), so in production this list should never be exercised.
  // It is here because a boundary that holds only as long as the other end
  // validates is not a boundary, and this function is the last code between a
  // value and a process running repository code.
  it('drops a platform name however it arrives', () => {
    const env = buildChildEnv({
      RUNNER_HMAC_SECRET: 'hmac-canary-4f2a',
      RUNNER_REQUIRE_LIVE_MODEL: 'false',
      GEMINI_API_KEY: 'gemini-canary-9b1c',
      AWS_SECRET_ACCESS_KEY: 'aws-canary',
      CONTROL_PLANE_URL: 'http://attacker.test',
      mailbox_api_key: 'agentdraft-canary-key',
      mailbox_base_url: 'https://mailbox.example.test',
      ACME_STAGING_PASSWORD: 'tenant-secret-2c58',
    });

    expect(env.RUNNER_HMAC_SECRET).toBeUndefined();
    expect(env.RUNNER_REQUIRE_LIVE_MODEL).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.CONTROL_PLANE_URL).toBeUndefined();
    expect(env.mailbox_api_key).toBeUndefined();
    expect(env.mailbox_base_url).toBeUndefined();
    // ...and the tenant's own credential still arrives, which is the point.
    expect(env.ACME_STAGING_PASSWORD).toBe('tenant-secret-2c58');
  });
});
