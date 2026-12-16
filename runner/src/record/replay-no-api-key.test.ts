import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli/run-cli.js';

/**
 * Acceptance criterion 5: "`npm test` uses replay exclusively and passes
 * with ANTHROPIC_API_KEY unset."
 *
 * Every test in this package already runs with whatever the ambient shell
 * happens to have (or not have) set — CI runs `make test` with no
 * credential at all, so that alone gives incidental coverage. This test
 * makes the requirement explicit and direct: it deletes
 * `ANTHROPIC_API_KEY` from `process.env` itself (restoring whatever was
 * there afterwards, so it can't leak into other test files) and then
 * proves `runner replay` still succeeds — replay never reads
 * `ANTHROPIC_API_KEY` or calls `requireAnthropicApiKey` at all, unlike
 * `runner record`/`runner run`, which do and are never exercised by this
 * suite.
 */
describe('replay works with ANTHROPIC_API_KEY unset', () => {
  const ORIGINAL_KEY = process.env.ANTHROPIC_API_KEY;

  beforeEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
  });

  afterEach(() => {
    if (ORIGINAL_KEY !== undefined) {
      process.env.ANTHROPIC_API_KEY = ORIGINAL_KEY;
    } else {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('`runner replay fixtures/example-run` succeeds with no ANTHROPIC_API_KEY set', async () => {
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await runCli(['replay', 'fixtures/example-run']);
    logSpy.mockRestore();

    expect(code).toBe(0);
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('`runner replay fixtures/example-run --json` succeeds with no ANTHROPIC_API_KEY set and prints structured output', async () => {
    const logLines: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((line: string) => {
      logLines.push(line);
    });
    const code = await runCli(['replay', 'fixtures/example-run', '--json']);
    logSpy.mockRestore();

    expect(code).toBe(0);
    expect(logLines).toHaveLength(1);
    expect(() => {
      JSON.parse(logLines[0]!);
    }).not.toThrow();
  });
});
