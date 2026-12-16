import { describe, expect, it } from 'vitest';
import { NotImplementedInThisMilestone } from './errors.js';
import { ModeAEnvironmentProvider } from './mode-a.js';
import { ModeBEnvironmentProvider } from './mode-b.js';
import { createEnvironmentProvider, ENVIRONMENT_PROVIDER_KINDS } from './registry.js';
import type { NonProductionAttestation } from './types.js';

const attestation: NonProductionAttestation = {
  signedBy: 'demo@example.com',
  signedAt: '2026-08-06T00:00:00.000Z',
  statement: 'This is a non-production, test-only deployment.',
};

describe('ENVIRONMENT_PROVIDER_KINDS — acceptance criterion 4 (registry contains a mode-a entry)', () => {
  it('lists exactly mode-b and mode-a, nothing else', () => {
    expect(ENVIRONMENT_PROVIDER_KINDS).toEqual(['mode-b', 'mode-a']);
  });
});

describe('createEnvironmentProvider', () => {
  it('builds a working ModeBEnvironmentProvider for kind: mode-b', () => {
    const provider = createEnvironmentProvider({ kind: 'mode-b', baseUrl: 'http://127.0.0.1:1/', attestation });
    expect(provider).toBeInstanceOf(ModeBEnvironmentProvider);
    expect(provider.kind).toBe('mode-b');
  });

  it('threads modeBDeps through to the constructed ModeBEnvironmentProvider', async () => {
    let dnsLookupCalled = false;
    const provider = createEnvironmentProvider(
      { kind: 'mode-b', baseUrl: 'http://example.test/', attestation },
      {
        dnsLookup: (): Promise<{ address: string; family: number }> => {
          dnsLookupCalled = true;
          return Promise.reject(new Error('ENOTFOUND'));
        },
      },
    );
    await provider.provision();
    expect(dnsLookupCalled).toBe(true);
  });

  it('throws NotImplementedInThisMilestone, naming M2 and the gVisor sandbox, for kind: mode-a', () => {
    expect(() => createEnvironmentProvider({ kind: 'mode-a', repoUrl: 'https://example.test/repo.git' })).toThrow(NotImplementedInThisMilestone);
    try {
      createEnvironmentProvider({ kind: 'mode-a', repoUrl: 'https://example.test/repo.git' });
      expect.unreachable('mode-a should have thrown from the registry, not returned a provider');
    } catch (err) {
      expect(err).toBeInstanceOf(NotImplementedInThisMilestone);
      expect((err as Error).message).toContain('M2');
      expect((err as Error).message).toContain('gVisor');
    }
  });

  it('never returns a ModeAEnvironmentProvider instance — the constructor always throws first', () => {
    expect(() => createEnvironmentProvider({ kind: 'mode-a', repoUrl: 'https://example.test/repo.git' })).toThrow();
    // Documents intent: ModeAEnvironmentProvider is imported and referenced
    // elsewhere (mode-a.test.ts) precisely because it can never be
    // instantiated successfully — this test just keeps that assumption
    // honest for the registry entry point specifically.
    expect(ModeAEnvironmentProvider).toBeDefined();
  });
});
