import { describe, expect, it } from 'vitest';
import { asToolResult } from '../sdk/agent-tool.js';

import { createModelOnboardingAgent, MAX_ONBOARDING_ACTIONS } from './onboarding.js';
import type { InteractiveElement, OnboardingPage } from './onboarding.js';
import { AuditLog, createSdkClientFrom } from '../sdk/client.js';
import type { RunnerQueryConfig, SdkClient } from '../sdk/client.js';
import type { AgentTool } from '../sdk/agent-tool.js';
import type { Query, SDKMessage } from '../sdk/protocol.js';

const APP = 'https://app.example.dev';

const CONTEXT = { cwd: '/repo', bashTimeoutMs: 1_000, maxOutputChars: 10_000 };

/**
 * A page whose state the test controls directly. `actions` records what was
 * actually performed, which is how the containment tests below assert a refusal
 * — a refused action must leave no trace on the page, not merely return a
 * string that says it was refused.
 */
function fakePage(options: {
  readonly elements?: readonly InteractiveElement[];
  readonly url?: string;
} = {}): OnboardingPage & { readonly actions: string[]; url(): string; goTo(url: string): void } {
  const actions: string[] = [];
  let current = options.url ?? `${APP}/`;
  return {
    actions,
    url: () => current,
    goTo: (url: string) => {
      current = url;
    },
    describe: () => Promise.resolve(options.elements ?? [{ ref: 'e1', role: 'button', name: 'Create your identity' }]),
    click: (ref: string) => {
      actions.push(`click:${ref}`);
      return Promise.resolve();
    },
    fill: (ref: string, value: string) => {
      actions.push(`fill:${ref}=${value}`);
      return Promise.resolve();
    },
  };
}

/**
 * An `SdkClient` that hands the session's tools to `script` instead of a model.
 *
 * The tools are the whole subject here: the guards live in their closures, so
 * driving them directly is the same code path a model would take, minus a
 * model. `captured` exposes the config the session was started with, for the
 * assertions about ceilings and policy.
 */
function scriptedClient(script: (tools: ReadonlyMap<string, AgentTool>) => Promise<void>): {
  readonly client: SdkClient;
  configs: RunnerQueryConfig[];
} {
  const configs: RunnerQueryConfig[] = [];
  const client = createSdkClientFrom((_prompt, config): Query => {
    configs.push(config);
    const tools = new Map((config.extraTools ?? []).map((tool) => [tool.name, tool]));
    // Yields nothing on purpose: the session's messages are not what this
    // module reads, so the fake's whole job is to run `script` against the
    // tools the session was given.
    // eslint-disable-next-line require-yield
    async function* generator(): AsyncGenerator<SDKMessage, void> {
      await script(tools);
    }
    const generated = generator();
    return Object.assign(generated, {
      interrupt: () => Promise.resolve(undefined),
      setPermissionMode: () => Promise.resolve(),
    }) as Query;
  });
  return { client, configs };
}

function agentWith(
  script: (tools: ReadonlyMap<string, AgentTool>) => Promise<void>,
): { readonly agent: ReturnType<typeof createModelOnboardingAgent>; configs: RunnerQueryConfig[] } {
  const { client, configs } = scriptedClient(script);
  return {
    agent: createModelOnboardingAgent({
      sdkClient: client,
      auditLog: new AuditLog(),
      mountedRepoPath: () => '/repo',
    }),
    configs,
  };
}

/** An `isDone` that flips to true after `after` calls — a client that mints once onboarding is submitted. */
function mintsAfter(after: number): () => Promise<boolean> {
  let calls = 0;
  return () => {
    calls += 1;
    return Promise.resolve(calls > after);
  };
}

const never = (): Promise<boolean> => Promise.resolve(false);
const already = (): Promise<boolean> => Promise.resolve(true);

describe('createModelOnboardingAgent', () => {
  it('completes onboarding and reports the actions it took', async () => {
    const page = fakePage();
    const { agent } = agentWith(async (tools) => {
      await tools.get('onboarding_snapshot')!.run({}, CONTEXT);
      await tools.get('onboarding_fill')!.run({ ref: 'e1', value: 'tester' }, CONTEXT);
      await tools.get('onboarding_click')!.run({ ref: 'e2' }, CONTEXT);
    });

    const result = await agent(page, mintsAfter(1), new AbortController().signal);

    expect(result.ok).toBe(true);
    expect(result.actions).toBe(2);
    expect(page.actions).toEqual(['fill:e1=tester', 'click:e2']);
  });

  // The stop condition is the point of the design. A model that keeps going
  // after the identity exists is a model acting on a live product for no
  // reason, so the refusal has to be structural rather than a prompt request.
  it('refuses every action once the identity exists', async () => {
    const page = fakePage();
    const replies: string[] = [];
    const { agent } = agentWith(async (tools) => {
      replies.push(asToolResult(await tools.get('onboarding_click')!.run({ ref: 'e1' }, CONTEXT)).text);
      replies.push(asToolResult(await tools.get('onboarding_click')!.run({ ref: 'e2' }, CONTEXT)).text);
      replies.push(asToolResult(await tools.get('onboarding_fill')!.run({ ref: 'e3', value: 'x' }, CONTEXT)).text);
    });

    const result = await agent(page, mintsAfter(0), new AbortController().signal);

    expect(result.ok).toBe(true);
    // Only the first action ran; the two after the mint left no trace.
    expect(page.actions).toEqual(['click:e1']);
    expect(replies[0]).toContain('identity now exists');
    expect(replies[1]).toContain('already been created');
    expect(replies[2]).toContain('already been created');
  });

  it('refuses to act once the page has left the app origin', async () => {
    const page = fakePage();
    const replies: string[] = [];
    const { agent } = agentWith(async (tools) => {
      page.goTo('https://accounts.google.com/signin');
      replies.push(asToolResult(await tools.get('onboarding_click')!.run({ ref: 'e1' }, CONTEXT)).text);
      replies.push(asToolResult(await tools.get('onboarding_snapshot')!.run({}, CONTEXT)).text);
    });

    const result = await agent(page, never, new AbortController().signal);

    expect(result.ok).toBe(false);
    expect(page.actions).toEqual([]);
    expect(replies[0]).toContain('accounts.google.com');
    expect(replies[1]).toContain('does not act off');
  });

  it('stops acting at the action ceiling', async () => {
    const page = fakePage();
    let refusal = '';
    const { agent } = agentWith(async (tools) => {
      for (let i = 0; i < MAX_ONBOARDING_ACTIONS + 3; i += 1) {
        refusal = asToolResult(await tools.get('onboarding_click')!.run({ ref: `e${String(i)}` }, CONTEXT)).text;
      }
    });

    const result = await agent(page, never, new AbortController().signal);

    expect(page.actions).toHaveLength(MAX_ONBOARDING_ACTIONS);
    expect(refusal).toContain('limit for onboarding is spent');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('without the client minting an identity');
  });

  it('refuses to act after the provisioning deadline has passed', async () => {
    const page = fakePage();
    const controller = new AbortController();
    let reply = '';
    const { agent } = agentWith(async (tools) => {
      controller.abort();
      reply = asToolResult(await tools.get('onboarding_click')!.run({ ref: 'e1' }, CONTEXT)).text;
    });

    await agent(page, never, controller.signal);

    expect(page.actions).toEqual([]);
    expect(reply).toContain('deadline has passed');
  });

  // A model that answers with the wrong shape must not become a crashed run:
  // provisioning already knows how to report an identity that was not minted.
  it('reports a missing ref rather than acting on nothing', async () => {
    const page = fakePage();
    const replies: string[] = [];
    const { agent } = agentWith(async (tools) => {
      replies.push(asToolResult(await tools.get('onboarding_click')!.run({}, CONTEXT)).text);
      replies.push(asToolResult(await tools.get('onboarding_fill')!.run({ value: 'x' }, CONTEXT)).text);
    });

    await agent(page, never, new AbortController().signal);

    expect(page.actions).toEqual([]);
    expect(replies[0]).toContain('needs a ref');
    expect(replies[1]).toContain('needs a ref');
  });

  it('turns a failed session into a failed attempt, not a thrown run', async () => {
    const page = fakePage();
    const { agent } = agentWith(() => Promise.reject(new Error('model unavailable')));

    const result = await agent(page, never, new AbortController().signal);

    expect(result.ok).toBe(false);
    expect(result.detail).toContain('model unavailable');
  });

  it('says nothing could be acted on when the session took no action', async () => {
    const { agent } = agentWith(async (tools) => {
      await tools.get('onboarding_snapshot')!.run({}, CONTEXT);
    });

    const result = await agent(fakePage({ elements: [] }), never, new AbortController().signal);

    expect(result.ok).toBe(false);
    expect(result.actions).toBe(0);
    expect(result.detail).toContain('nothing on the page could be acted on');
  });

  it('reports an unreadable page URL without starting a session', async () => {
    const { agent, configs } = agentWith(() => Promise.resolve());

    const result = await agent(fakePage({ url: 'not-a-url' }), never, new AbortController().signal);

    expect(result.ok).toBe(false);
    expect(result.detail).toContain('unreadable URL');
    expect(configs).toHaveLength(0);
  });

  // The identity may appear between the last action and the session ending —
  // an app that writes on unload, a mint that settled late. The page is the
  // authority on whether this worked, not the loop's own bookkeeping.
  it('trusts the page over its own bookkeeping when the session ends', async () => {
    const { agent } = agentWith(() => Promise.resolve());

    const result = await agent(fakePage(), already, new AbortController().signal);

    expect(result.ok).toBe(true);
    expect(result.actions).toBe(0);
  });

  it('renders the page for the model, and says plainly when there is nothing on it', async () => {
    let populated = '';
    let empty = '';
    const { agent } = agentWith(async (tools) => {
      populated = asToolResult(await tools.get('onboarding_snapshot')!.run({}, CONTEXT)).text;
    });
    await agent(
      fakePage({ elements: [{ ref: 'e1', role: 'text', name: 'Display name', value: 'me' }] }),
      never,
      new AbortController().signal,
    );
    expect(populated).toContain('e1: text "Display name" (currently: me)');

    const { agent: bare } = agentWith(async (tools) => {
      empty = asToolResult(await tools.get('onboarding_snapshot')!.run({}, CONTEXT)).text;
    });
    await bare(fakePage({ elements: [] }), never, new AbortController().signal);
    expect(empty).toContain('nothing on it that can be clicked or typed into');
  });

  // Provisioning is not where a run's budget or turns should go, and the
  // session must carry the target's action policy like every other one.
  it('bounds the session and carries the non-destructive policy', async () => {
    const { client } = scriptedClient(() => Promise.resolve());
    const configs: RunnerQueryConfig[] = [];
    const wrapped: SdkClient = {
      mode: client.mode,
      run: (prompt, config) => {
        configs.push(config);
        return client.run(prompt, config);
      },
    };
    const agent = createModelOnboardingAgent({
      sdkClient: wrapped,
      auditLog: new AuditLog(),
      mountedRepoPath: () => '/repo',
      nonDestructiveOnly: true,
      apiKey: 'k',
    });

    await agent(fakePage(), never, new AbortController().signal);

    const config = configs[0]!;
    expect(config.nonDestructiveOnly).toBe(true);
    expect(config.maxTurns).toBeLessThanOrEqual(24);
    expect(config.maxBudgetUsd).toBeLessThanOrEqual(0.5);
    expect(config.apiKey).toBe('k');
    // Only the three onboarding tools — no shell, no filesystem, no navigation.
    expect((config.extraTools ?? []).map((t) => t.name).sort()).toEqual([
      'onboarding_click',
      'onboarding_fill',
      'onboarding_snapshot',
    ]);
  });

  // Draining the session is what runs it, so the loop has to stop draining once
  // the identity exists — otherwise a model that keeps talking keeps the
  // provisioning deadline burning after the check has already succeeded.
  it('stops draining the session once the identity exists', async () => {
    let yielded = 0;
    const configs: RunnerQueryConfig[] = [];
    const client = createSdkClientFrom((_prompt, config): Query => {
      configs.push(config);
      const tools = new Map((config.extraTools ?? []).map((tool) => [tool.name, tool]));
      async function* generator(): AsyncGenerator<SDKMessage, void> {
        await tools.get('onboarding_click')!.run({ ref: 'e1' }, CONTEXT);
        for (let i = 0; i < 5; i += 1) {
          yielded += 1;
          yield { type: 'assistant', uuid: `u${String(i)}`, session_id: 's', message: { content: [] } } as unknown as SDKMessage;
        }
      }
      return Object.assign(generator(), {
        interrupt: () => Promise.resolve(undefined),
        setPermissionMode: () => Promise.resolve(),
      }) as Query;
    });
    const agent = createModelOnboardingAgent({
      sdkClient: client,
      auditLog: new AuditLog(),
      mountedRepoPath: () => '/repo',
    });

    const result = await agent(fakePage(), mintsAfter(0), new AbortController().signal);

    expect(result.ok).toBe(true);
    expect(yielded).toBe(1);
  });

  it('stops draining the session when the deadline passes', async () => {
    let yielded = 0;
    const controller = new AbortController();
    const client = createSdkClientFrom((_prompt, _config): Query => {
      async function* generator(): AsyncGenerator<SDKMessage, void> {
        for (let i = 0; i < 5; i += 1) {
          await Promise.resolve();
          yielded += 1;
          if (i === 0) controller.abort();
          yield { type: 'assistant', uuid: `u${String(i)}`, session_id: 's', message: { content: [] } } as unknown as SDKMessage;
        }
      }
      return Object.assign(generator(), {
        interrupt: () => Promise.resolve(undefined),
        setPermissionMode: () => Promise.resolve(),
      }) as Query;
    });
    const agent = createModelOnboardingAgent({
      sdkClient: client,
      auditLog: new AuditLog(),
      mountedRepoPath: () => '/repo',
    });

    await agent(fakePage(), never, controller.signal);

    expect(yielded).toBe(1);
  });

  // `mountedRepoPath` is a thunk because the provider is built before the repo
  // is checked out; reading it eagerly would throw on every run that configures
  // a target, whether or not onboarding ever happens.
  it('does not resolve the repo path until an onboarding actually runs', () => {
    let resolved = 0;
    createModelOnboardingAgent({
      sdkClient: scriptedClient(() => Promise.resolve()).client,
      auditLog: new AuditLog(),
      mountedRepoPath: () => {
        resolved += 1;
        return '/repo';
      },
    });
    expect(resolved).toBe(0);
  });
});
