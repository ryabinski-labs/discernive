import { describe, expect, it } from 'vitest';
import { NotImplementedInThisMilestone } from './errors.js';
import { ModeAEnvironmentProvider } from './mode-a.js';

describe('ModeAEnvironmentProvider — acceptance criterion 4', () => {
  it('throws NotImplementedInThisMilestone, naming M2 and the gVisor sandbox, from the constructor', () => {
    expect(() => new ModeAEnvironmentProvider({ repoUrl: 'https://example.test/repo.git' })).toThrow(NotImplementedInThisMilestone);
    try {
      new ModeAEnvironmentProvider({ repoUrl: 'https://example.test/repo.git' });
      expect.unreachable('constructor should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(NotImplementedInThisMilestone);
      expect((err as Error).message).toContain('M2');
      expect((err as Error).message).toContain('gVisor');
    }
  });

  it('never yields a usable instance — every member is unreachable because the constructor always throws first', () => {
    expect(() => new ModeAEnvironmentProvider({ repoUrl: 'https://example.test/repo.git', ref: 'main' })).toThrow(NotImplementedInThisMilestone);
  });
});
