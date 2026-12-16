import { describe, expect, it } from 'vitest';
import { NotImplementedInThisMilestone } from './errors.js';
import { GithubAppRepoSource } from './github-app.js';

const CONFIG = { installationId: 'inst-1', repoFullName: 'acme/widgets' };

describe('GithubAppRepoSource', () => {
  it('throws NotImplementedInThisMilestone on construction — there is no partially-working instance', () => {
    expect(() => new GithubAppRepoSource(CONFIG)).toThrow(NotImplementedInThisMilestone);
  });

  it('the thrown error names this as a documented future seam, not a bug', () => {
    expect(() => new GithubAppRepoSource(CONFIG)).toThrow(/github-app/i);
    expect(() => new GithubAppRepoSource(CONFIG)).toThrow(/not implemented/i);
  });
});
