import { describe, expect, it } from 'vitest';
import * as env from './index.js';

/**
 * A barrel-export smoke test: every name a consumer (mode-b.ts's own
 * tests, a future phase-orchestrator) is expected to import from
 * `runner/src/env/index.js` is actually re-exported. Cheap insurance
 * against an export silently dropping off the barrel.
 */
describe('runner/src/env public surface', () => {
  it('re-exports the EnvironmentProvider implementations and registry', () => {
    expect(env.ModeBEnvironmentProvider).toBeTypeOf('function');
    expect(env.ModeAEnvironmentProvider).toBeTypeOf('function');
    expect(env.createEnvironmentProvider).toBeTypeOf('function');
    expect(env.ENVIRONMENT_PROVIDER_KINDS).toEqual(['mode-b', 'mode-a']);
    expect(env.DEFAULT_TIMEOUT_MS).toBe(120_000);
  });

  it('re-exports the blocked-capability helpers (acceptance criterion 2)', () => {
    expect(env.blockAllCapabilities).toBeTypeOf('function');
    expect(env.formatBlockedReason).toBeTypeOf('function');
    expect(env.SCORED_DIMENSIONS).toEqual(['functional', 'reliability']);
  });

  it('re-exports the readiness check primitives and errors', () => {
    expect(env.checkDns).toBeTypeOf('function');
    expect(env.checkTcp).toBeTypeOf('function');
    expect(env.checkHttp).toBeTypeOf('function');
    expect(env.checkLoginSmoke).toBeTypeOf('function');
    expect(env.withDeadline).toBeTypeOf('function');
    expect(env.DeadlineExceeded).toBeTypeOf('function');
    expect(env.NotImplementedInThisMilestone).toBeTypeOf('function');
  });
});
