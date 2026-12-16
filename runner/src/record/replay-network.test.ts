import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli/run-cli.js';
import { createReplaySource } from './replay-source.js';

/**
 * Acceptance criterion 3: "Replay makes zero network calls: the test
 * installs a global fetch/undici stub that fails the test if invoked."
 *
 * Node's built-in global `fetch` (the only network primitive
 * `@anthropic-ai/claude-agent-sdk` or any transport this package could add
 * would go through) is backed by `undici` internally — this package has no
 * direct `undici` dependency to intercept separately, so stubbing the
 * global `fetch` *is* stubbing undici's entry point for this process.
 * Replay's only I/O is reading `meta.json`/`messages.ndjson` off disk
 * (`createReplaySource` / `readFixture`) — no `query()` call happens
 * anywhere on this path. The stub throws synchronously if invoked, so if
 * replay is ever wired to make a network call this test fails loudly
 * instead of the call silently succeeding in CI.
 */

const FIXTURE_DIR = fileURLToPath(new URL('../../fixtures/example-run', import.meta.url));

function installFetchTripwire() {
  return vi.fn(() => {
    throw new Error(
      'replay-network.test.ts: unexpected fetch() call during replay — replay must make zero network calls.',
    );
  });
}

describe('replay makes zero network calls', () => {
  let fetchStub: ReturnType<typeof installFetchTripwire>;

  beforeEach(() => {
    fetchStub = installFetchTripwire();
    vi.stubGlobal('fetch', fetchStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('createReplaySource + draining the Query never touches fetch', async () => {
    const source = await createReplaySource(FIXTURE_DIR);
    const messages = [];
    for await (const message of source.query) {
      messages.push(message);
    }

    expect(messages.length).toBeGreaterThan(0);
    expect(fetchStub).toHaveBeenCalledTimes(0);
  });

  it('`runner replay` end to end never touches fetch', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await runCli(['replay', 'fixtures/example-run']);
    logSpy.mockRestore();

    expect(code).toBe(0);
    expect(fetchStub).toHaveBeenCalledTimes(0);
  });

  it('`runner replay --json` end to end never touches fetch', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await runCli(['replay', 'fixtures/example-run', '--json']);
    logSpy.mockRestore();

    expect(code).toBe(0);
    expect(fetchStub).toHaveBeenCalledTimes(0);
  });

  it('proves the tripwire actually works: a stray fetch() call fails the test', () => {
    expect(() => fetch('https://example.invalid')).toThrow('unexpected fetch() call during replay');
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });
});
