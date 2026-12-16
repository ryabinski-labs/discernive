/**
 * Tests for the Gemini agent runtime.
 *
 * Every test injects a stubbed `GeminiLike`, so no test makes a live model
 * call (docs/CONVENTIONS.md "Testing"). The stub returns canned
 * `GenerateContentResponse` shapes, which is also what makes the token
 * accounting assertions exact rather than approximate.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import { AuditLog } from '../client.js';
import type { RunnerQueryConfig } from '../client.js';
import type { Sandbox } from '../../sandbox/types.js';
import { MODEL_CHAIN, MODEL_FOR_TIER, createGeminiSdkClient, dropEmptyOptionalStrings } from './client.js';
import { TESTING_OUTPUT_SCHEMA } from '../../phases/testing-output-schema.js';
import type { GeminiLike } from './client.js';
import { GEMINI_MODEL_RATES, UnknownModelRateError, priceUsage } from './pricing.js';

const MODEL = 'gemini-2.5-pro';

/** Builds a canned response: optional text, optional function calls, and token usage. */
function response(args: {
  text?: string;
  calls?: { name: string; args: Record<string, unknown> }[];
  inputTokens?: number;
  outputTokens?: number;
  /** Omitted on purpose in most tests — the live API sets it, and a stub that always did would hide how an absent one is treated. */
  finishReason?: string;
}): GenerateContentResponse {
  const parts: Record<string, unknown>[] = [];
  if (args.text !== undefined) {
    parts.push({ text: args.text });
  }
  for (const call of args.calls ?? []) {
    parts.push({ functionCall: { name: call.name, args: call.args } });
  }
  return {
    candidates: [
      {
        content: { role: 'model', parts },
        ...(args.finishReason === undefined ? {} : { finishReason: args.finishReason }),
      },
    ],
    usageMetadata: {
      promptTokenCount: args.inputTokens ?? 100,
      candidatesTokenCount: args.outputTokens ?? 50,
      cachedContentTokenCount: 0,
    },
  } as unknown as GenerateContentResponse;
}

/** A stub that replays `queue` in order and records every request it received. */
/**
 * A queued `Error` is thrown from `generateContent` rather than returned, so a
 * test can stage a transport failure — the case where the request never
 * reaches the API at all — next to ordinary responses.
 */
function stubGemini(queue: (GenerateContentResponse | Error)[]): {
  client: GeminiLike;
  requests: { model: string; contents: unknown[]; config?: Record<string, unknown> }[];
} {
  const requests: { model: string; contents: unknown[]; config?: Record<string, unknown> }[] = [];
  let index = 0;
  return {
    requests,
    client: {
      models: {
        generateContent(request) {
          requests.push(request);
          const next = queue[index];
          index += 1;
          if (next === undefined) {
            throw new Error(`stub exhausted: no response queued for call ${String(index)}`);
          }
          if (next instanceof Error) {
            throw next;
          }
          return Promise.resolve(next);
        },
      },
    },
  };
}

/** The shape Node's fetch actually produces: a bare message with the real condition on `cause`. */
function fetchFailed(code = 'ECONNRESET'): Error {
  const error = new Error('fetch failed');
  error.cause = Object.assign(new Error('read ECONNRESET'), { code });
  return error;
}

/**
 * The 503 Gemini actually returns under load, verbatim from the error that
 * ended `target-web/run-3`'s comprehension phase on 2026-08-15.
 */
function serviceUnavailable(): Error {
  return new Error(
    '{"error":{"code":503,"message":"This model is currently experiencing high demand. ' +
      'Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}',
  );
}

/**
 * Retries must not actually wait. Injected everywhere rather than only in the
 * retry tests, so adding a retry to a code path can never silently make the
 * suite sleep for real.
 */
const noSleep = (): Promise<void> => Promise.resolve();

async function baseConfig(overrides: Partial<RunnerQueryConfig> = {}): Promise<RunnerQueryConfig> {
  const repo = await mkdtemp(join(tmpdir(), 'gemini-runtime-'));
  return {
    mountedRepoPath: repo,
    maxBudgetUsd: 8,
    maxTurns: 10,
    systemPromptAppend: 'You are testing a product.',
    auditLog: new AuditLog(),
    apiKey: 'test-key-not-a-real-credential',
    ...overrides,
  };
}

async function collect(query: AsyncIterable<unknown>): Promise<Record<string, unknown>[]> {
  const messages: Record<string, unknown>[] = [];
  for await (const message of query) {
    messages.push(message as Record<string, unknown>);
  }
  return messages;
}

// The empty-string stripper, against the schema shape it actually runs on.
//
// `dropEmptyOptionalStrings` had no direct test, and the indirect ones all
// used flat schemas — so nothing exercised the case the runtime always hits:
// TESTING_OUTPUT_SCHEMA embeds finding.schema.json whole, keeping its own
// `$id`, which opens a new schema resource. Every `#/$defs/...` ref inside a
// finding resolves against THAT, not the wrapper, and resolving against the
// wrapper found nothing because the wrapper has no `$defs`.
describe('dropEmptyOptionalStrings across an embedded schema resource', () => {
  const finding = (overrides: Record<string, unknown> = {}) => ({
    capability_key: 'api:orders:list',
    dimension: 'functional',
    severity: 'high',
    title: 'Broken',
    user_impact: 'users blocked',
    location: { kind: 'endpoint', value: 'GET /orders' },
    expected_behavior: 'works',
    observed_behavior: 'does not',
    evidence: [{ kind: 'api_response', ref: 'ev-1' }],
    recommendation: { summary: 'fix', location: 'handlers.go', target_behavior: '' },
    ...overrides,
  })

  interface StrippedFinding {
    title?: string
    recommendation: Record<string, unknown>
    cause?: Record<string, unknown>
    evidence: Record<string, unknown>[]
  }

  const strip = (findings: unknown[]): StrippedFinding[] =>
    (
      dropEmptyOptionalStrings(
        { dimension_results: [], findings },
        TESTING_OUTPUT_SCHEMA,
        TESTING_OUTPUT_SCHEMA,
      ) as { findings: StrippedFinding[] }
    ).findings

  // The pre-existing half: Gemini fills every declared property, so a finding
  // it had no target behaviour for arrived with `""`. That violates
  // minLength 1, validateFinding rejects it, and admitFinding drops the whole
  // finding — silently, on findings that were otherwise complete.
  it('drops an empty optional string inside a $ref-ed sub-object', () => {
    const out = strip([finding()])
    expect(out[0]!.recommendation).not.toHaveProperty('target_behavior')
    expect(out[0]!.recommendation.summary).toBe('fix')
  })

  it('drops an empty evidence_ref inside a $ref-ed cause', () => {
    const out = strip([
      finding({ cause: { statement: 'the handler is unregistered', basis: 'conjecture', evidence_ref: '' } }),
    ])
    expect(out[0]!.cause).not.toHaveProperty('evidence_ref')
    expect(out[0]!.cause?.basis).toBe('conjecture')
    expect(out[0]!.cause?.statement).toBe('the handler is unregistered')
  })

  // The guard the function's own doc comment insists on: this exists to stop
  // discarding good data, not to start hiding bad data. A REQUIRED field that
  // came back empty must survive to fail validation loudly.
  it('leaves a required empty string alone so it still fails validation', () => {
    const out = strip([finding({ title: '' })])
    expect(out[0]!.title).toBe('')
  })

  it('leaves a non-empty value untouched', () => {
    const out = strip([
      finding({ recommendation: { summary: 'fix', location: 'handlers.go', target_behavior: 'returns 200' } }),
    ])
    expect(out[0]!.recommendation.target_behavior).toBe('returns 200')
  })

  // An optional string with no minLength is a field where "" is a legitimate
  // value, and deleting it would be inventing an absence.
  it('keeps an empty optional string the schema does not constrain', () => {
    const out = strip([finding({ evidence: [{ kind: 'api_response', ref: 'ev-1', caption: '' }] })])
    expect(out[0]!.evidence[0]).toHaveProperty('caption', '')
  })
})

describe('createGeminiSdkClient', () => {
  // Replaces the equivalent assertion that used to live in sdk/client.test.ts
  // against the Claude SDK's `query()`. That one mattered because the SDK
  // reached the model by spawning a CLI — outbound traffic no `fetch` stub
  // could see — so the module mock was the only thing standing between a
  // forgotten injection and a billed call. This runtime talks HTTP in-process,
  // so the `fetch` stub is a genuine second line; the constructor mock is what
  // makes the failure name the actual mistake. Either way the backstop has to
  // be shown firing, or "no test makes a live model call" is a claim resting
  // on a guard nothing exercises.
  it('a forgotten deps.createClient falls through to the real GoogleGenAI, which the network guard replaces with a throwing stub', async () => {
    const config = await baseConfig();
    const sdk = createGeminiSdkClient({ sleep: noSleep, model: MODEL });

    await expect(collect(sdk.run('Do something live.', config) as AsyncIterable<unknown>)).rejects.toThrow(
      /network-guard: the real GoogleGenAI client was constructed/,
    );
  });

  it('emits an SDKMessage-shaped stream the existing consumers can read unchanged', async () => {
    const { client } = stubGemini([response({ text: 'I looked at the repo.' })]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });
    const config = await baseConfig();

    const messages = await collect(sdk.run('Explore this repository.', config) as AsyncIterable<unknown>);

    // `record/recorder.ts`'s extractModel reads the model off this message to
    // stamp a fixture's meta.json. Without it every Gemini fixture would be
    // written as "model": "unknown" and nothing on disk would say which
    // runtime produced it.
    expect(messages[0]).toMatchObject({ type: 'system', subtype: 'init', model: MODEL });
    // The exact shape `phases/comprehension.ts`'s extractAssistantTextLines
    // duck-types against.
    expect(messages[1]).toMatchObject({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'I looked at the repo.' }] },
    });
    // The exact shape `pipeline.ts`'s tapQuery duck-types against.
    const result = messages.at(-1);
    expect(result).toMatchObject({ type: 'result', subtype: 'success' });
    expect(typeof result?.total_cost_usd).toBe('number');
  });

  it('sends the tier the phase asked for, and prices the call at that model', async () => {
    const { client, requests } = stubGemini([response({ text: 'done' })]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client });
    const config = await baseConfig({ modelTier: 'fast' });

    const messages = await collect(sdk.run('Test this product.', config) as AsyncIterable<unknown>);

    expect(requests[0]?.model).toBe('gemini-2.5-flash');
    expect(messages[0]).toMatchObject({ model: 'gemini-2.5-flash' });
  });

  it('defaults to the expensive tier when a caller names none', async () => {
    // Deliberate: a too-small model fails by producing less, and producing
    // less is indistinguishable from a product that had less to find. An
    // over-spend shows up on a bill; an under-measurement shows up nowhere.
    const { client, requests } = stubGemini([response({ text: 'done' })]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client });

    await collect(sdk.run('Explore.', await baseConfig()) as AsyncIterable<unknown>);

    expect(requests[0]?.model).toBe(MODEL_FOR_TIER.deep);
    expect(requests[0]?.model).not.toBe(MODEL_FOR_TIER.fast);
  });

  it('prices every tier model, so no phase can run un-budget-guarded', () => {
    // priceUsage throws on an unknown model, deliberately — a run whose cost
    // cannot be computed cannot be budget-guarded. That makes a tier pointing
    // at an unpriced model a crash on the first live call, which is a bad
    // place to find out.
    for (const model of Object.values(MODEL_FOR_TIER)) {
      expect(() => priceUsage(model, { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 0 })).not.toThrow();
    }
  });

  it('lets an explicit model pin override the phase tier', async () => {
    const { client, requests } = stubGemini([response({ text: 'done' })]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: 'gemini-2.5-flash-lite' });

    await collect(sdk.run('Explore.', await baseConfig({ modelTier: 'deep' })) as AsyncIterable<unknown>);

    expect(requests[0]?.model).toBe('gemini-2.5-flash-lite');
  });

  it('names the tools the session actually had, so a fixture distinguishes withheld from unused', async () => {
    const { client } = stubGemini([response({ text: 'done' })]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });
    const config = await baseConfig({
      extraTools: [
        {
          name: 'browser_screenshot',
          description: 'stub',
          parameters: { type: 'object', properties: {} },
          run: () => Promise.resolve('ok'),
        },
      ],
    });

    const messages = await collect(sdk.run('Test this product.', config) as AsyncIterable<unknown>);

    // A replayed stream that never calls browser_screenshot looks identical
    // whether the tool was withheld by the non-destructive policy or simply
    // never used. This is what tells the two apart afterwards.
    expect(messages[0]?.tools).toContain('browser_screenshot');
    expect(messages[0]?.tools).toContain('Bash');
  });

  it('runs a tool the model asked for and feeds the output back on the next turn', async () => {
    const config = await baseConfig();
    await writeFile(join(config.mountedRepoPath, 'README.md'), 'Example Math\nA math tutoring product.\n');

    const { client, requests } = stubGemini([
      response({ calls: [{ name: 'Read', args: { file_path: 'README.md' } }] }),
      response({ text: 'It is a math tutoring product.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('What is this?', config) as AsyncIterable<unknown>);

    // Second request carries the model turn plus our function response.
    expect(requests).toHaveLength(2);
    const secondContents = JSON.stringify(requests[1]?.contents);
    expect(secondContents).toContain('A math tutoring product.');
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
  });

  it('puts an image a tool returned into the model’s next turn, beside its function response', async () => {
    // The whole of D5 rests on this one part being sent. Before it, every tool
    // returned a string: `browser_screenshot` captured a PNG, stored it, and
    // told the model an id — and a model asked to grade a rendering it cannot
    // see does not report blindness, it reports that the page looks fine.
    const config = await baseConfig({
      extraTools: [
        {
          name: 'inspect_layout',
          description: 'stub',
          parameters: { type: 'object', properties: {} },
          run: () => Promise.resolve({ text: 'Measured /pricing.', images: [{ mimeType: 'image/png', data: 'QUJD', caption: 'Pricing at 1280px' }] }),
        },
      ],
    });
    const { client, requests } = stubGemini([
      response({ calls: [{ name: 'inspect_layout', args: {} }] }),
      response({ text: 'The pricing table crowds its third column at 1280px.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    await collect(sdk.run('Assess the visual quality.', config) as AsyncIterable<unknown>);

    const turn = (requests[1]?.contents as { role: string; parts: Record<string, unknown>[] }[]).at(-1);
    expect(turn?.role).toBe('user');
    // Ordering is the only thing associating an image with the call it came
    // from — the Gemini API types a functionResponse's payload as JSON, so the
    // image cannot ride inside it.
    expect(turn?.parts[0]).toMatchObject({ functionResponse: { name: 'inspect_layout' } });
    expect(turn?.parts[1]).toMatchObject({ inlineData: { mimeType: 'image/png', data: 'QUJD' } });
  });

  // `MODEL_CONTEXT_IMAGE_LIMIT` bounds one image and says nothing about how
  // many accumulate. `contents` is append-only and re-sent whole on every
  // later turn — including the structured-output call that is the only
  // request whose value crosses the phase boundary — so an attached image is
  // paid for on every remaining turn, not once. D5 on a 95-capability target
  // gets ~456 turns at up to two viewport PNGs per call; enough of them push
  // the request past the provider limit, and a 400 is classed non-transient,
  // so the batch throws and every capability in it is blocked.
  it('stops attaching images once the session budget is spent, and says so', async () => {
    // ~5MB of raw bytes per image, so the first fits under the 6MB session
    // ceiling and the second cannot.
    const big = 'A'.repeat(Math.ceil((5 * 1024 * 1024 * 4) / 3));
    const config = await baseConfig({
      extraTools: [
        {
          name: 'inspect_layout',
          description: 'stub',
          parameters: { type: 'object', properties: {} },
          run: () => Promise.resolve({ text: 'Measured.', images: [{ mimeType: 'image/png', data: big }] }),
        },
      ],
    });
    const { client, requests } = stubGemini([
      response({ calls: [{ name: 'inspect_layout', args: {} }] }),
      response({ calls: [{ name: 'inspect_layout', args: {} }] }),
      response({ text: 'done' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    await collect(sdk.run('Assess the visual quality.', config) as AsyncIterable<unknown>);

    // Every recorded request aliases the SAME `contents` array — the loop
    // mutates one array and the stub stores a reference — so indexing by
    // request would read the final state three times over. Read the tool-result
    // turns positionally off that final transcript instead.
    const transcript = requests.at(-1)?.contents as { role: string; parts: Record<string, unknown>[] }[];
    const toolTurns = transcript.filter((turn) => turn.parts.some((part) => 'functionResponse' in part));
    expect(toolTurns).toHaveLength(2);

    // First call fits: the image is attached.
    expect(toolTurns[0]!.parts.some((part) => 'inlineData' in part)).toBe(true);

    // Second does not. The capture still happened and the evidence still
    // exists; what must never happen is the model describing a rendering it
    // was not shown, so the turn says so in words instead.
    const second = toolTurns[1]!;
    expect(second.parts.some((part) => 'inlineData' in part)).toBe(false);
    const text = second.parts.map((part) => String((part as { text?: string }).text ?? '')).join(' ');
    expect(text).toContain('was NOT attached');
    expect(text).toContain('You have not seen it');
    // The tool's own text survives alongside the refusal.
    expect(JSON.stringify(second)).toContain('Measured.');
  });

  it('leaves a text-only tool result exactly as it was, with no empty image part', async () => {
    const config = await baseConfig({
      extraTools: [
        {
          name: 'capture_doc',
          description: 'stub',
          parameters: { type: 'object', properties: {} },
          run: () => Promise.resolve('README.md, evidence_id: abc123'),
        },
      ],
    });
    const { client, requests } = stubGemini([
      response({ calls: [{ name: 'capture_doc', args: {} }] }),
      response({ text: 'Documented.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    await collect(sdk.run('Read the docs.', config) as AsyncIterable<unknown>);

    const turn = (requests[1]?.contents as { role: string; parts: Record<string, unknown>[] }[]).at(-1);
    expect(turn?.parts).toHaveLength(1);
    expect(turn?.parts[0]).toMatchObject({ functionResponse: { name: 'capture_doc' } });
  });

  it('denies a repo-mutating tool call through the same policy the SDK path used, and audits it', async () => {
    const config = await baseConfig();
    const { client, requests } = stubGemini([
      response({ calls: [{ name: 'Bash', args: { command: 'git commit -am "oops"' } }] }),
      response({ text: 'Understood, I will not mutate the repository.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    await collect(sdk.run('Commit something.', config) as AsyncIterable<unknown>);

    const entry = config.auditLog.entries.find((e) => e.tool_name === 'Bash');
    expect(entry?.decision).toBe('deny');
    expect(entry?.reason).toMatch(/git commit\/push/);
    // The denial reached the model as a tool result rather than being silently dropped.
    expect(JSON.stringify(requests[1]?.contents)).toContain('Denied:');
  });

  // `RunnerQueryConfig.env` is documented as "base environment the session's
  // shell tool runs under -- explicit, not read from `process.env`
  // implicitly", and this runtime dropped it: the run's injected tenant
  // credentials reached `Bash` only because `spawn` inherited the runner's
  // whole environment, which is the same accident that handed the shell
  // RUNNER_HMAC_SECRET (#227). With inheritance gone, this is the only
  // channel left, and `phases/testing.ts` tells the model in its system
  // prompt that those variables are set -- a capability that comes back
  // blocked because the credential never arrived is a platform defect
  // reported as a product result.
  it('runs the shell tool under the session environment it was configured with', async () => {
    const config = await baseConfig({ env: { ACME_STAGING_PASSWORD: 'tenant-secret-2c58' } });
    const { client, requests } = stubGemini([
      response({ calls: [{ name: 'Bash', args: { command: 'echo "cred=[$ACME_STAGING_PASSWORD]"' } }] }),
      response({ text: 'Authenticated.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    await collect(sdk.run('Test an authenticated capability.', config) as AsyncIterable<unknown>);

    expect(JSON.stringify(requests[1]?.contents)).toContain('cred=[tenant-secret-2c58]');
  });

  it('leaves the shell tool without a platform secret even so', async () => {
    process.env.RUNNER_HMAC_SECRET = 'hmac-canary-4f2a';
    try {
      const config = await baseConfig({ env: { ACME_STAGING_PASSWORD: 'tenant-secret-2c58' } });
      const { client, requests } = stubGemini([
        response({ calls: [{ name: 'Bash', args: { command: 'echo "platform=[$RUNNER_HMAC_SECRET]"' } }] }),
        response({ text: 'Nothing there.' }),
      ]);
      const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

      await collect(sdk.run('Read the environment.', config) as AsyncIterable<unknown>);

      const contents = JSON.stringify(requests[1]?.contents);
      expect(contents).toContain('platform=[]');
      expect(contents).not.toContain('hmac-canary');
    } finally {
      delete process.env.RUNNER_HMAC_SECRET;
    }
  });

  // The same channel, one layer up. `RunnerQueryConfig.sandbox` is the run's
  // one sandbox (AR-1, ADR 0038); if this runtime drops it, every repository
  // command executes through a module-level default instead, while the
  // hand-off's `sandbox` disclosure still names the one the run was given --
  // a claim the run did not earn, which is exactly what #189's R4 forbids.
  // `RunnerQueryConfig.env` was documented and dropped for months (#227), so
  // this wire gets a test rather than a reading.
  it('executes the shell tool through the sandbox it was configured with', async () => {
    const calls: string[][] = [];
    const recordingSandbox: Sandbox = {
      kind: 'test-double',
      isolation: 'None. A test double.',
      exec: (argv) => {
        calls.push([...argv]);
        return Promise.resolve({ stdout: 'from the sandbox', stderr: '', combined: 'from the sandbox', exitCode: 0, timedOut: false });
      },
      destroy: () => Promise.resolve(),
    };
    const config = await baseConfig({ sandbox: recordingSandbox });
    const { client, requests } = stubGemini([
      response({ calls: [{ name: 'Bash', args: { command: 'echo hello' } }] }),
      response({ text: 'Done.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    await collect(sdk.run('Run something.', config) as AsyncIterable<unknown>);

    expect(calls).toEqual([['sh', '-c', 'echo hello']]);
    expect(JSON.stringify(requests[1]?.contents)).toContain('from the sandbox');
  });

  it('never exposes a write tool, so a Write call has nothing to reach', async () => {
    const config = await baseConfig();
    const { client, requests } = stubGemini([
      response({ calls: [{ name: 'Write', args: { file_path: '/tmp/x', content: 'y' } }] }),
      response({ text: 'ok' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    await collect(sdk.run('Write a file.', config) as AsyncIterable<unknown>);

    const declared = JSON.stringify(requests[0]?.config?.tools);
    expect(declared).not.toContain('Write');
    expect(declared).not.toContain('Edit');
    expect(JSON.stringify(requests[1]?.contents)).toContain('no tool named');
  });

  it('stops with error_max_turns and still reports what it spent', async () => {
    const config = await baseConfig({ maxTurns: 2 });
    const { client } = stubGemini([
      response({ calls: [{ name: 'Bash', args: { command: 'echo one' } }] }),
      response({ calls: [{ name: 'Bash', args: { command: 'echo two' } }] }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Loop forever.', config) as AsyncIterable<unknown>);

    const result = messages.at(-1);
    expect(result).toMatchObject({ type: 'result', subtype: 'error_max_turns' });
    // Budget memory: a run that hits a ceiling still reports its true spend
    // rather than zeroing it out.
    expect(result?.total_cost_usd).toBeGreaterThan(0);
  });

  it('stops with error_max_budget_usd once priced spend crosses the ceiling', async () => {
    // 1M output tokens at $10/M = $10.00, well past a $0.50 ceiling.
    const config = await baseConfig({ maxBudgetUsd: 0.5 });
    const { client } = stubGemini([
      response({ calls: [{ name: 'Bash', args: { command: 'echo hi' } }], outputTokens: 1_000_000 }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Spend a lot.', config) as AsyncIterable<unknown>);

    const result = messages.at(-1);
    expect(result).toMatchObject({ type: 'result', subtype: 'error_max_budget_usd' });
    expect(result?.total_cost_usd).toBeGreaterThan(0.5);
  });

  it('produces structured output through a separate schema-constrained call', async () => {
    const config = await baseConfig({
      structuredOutputSchema: {
        type: 'object',
        properties: { capabilities: { type: 'array', items: { type: 'string' } } },
        required: ['capabilities'],
      },
    });
    const { client, requests } = stubGemini([
      response({ text: 'Done exploring.' }),
      response({ text: '{"capabilities":["login","checkout"]}' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Map the capabilities.', config) as AsyncIterable<unknown>);

    // The structured call is tool-free and schema-constrained.
    expect(requests[1]?.config?.responseMimeType).toBe('application/json');
    expect(requests[1]?.config?.tools).toBeUndefined();
    expect(messages.at(-1)).toMatchObject({
      type: 'result',
      subtype: 'success',
      structured_output: { capabilities: ['login', 'checkout'] },
    });
  });

  it('refuses to read a response cut short by MAX_TOKENS as a finished answer', async () => {
    // The shape that made this necessary: a turn truncated mid-sentence makes
    // no function calls, which is byte-for-byte how the loop recognises "the
    // model is done exploring". Without the finishReason check this run ends
    // in `success` carrying a capability map that stops wherever the token
    // limit landed — and nothing downstream can tell that from a small product.
    const config = await baseConfig();
    const { client } = stubGemini([
      response({ text: 'The product supports login, and', finishReason: 'MAX_TOKENS' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Map the capabilities.', config) as AsyncIterable<unknown>);

    const result = messages.at(-1);
    expect(result).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
    expect(String(result?.result)).toContain('MAX_TOKENS');
    // The partial answer stays in the stream: it is the only evidence of where
    // the model ran out.
    expect(messages.some((m) => m.type === 'assistant')).toBe(true);
    // Truncated or not, the call was billed.
    expect(result?.total_cost_usd).toBeGreaterThan(0);
  });

  it('re-issues a turn the API could not parse instead of discarding the session', async () => {
    // Recorded live: a testing session died at turn 57 with
    // MALFORMED_FUNCTION_CALL, taking fifty-odd turns of real HTTP evidence
    // with it and degrading the phase to whatever its checkpoints carried.
    // Unlike MAX_TOKENS or SAFETY, this reason says nothing about the model's
    // answer — the API could not parse one tool call, and because there was no
    // usable part to append, the conversation the retry re-sends is identical.
    const config = await baseConfig();
    const { client, requests } = stubGemini([
      response({ calls: [{ name: 'Glob', args: { pattern: '**/*.go' } }], finishReason: 'MALFORMED_FUNCTION_CALL' }),
      response({ text: 'Found the routes.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Explore this repository.', config) as AsyncIterable<unknown>);

    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
    // Re-sent unchanged: the malformed turn contributed nothing to `contents`,
    // so a second request carrying a longer history would mean the loop had
    // appended a part the API told it it could not read.
    expect(requests).toHaveLength(2);
    // Still just the original user prompt: the malformed turn appended nothing,
    // so a longer history here would mean the loop had re-sent a part the API
    // had already told it it could not read.
    expect(requests[1]?.contents).toHaveLength(1);
    // The retry is spend the operator paid for, so it is in the transcript and
    // therefore in the fixture.
    const note = messages.find(
      (m) => m.type === 'assistant' && JSON.stringify(m).includes('MALFORMED_FUNCTION_CALL'),
    );
    expect(note).toBeDefined();
    expect(JSON.stringify(note)).toContain('retry 1 of 2');
  });

  it('re-issues a request that never reached the API instead of discarding the session', async () => {
    // Recorded live: target-web/run-5, 2026-08-15. Comprehension died on
    // "fetch failed" after 15 turns and testing after 9, $0.58 of real spend
    // between them, and both fixtures came back measuring nothing. Nothing was
    // sampled and nothing was charged, so the conversation the retry re-sends
    // is identical — the request simply never happened.
    const config = await baseConfig();
    const { client, requests } = stubGemini([fetchFailed(), response({ text: 'Found the routes.' })]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Explore this repository.', config) as AsyncIterable<unknown>);

    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.contents).toHaveLength(1);
    const note = messages.find((m) => m.type === 'assistant' && JSON.stringify(m).includes('did not reach Gemini'));
    expect(note).toBeDefined();
    expect(JSON.stringify(note)).toContain('retry 1 of 3');
  });

  it('re-issues the structured-output call, the one request whose loss discards every turn above it', async () => {
    const schema = { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1 } } };
    const config = await baseConfig({ structuredOutputSchema: schema });
    const { client, requests } = stubGemini([
      response({ text: 'Done exploring.' }),
      fetchFailed('UND_ERR_SOCKET'),
      response({ text: '{"name":"target-web"}' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Map the capabilities.', config) as AsyncIterable<unknown>);

    expect(messages.at(-1)).toMatchObject({
      type: 'result',
      subtype: 'success',
      structured_output: { name: 'target-web' },
    });
    expect(requests).toHaveLength(3);
  });

  it('reports an API it genuinely cannot reach rather than retrying to the ceiling', async () => {
    const config = await baseConfig();
    const { client, requests } = stubGemini([
      fetchFailed(),
      fetchFailed(),
      fetchFailed(),
      fetchFailed(),
      response({ text: 'This must never be reached.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Explore this repository.', config) as AsyncIterable<unknown>);

    // One original attempt plus MAX_TRANSPORT_RETRIES, then the failure surfaces.
    expect(requests).toHaveLength(4);
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
    expect(JSON.stringify(messages.at(-1))).toContain('fetch failed');
  });

  it('surfaces a refusal immediately rather than treating it as a dropped connection', async () => {
    // The bound is only safe because this set is narrow: a 400, a quota
    // refusal or a safety block is the API answering, and retrying it spends
    // real money to be told the same thing three more times.
    const config = await baseConfig();
    const { client, requests } = stubGemini([
      new Error('got status: 429 Too Many Requests. {"error":{"message":"Resource has been exhausted"}}'),
      response({ text: 'This must never be reached.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Explore this repository.', config) as AsyncIterable<unknown>);

    expect(requests).toHaveLength(1);
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
  });

  it('re-issues a request the API declined as temporarily unavailable', async () => {
    // Regression: on 2026-08-15 a single 503 "experiencing high demand" ended
    // target-web/run-3's comprehension phase after 8 turns and wrote a fixture
    // with an empty capability map. The request reached Gemini, so it is not a
    // transport failure — but nothing was sampled and nothing was charged, so
    // it is just as re-issuable.
    const config = await baseConfig();
    const { client, requests } = stubGemini([
      serviceUnavailable(),
      response({ text: 'Recovered after the backend cleared.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Explore this repository.', config) as AsyncIterable<unknown>);

    expect(requests).toHaveLength(2);
    // The conversation is unchanged, so the retry re-sends exactly one turn.
    expect(requests[1]?.contents).toHaveLength(1);
    const transcript = JSON.stringify(messages);
    expect(transcript).toContain('temporarily unavailable');
    expect(transcript).toContain('retry 1 of 3');
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
  });

  it('waits longer before each successive retry instead of spending the budget instantly', async () => {
    // A backend answering "spikes in demand are usually temporary" is still
    // saturated a millisecond later, so retrying with no pause would convert
    // the retry budget into three guaranteed failures.
    const config = await baseConfig();
    const { client } = stubGemini([
      serviceUnavailable(),
      serviceUnavailable(),
      response({ text: 'Recovered on the third attempt.' }),
    ]);
    const waits: number[] = [];
    const sdk = createGeminiSdkClient({
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
      createClient: () => client,
      model: MODEL,
    });

    await collect(sdk.run('Explore this repository.', config) as AsyncIterable<unknown>);

    expect(waits).toEqual([2000, 4000]);
  });

  it('reports a backend that is saturated every time rather than retrying to the ceiling', async () => {
    const config = await baseConfig();
    const { client, requests } = stubGemini([
      serviceUnavailable(),
      serviceUnavailable(),
      serviceUnavailable(),
      serviceUnavailable(),
      response({ text: 'This must never be reached.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Explore this repository.', config) as AsyncIterable<unknown>);

    expect(requests).toHaveLength(4);
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
    expect(JSON.stringify(messages.at(-1))).toContain('503');
  });

  it('does not fall back to a weaker model when the backend is merely busy', async () => {
    // A 503 must not walk the model chain: swapping to a smaller model over a
    // condition that clears on its own silently changes what the run measured.
    const config = await baseConfig();
    const { client, requests } = stubGemini([
      serviceUnavailable(),
      response({ text: 'Recovered on the same model.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client });

    await collect(sdk.run('Explore this repository.', config) as AsyncIterable<unknown>);

    expect(requests).toHaveLength(2);
    expect(requests[1]?.model).toBe(requests[0]?.model);
  });

  it('re-issues the structured-output call when the backend is busy, not just when the socket drops', async () => {
    const config = await baseConfig({
      structuredOutputSchema: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string', minLength: 1 } },
      },
    });
    const { client, requests } = stubGemini([
      response({ text: 'Exploration finished.' }),
      serviceUnavailable(),
      response({ text: JSON.stringify({ name: 'target-web' }) }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Explore this repository.', config) as AsyncIterable<unknown>);

    expect(requests).toHaveLength(3);
    expect(messages.at(-1)).toMatchObject({
      type: 'result',
      subtype: 'success',
      structured_output: { name: 'target-web' },
    });
  });

  it('gives up on a turn that is malformed every time rather than burning the ceilings', async () => {
    const config = await baseConfig();
    const { client, requests } = stubGemini([
      response({ finishReason: 'MALFORMED_FUNCTION_CALL' }),
      response({ finishReason: 'MALFORMED_FUNCTION_CALL' }),
      response({ finishReason: 'MALFORMED_FUNCTION_CALL' }),
      response({ text: 'This must never be reached.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Test the target.', config) as AsyncIterable<unknown>);

    // One original attempt plus MAX_MALFORMED_CALL_RETRIES.
    expect(requests).toHaveLength(3);
    const result = messages.at(-1);
    expect(result).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
    expect(String(result?.result)).toContain('MALFORMED_FUNCTION_CALL');
    // Every attempt was billed, and the failure says so.
    expect(result?.total_cost_usd).toBeGreaterThan(0);
  });

  it('stops a retry loop that has already spent the budget ceiling', async () => {
    // The retry must not be a way around the ceiling: a run that keeps paying
    // for unparseable turns past its budget is the failure mode `maxBudgetUsd`
    // exists to prevent.
    const config = await baseConfig({ maxBudgetUsd: 0.000_001 });
    const { client, requests } = stubGemini([
      response({ finishReason: 'MALFORMED_FUNCTION_CALL' }),
      response({ text: 'This must never be reached.' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Test the target.', config) as AsyncIterable<unknown>);

    expect(requests).toHaveLength(1);
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'error_max_budget_usd' });
  });

  it('fails a filtered response rather than reporting the filter as an answer', async () => {
    const config = await baseConfig();
    const { client } = stubGemini([response({ finishReason: 'SAFETY' })]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Test the target.', config) as AsyncIterable<unknown>);

    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
    expect(String(messages.at(-1)?.result)).toContain('SAFETY');
  });

  it('rejects a truncated structured answer even when it happens to parse', async () => {
    // The case JSON.parse cannot catch on its own. Every field below is
    // optional, so a response truncated after `capabilities` is still valid
    // JSON — an object missing exactly the findings the model had not written
    // yet, which is the failure that looks most like a clean result.
    const config = await baseConfig({
      structuredOutputSchema: {
        type: 'object',
        properties: {
          capabilities: { type: 'array', items: { type: 'string' } },
          findings: { type: 'array', items: { type: 'string' } },
        },
      },
    });
    const { client } = stubGemini([
      response({ text: 'Done exploring.' }),
      response({ text: '{"capabilities":["login"]}', finishReason: 'MAX_TOKENS' }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Map the capabilities.', config) as AsyncIterable<unknown>);

    const result = messages.at(-1);
    expect(result).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
    expect(String(result?.result)).toContain('MAX_TOKENS');
    // Never handed on as a real answer — `record/structured-output.ts` only
    // reads a `success`, but the field must not be there to be misread either.
    expect(result?.structured_output).toBeUndefined();
  });

  it('accepts a normal STOP, and a response that names no reason at all', async () => {
    const config = await baseConfig();
    for (const finishReason of ['STOP', undefined]) {
      const { client } = stubGemini([
        response({ text: 'All done.', ...(finishReason === undefined ? {} : { finishReason }) }),
      ]);
      const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

      const messages = await collect(sdk.run('Explore.', config) as AsyncIterable<unknown>);

      expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
    }
  });

  // The real failure this prevents: a comprehension run returned a good
  // 15-capability map with "exclusion_reason": "" on every entry, the schema
  // rejected all fifteen, the phase degraded to an empty map, and the testing
  // phase then asked "Could you please provide the Capabilities to test?" and
  // reported zero dimensions and zero findings. A fully-mapped product
  // measured as an empty one, for one empty string per capability.
  it('drops an optional empty string the schema would reject, rather than losing the whole answer', async () => {
    const schema = {
      type: 'object',
      required: ['capabilities'],
      properties: {
        capabilities: {
          type: 'array',
          items: { $ref: '#/$defs/capability' },
        },
      },
      $defs: {
        capability: {
          type: 'object',
          required: ['capability_key'],
          properties: {
            capability_key: { type: 'string', minLength: 1 },
            exclusion_reason: { type: 'string', minLength: 1 },
            aliases: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    };
    const config = await baseConfig({ structuredOutputSchema: schema });
    const { client } = stubGemini([
      response({ text: 'Done exploring.' }),
      response({
        text: '{"capabilities":[{"capability_key":"web:auth:log-in","exclusion_reason":"","aliases":[]}]}',
      }),
    ]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Map the capabilities.', config) as AsyncIterable<unknown>);

    expect(messages.at(-1)).toMatchObject({
      type: 'result',
      subtype: 'success',
      structured_output: { capabilities: [{ capability_key: 'web:auth:log-in', aliases: [] }] },
    });
    const output = (messages.at(-1) as { structured_output: { capabilities: Record<string, unknown>[] } })
      .structured_output;
    expect(output.capabilities[0]).not.toHaveProperty('exclusion_reason');
  });

  it('leaves a required field empty rather than conjuring the problem away', async () => {
    // A required field that came back empty is a real defect in the answer.
    // Dropping it would turn a loud schema failure into a silently incomplete
    // record, which is the opposite of the point.
    const schema = {
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string', minLength: 1 } },
    };
    const config = await baseConfig({ structuredOutputSchema: schema });
    const { client } = stubGemini([response({ text: 'done' }), response({ text: '{"name":""}' })]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Describe it.', config) as AsyncIterable<unknown>);

    expect(messages.at(-1)).toMatchObject({ type: 'result', structured_output: { name: '' } });
  });

  it('keeps an optional empty string the schema actually permits', async () => {
    const schema = {
      type: 'object',
      required: [],
      properties: { note: { type: 'string' } },
    };
    const config = await baseConfig({ structuredOutputSchema: schema });
    const { client } = stubGemini([response({ text: 'done' }), response({ text: '{"note":""}' })]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Describe it.', config) as AsyncIterable<unknown>);

    expect(messages.at(-1)).toMatchObject({ type: 'result', structured_output: { note: '' } });
  });

  it('reports a missing credential as an execution error instead of calling the API', async () => {
    const config = await baseConfig({ apiKey: undefined });
    const { client, requests } = stubGemini([]);
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: MODEL });

    const messages = await collect(sdk.run('Anything.', config) as AsyncIterable<unknown>);

    expect(requests).toHaveLength(0);
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
  });
});

describe('priceUsage', () => {
  it('prices input, cached input, and output separately without double-charging the cached portion', () => {
    // 1M prompt tokens of which 400k were cached, 1M output.
    const rate = GEMINI_MODEL_RATES[MODEL];
    if (rate === undefined) {
      throw new Error(`${MODEL} must have a committed rate; priceUsage cannot budget-guard without one.`);
    }
    const cost = priceUsage(MODEL, { inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 1_000_000 });
    const expected = 0.6 * rate.inputPerMillion + 0.4 * rate.cachedInputPerMillion + rate.outputPerMillion;
    expect(cost).toBeCloseTo(expected, 10);
  });

  it('bills the whole call at the long-context band once the prompt crosses the threshold', () => {
    // Gemini 3.x Pro doubles above 200k prompt tokens. Comprehension over a
    // large repository is precisely the call that crosses it, and pricing it
    // at the short-context rate under-reports spend — so the budget guard
    // lets the run continue believing it has headroom it does not have.
    const model = 'gemini-3.1-pro-preview';
    const short = priceUsage(model, { inputTokens: 200_000, cachedInputTokens: 0, outputTokens: 0 });
    const long = priceUsage(model, { inputTokens: 200_001, cachedInputTokens: 0, outputTokens: 0 });

    expect(short).toBeCloseTo(0.4, 10);
    // One token more, the entire call reprices — not just the excess token.
    expect(long).toBeGreaterThan(short * 1.99);
  });

  it('refuses to price an unknown model rather than silently reporting $0', () => {
    expect(() => priceUsage('gemini-9-imaginary', { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 })).toThrow(
      UnknownModelRateError,
    );
  });
});

/**
 * Model resolution and the degrade path.
 *
 * `gemini-2.5-pro` was the original `deep` model and was retired out from
 * under this code while the ListModels endpoint still advertised it. Calling
 * it returned 404 "no longer available to new users", which meant every phase
 * returned `error_during_execution`: a run that measured nothing, reported
 * nothing, and consumed a slot. The catalogue is not authoritative about what
 * a key can reach, so the only reliable check is the call itself.
 */
describe('model resolution', () => {
  /** A stub that answers for `callable` and 404s for everything else, recording what was tried. */
  function stubWithCallable(callable: ReadonlySet<string>): {
    client: GeminiLike;
    tried: string[];
  } {
    const tried: string[] = [];
    return {
      tried,
      client: {
        models: {
          generateContent(request) {
            tried.push(request.model);
            if (!callable.has(request.model)) {
              return Promise.reject(
                new Error(`got status: 404 NOT_FOUND. models/${request.model} is not found for API version v1beta`),
              );
            }
            return Promise.resolve(response({ text: 'done' }));
          },
        },
      },
    };
  }

  it('falls through to the next model in the tier when the preferred one is gone', async () => {
    const { client, tried } = stubWithCallable(new Set([MODEL_CHAIN.deep[1] as string]));
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client });

    const messages = await collect(sdk.run('Explore.', await baseConfig()) as AsyncIterable<unknown>);

    expect(tried.slice(0, 2)).toEqual([MODEL_CHAIN.deep[0], MODEL_CHAIN.deep[1]]);
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
  });

  it('stamps init with the model that actually served the run, never the dead one', async () => {
    // A fixture's meta.json is written from this message. Recording the model
    // we asked for rather than the one that answered would make the fixture a
    // record of a session that never happened.
    const { client } = stubWithCallable(new Set([MODEL_CHAIN.deep[1] as string]));
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client });

    const messages = await collect(sdk.run('Explore.', await baseConfig()) as AsyncIterable<unknown>);

    expect(messages[0]).toMatchObject({ type: 'system', subtype: 'init', model: MODEL_CHAIN.deep[1] });
  });

  it('announces the degrade in the stream, not only in a log', async () => {
    // A `deep` phase served by a `fast` model measures less than the tier
    // specifies, and measuring less is invisible in the output. It has to be
    // legible wherever the run is read from — including the recorded fixture.
    const { client } = stubWithCallable(new Set([MODEL_CHAIN.deep[1] as string]));
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client });

    const messages = await collect(sdk.run('Explore.', await baseConfig()) as AsyncIterable<unknown>);
    const degraded = messages.find((message) => message.subtype === 'model_degraded');

    expect(degraded).toMatchObject({
      type: 'system',
      preferred_model: MODEL_CHAIN.deep[0],
      model: MODEL_CHAIN.deep[1],
    });
    expect(String(degraded?.reason)).toContain('not callable');
  });

  it('says nothing when the preferred model answers', async () => {
    const { client } = stubWithCallable(new Set([MODEL_CHAIN.deep[0] as string]));
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client });

    const messages = await collect(sdk.run('Explore.', await baseConfig()) as AsyncIterable<unknown>);

    expect(messages.some((message) => message.subtype === 'model_degraded')).toBe(false);
  });

  it('does not fall back on a transient failure', async () => {
    // Falling back on a rate limit or a 503 would move the run to a weaker
    // model over a condition that was going to clear on its own — and a change
    // of model is a change in what the run can measure.
    const tried: string[] = [];
    const client: GeminiLike = {
      models: {
        generateContent(request) {
          tried.push(request.model);
          return Promise.reject(new Error('got status: 429 RESOURCE_EXHAUSTED. Quota exceeded'));
        },
      },
    };
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client });

    const messages = await collect(sdk.run('Explore.', await baseConfig()) as AsyncIterable<unknown>);

    expect(tried).toEqual([MODEL_CHAIN.deep[0]]);
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
  });

  it('never substitutes a model an operator pinned explicitly', async () => {
    const { client, tried } = stubWithCallable(new Set([MODEL_CHAIN.deep[1] as string]));
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client, model: 'gemini-2.5-pro' });

    const messages = await collect(sdk.run('Explore.', await baseConfig()) as AsyncIterable<unknown>);

    expect(tried).toEqual(['gemini-2.5-pro']);
    expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
  });

  it('reports every model it tried when the whole tier is unreachable', async () => {
    const { client } = stubWithCallable(new Set());
    const sdk = createGeminiSdkClient({ sleep: noSleep, createClient: () => client });

    const messages = await collect(sdk.run('Explore.', await baseConfig()) as AsyncIterable<unknown>);
    const result = messages.at(-1);

    expect(result).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
    for (const model of MODEL_CHAIN.deep) {
      expect(String(result?.result)).toContain(model);
    }
  });

  it('prices every call in the chain, so a fallback model is never billed as free', () => {
    // `UnknownModelRateError` is fatal on purpose, so a model reachable by the
    // degrade path but absent from the rate table would turn a working
    // fallback into a crash mid-run.
    for (const tier of ['deep', 'fast'] as const) {
      for (const model of MODEL_CHAIN[tier]) {
        expect(GEMINI_MODEL_RATES[model]).toBeDefined();
      }
    }
  });
});
