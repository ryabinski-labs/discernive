/**
 * Global outbound-network guard for the runner's vitest suite.
 *
 * CI acceptance criterion: "Runner tests run with an outbound-blocking stub
 * such that any live model call fails the job." This has two parts:
 *
 * 1. `vi.mock('@google/genai', ...)` below replaces the transport of the only
 *    runtime that can reach a model, for every test file (setupFiles run
 *    before a test file's own imports resolve, so the mock is in place by the
 *    time `src/sdk/gemini/client.ts`'s import executes). A test that forgets
 *    to inject `deps.createClient` into `createGeminiSdkClient(...)` now
 *    fails at the constructor, naming the mistake.
 * 2. The `fetch` stub below is a second, narrower backstop for anything in
 *    this package that talks HTTP directly (a transport client, a future
 *    fixture downloader, etc.) — allowing loopback only (127.0.0.1/
 *    localhost/::1, used by src/transport/client.test.ts's local HTTP stub
 *    server) and throwing for everything else.
 *
 * There used to be a third guard here, mocking
 * `@anthropic-ai/claude-agent-sdk`'s `query()`. It was load-bearing in a way
 * the `fetch` stub could not replace, because that SDK reached the model by
 * spawning the `claude` CLI as a child process — outbound traffic originating
 * outside this Node process, invisible to any `fetch` stub. It is gone with
 * the dependency. `@google/genai` talks HTTP from inside this process, so
 * layer (2) is a genuine backstop for layer (1) rather than a stub that could
 * never have seen the call it was nominally guarding.
 */
import { afterEach, beforeEach, vi } from 'vitest';
import type * as GoogleGenAiSdk from '@google/genai';

/**
 * Fails at construction rather than letting the call reach the `fetch` stub,
 * which would catch it as an opaque "blocked outbound fetch" from deep inside
 * vendor code instead of naming the actual mistake: a test that forgot to
 * inject `deps.createClient` into `createGeminiSdkClient(...)`.
 */
vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof GoogleGenAiSdk>();
  return {
    ...actual,
    GoogleGenAI: class {
      constructor() {
        throw new Error(
          'network-guard: the real GoogleGenAI client was constructed — a test forgot to inject ' +
            'deps.createClient into createGeminiSdkClient(...). Tests must never drive a live ' +
            'model call; inject a stubbed GeminiLike instead.',
        );
      }
    },
  };
});

/**
 * Model credentials are stripped from `process.env` for every test.
 *
 * Without this, the suite's behavior depends on the developer's shell: a
 * machine with `GEMINI_API_KEY` exported runs the replay-mode tests in live
 * mode, because `run-command.ts` selects replay precisely by the absence of
 * the active provider's key. That is a real failure this guard caught, and
 * it fails in the worst way — green on CI, red locally, or the reverse.
 * A test that wants a credential sets one explicitly in its own body.
 */
const MODEL_CREDENTIAL_ENV_NAMES = ['GEMINI_API_KEY'] as const;

beforeEach(() => {
  for (const name of MODEL_CREDENTIAL_ENV_NAMES) {
    delete process.env[name];
  }
});

const realFetch = globalThis.fetch;

function hrefOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function hostnameOf(input: string | URL | Request): string | undefined {
  try {
    return new URL(hrefOf(input), 'http://localhost').hostname;
  } catch {
    return undefined;
  }
}

function isLoopback(hostname: string | undefined): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const hostname = hostnameOf(input);
      if (isLoopback(hostname)) {
        return realFetch(input, init);
      }
      throw new Error(
        `network-guard: blocked outbound fetch() to non-loopback host "${String(
          hostname,
        )}" (${hrefOf(input)}) — runner tests must never make a live model call or any other ` +
          'outbound network request. If this is a legitimate new test, talk to a local stub server ' +
          '(127.0.0.1, an OS-assigned port) instead of a real host.',
      );
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});
