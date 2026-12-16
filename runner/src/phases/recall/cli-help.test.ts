import { afterEach, describe, expect, it } from 'vitest';

import { defaultCliRunner } from './cli-help.js';

describe('defaultCliRunner — the repo-declared executable cannot read the platform’s secrets', () => {
  afterEach(() => {
    delete process.env.RUNNER_HMAC_SECRET;
    delete process.env.GEMINI_API_KEY;
  });

  // This runner enumerates `<cli> --help` during recall, which runs by
  // default on every run, and the executable it invokes is resolved from the
  // repository's own `package.json` `bin` (#224). It is the earliest point
  // at which repo-controlled code executes, and it inherited the runner's
  // whole environment.
  it('does not hand the signing key or the model key to the command', async () => {
    process.env.RUNNER_HMAC_SECRET = 'hmac-canary-4f2a';
    process.env.GEMINI_API_KEY = 'gemini-canary-9b1c';

    const result = await defaultCliRunner(['sh', '-c', 'echo "[$RUNNER_HMAC_SECRET][$GEMINI_API_KEY]"; env'], {
      cwd: process.cwd(),
    });

    expect(result.stdout).not.toContain('canary');
    expect(result.stdout).toContain('[][]');
    expect(result.exitCode).toBe(0);
  });

  it('still resolves an ordinary command through PATH', async () => {
    const result = await defaultCliRunner(['sh', '-c', 'echo enumerated'], { cwd: process.cwd() });

    expect(result.stdout).toContain('enumerated');
  });
});
