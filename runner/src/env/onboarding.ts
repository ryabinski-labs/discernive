/**
 * First-run onboarding, for a no-login product whose client mints its identity
 * only when asked to.
 *
 * ## Why this exists
 *
 * `env/self-provisioned.ts` was built on an assumption that turns out to be
 * false for real products: that loading the app is enough to make its client
 * create an identity. Some do mint on load. Others put the mint behind a
 * first-run screen — a display name to type, a "create my identity" button to
 * press — and a run that only loads the page reads an empty `localStorage`,
 * concludes `identity_not_minted`, and fails provisioning against a product
 * that is working exactly as designed. That is the same class of error the
 * whole auth mode was added to stop: a platform gap reported as a product
 * defect.
 *
 * The shape of that first-run screen is not knowable in advance. It is a
 * different component in every product, its markup changes without notice, and
 * a selector supplied at project-creation time is stale the first time the
 * product ships a redesign. So this is driven by a model looking at the page,
 * the same way the testing phase drives everything else.
 *
 * ## The containment that makes it safe to run against production
 *
 * This is the one place in the runner where a model acts on a target *before*
 * the testing policy exists, so the bounds are here rather than inherited:
 *
 *  - **Three tools, and nothing else.** No shell, no filesystem, no network
 *    beyond what the page itself issues. The model can look at the page, click
 *    something on it, and type into something on it.
 *  - **Same origin only.** Every action is refused if the page has navigated
 *    off the origin the identity is being minted for. An onboarding flow that
 *    bounces to a third-party sign-in is not onboarding as this mode defines
 *    it, and driving a stranger's login form is not something a provisioning
 *    step should do.
 *  - **It stops the moment the identity exists.** `isDone` is re-checked after
 *    every single action, and once it answers true every further action is
 *    refused with a message telling the model to finish. The mint is the goal
 *    and also the stop condition, which is what keeps the model from wandering
 *    into the product proper and writing server-side state on a production
 *    target.
 *  - **A hard action ceiling** regardless of what the model does with its
 *    turns, so a model that never converges costs a bounded amount and fails
 *    the check rather than running until the provisioning deadline.
 *
 * The residual risk is real and worth stating plainly: between the first action
 * and the mint, the model is clicking on a live product. Onboarding screens are
 * client-local by nature — the whole premise of the mode is that the identity
 * is generated on the device — but a product that registers the new identity
 * server-side will see that registration. That is inherent to provisioning an
 * identity at all, not something this loop adds.
 */
import type { AgentTool } from '../sdk/agent-tool.js';
import type { AuditLog, SdkClient } from '../sdk/client.js';

/**
 * The slice of a Playwright `Page` this module needs.
 *
 * A port rather than the real type so the loop is testable without Chromium:
 * every test in `onboarding.test.ts` drives a fake page. It also keeps the
 * surface honest — what is not on this interface cannot be reached from an
 * onboarding session, and `evaluate` is deliberately absent so no amount of
 * prompting turns this into arbitrary script execution against the target.
 */
export interface OnboardingPage {
  /** The page's current URL, re-read before every action for the origin check. */
  url(): string;
  /**
   * A compact description of what a user could act on right now — see
   * `describeInteractiveElements` for the shape and why it is not raw HTML.
   */
  describe(): Promise<readonly InteractiveElement[]>;
  click(ref: string): Promise<void>;
  fill(ref: string, value: string): Promise<void>;
}

/** One thing on the page a person could act on. */
export interface InteractiveElement {
  /** Stable handle the model passes back to `onboarding_click` / `onboarding_fill`. */
  readonly ref: string;
  /** `button`, `textbox`, `link`, `checkbox`, … — what it is, not what it is made of. */
  readonly role: string;
  /** Its accessible name, label, or placeholder. Empty when it has none. */
  readonly name: string;
  /** Present for inputs that already hold something. */
  readonly value?: string;
}

export interface OnboardingAttempt {
  readonly ok: boolean;
  readonly detail: string;
  /** How many click/fill actions were actually performed. */
  readonly actions: number;
}

/**
 * Drives one first-run onboarding to the point where `isDone` answers true.
 *
 * A seam for the same reason `IdentityMintCheck` is one: the real
 * implementation calls a model, and neither `self-provisioned.ts`'s tests nor
 * `mode-b.ts`'s should. `isDone` is supplied by the caller because only the
 * caller knows what counts as an identity for this project — this module knows
 * how to operate a page, not what it is looking for.
 */
export type OnboardingAgent = (
  page: OnboardingPage,
  isDone: () => Promise<boolean>,
  signal: AbortSignal,
) => Promise<OnboardingAttempt>;

/**
 * Hard ceiling on click/fill actions in one onboarding.
 *
 * Sized for the flow this exists to complete — read the screen, fill a name,
 * press the button — with room for a two-step variant and a misfire, and no
 * room to explore a product. A flow that needs more than this is not first-run
 * onboarding, and failing the check is the correct outcome: the run then says
 * the identity was not minted, which is true, rather than driving an unknown
 * number of actions against a live target.
 */
export const MAX_ONBOARDING_ACTIONS = 12;

/** Turn ceiling for the session. Above the action ceiling, since looking costs turns too. */
const MAX_ONBOARDING_TURNS = 24;

/** Cost ceiling for one onboarding, in USD. Provisioning is not where a run's budget should go. */
const MAX_ONBOARDING_BUDGET_USD = 0.5;

const SYSTEM_PROMPT = [
  'You are completing the first-run onboarding of a web application so that its client creates the',
  'on-device identity it uses instead of an account. This runs before any testing: you are not',
  'evaluating this product, looking for defects, or exploring it.',
  '',
  'Do exactly what a new user does on a first-run screen and nothing more: read what is on the page,',
  'fill in what it asks for, and confirm. Where a field is optional or cosmetic — a display name, an',
  'avatar — supply a plain, obviously-synthetic value and move on. Never enter anything that looks',
  'like a real person, and never enter a password, card number, or contact detail.',
  '',
  'Stop the moment the identity exists. The tools tell you when that has happened, and every action',
  'after it will be refused. Do not click anything whose purpose is to use the product rather than to',
  'finish onboarding — do not send a message, create a document, invite anyone, start a purchase, or',
  'change a setting.',
  '',
  'If the page has no onboarding on it, or you cannot find a way through, say so and stop. Failing',
  'here is a correct outcome and is much better than acting on a live product at random.',
].join('\n');

const USER_PROMPT = [
  'The application is open at its onboarding entry point.',
  '',
  'Call onboarding_snapshot to see what is on the page, then use onboarding_click and onboarding_fill',
  'to complete the first-run flow. Take a fresh snapshot after each action — the page changes under',
  'you, and refs from an older snapshot may no longer mean the same thing.',
  '',
  'When the tools report the identity has been created, stop and reply with one sentence saying what',
  'you did. If you conclude there is nothing to complete, stop and say that instead.',
].join('\n');

export interface ModelOnboardingDeps {
  readonly sdkClient: SdkClient;
  readonly auditLog: AuditLog;
  /**
   * Absolute path the session's builtin tools are scoped to — the read-only
   * repo mount. A thunk because provisioning is configured before the repo is
   * checked out and `RepoSource.rootPath` throws until it is; this is called
   * when an onboarding actually runs, which is always after `prepare()`.
   */
  readonly mountedRepoPath: () => string;
  readonly apiKey?: string;
  /** Applies the non-destructive action policy. Set for every production target. */
  readonly nonDestructiveOnly?: boolean;
}

/** The origin an onboarding session is pinned to, for the same-origin refusal. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function renderElements(elements: readonly InteractiveElement[]): string {
  if (elements.length === 0) {
    return 'The page has nothing on it that can be clicked or typed into.';
  }
  return elements
    .map((el) => {
      const name = el.name.length > 0 ? ` "${el.name}"` : '';
      const value = el.value !== undefined && el.value.length > 0 ? ` (currently: ${el.value})` : '';
      return `${el.ref}: ${el.role}${name}${value}`;
    })
    .join('\n');
}

/**
 * Builds the three tools one onboarding session gets.
 *
 * The guards live here rather than in the prompt because a prompt is a request
 * and this is a boundary: `state` is closed over by all three, so the action
 * ceiling, the same-origin check and the stop-when-done rule hold whatever the
 * model decides to call.
 */
function onboardingTools(
  page: OnboardingPage,
  isDone: () => Promise<boolean>,
  origin: string,
  signal: AbortSignal,
  state: { actions: number; done: boolean },
): readonly AgentTool[] {
  /**
   * The one gate every action passes through. Returns the refusal to hand the
   * model, or `null` when the action may proceed.
   */
  function refuseAction(): string | null {
    if (state.done) {
      return 'The identity has already been created. Onboarding is complete — stop now and reply with what you did.';
    }
    if (signal.aborted) {
      return 'The provisioning deadline has passed. Stop now.';
    }
    if (state.actions >= MAX_ONBOARDING_ACTIONS) {
      return `The ${String(MAX_ONBOARDING_ACTIONS)}-action limit for onboarding is spent. Stop now and say what you were unable to complete.`;
    }
    const here = originOf(page.url());
    if (here !== origin) {
      return (
        `The page has navigated to ${here ?? 'an unreadable URL'}, which is not ${origin}. ` +
        'Onboarding only acts on the application itself, so no further action will be taken here. Stop now and say what happened.'
      );
    }
    return null;
  }

  /**
   * Re-checks the stop condition after an action and reports it in the same
   * result the model reads. Checking here — rather than once at the end —
   * is what makes the mint the stop condition rather than a thing noticed
   * afterwards.
   */
  async function settle(performed: string): Promise<string> {
    state.actions += 1;
    if (await isDone()) {
      state.done = true;
      return `${performed} The identity now exists — onboarding is complete. Stop and reply with what you did.`;
    }
    return `${performed} No identity yet. Take a fresh snapshot to see what changed.`;
  }

  return [
    {
      name: 'onboarding_snapshot',
      description:
        'Lists what is on the page right now that can be clicked or typed into, with the ref to pass to the other ' +
        'two tools. Take a fresh one after every action.',
      parameters: { type: 'object', properties: {} },
      run: async (): Promise<string> => {
        const here = originOf(page.url());
        if (here !== origin) {
          return `The page is at ${here ?? 'an unreadable URL'}, not ${origin}. Onboarding does not act off the application's own origin. Stop now.`;
        }
        return `Page ${page.url()}\n\n${renderElements(await page.describe())}`;
      },
    },
    {
      name: 'onboarding_click',
      description: 'Clicks one element from the most recent snapshot, by its ref.',
      parameters: {
        type: 'object',
        properties: { ref: { type: 'string', description: 'The ref of the element to click, from onboarding_snapshot.' } },
        required: ['ref'],
      },
      run: async (input: Record<string, unknown>): Promise<string> => {
        const refusal = refuseAction();
        if (refusal !== null) return refusal;
        const ref = typeof input['ref'] === 'string' ? input['ref'] : '';
        if (ref.length === 0) return 'onboarding_click needs a ref from the most recent snapshot.';
        await page.click(ref);
        return settle(`Clicked ${ref}.`);
      },
    },
    {
      name: 'onboarding_fill',
      description: 'Types a value into one input from the most recent snapshot, by its ref, replacing what is there.',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'The ref of the input to fill, from onboarding_snapshot.' },
          value: { type: 'string', description: 'The text to type. Keep it plain and obviously synthetic.' },
        },
        required: ['ref', 'value'],
      },
      run: async (input: Record<string, unknown>): Promise<string> => {
        const refusal = refuseAction();
        if (refusal !== null) return refusal;
        const ref = typeof input['ref'] === 'string' ? input['ref'] : '';
        const value = typeof input['value'] === 'string' ? input['value'] : '';
        if (ref.length === 0) return 'onboarding_fill needs a ref from the most recent snapshot.';
        await page.fill(ref, value);
        return settle(`Filled ${ref}.`);
      },
    },
  ];
}

/**
 * The real onboarding agent: one bounded model session over the three tools.
 *
 * Returns rather than throws on a model failure — an onboarding that could not
 * be driven is a failed identity check with a reason, not a crashed run, and
 * `checkIdentityMint` already knows how to report that. The one thing it does
 * not swallow is the deadline, which propagates so provisioning fails as a
 * timeout rather than as a mint that quietly did not happen.
 */
export function createModelOnboardingAgent(deps: ModelOnboardingDeps): OnboardingAgent {
  return async (page, isDone, signal) => {
    const origin = originOf(page.url());
    if (origin === null) {
      return { ok: false, detail: `the onboarding page is at an unreadable URL (${page.url()})`, actions: 0 };
    }

    const state = { actions: 0, done: false };
    try {
      const query = deps.sdkClient.run(USER_PROMPT, {
        mountedRepoPath: deps.mountedRepoPath(),
        maxBudgetUsd: MAX_ONBOARDING_BUDGET_USD,
        maxTurns: MAX_ONBOARDING_TURNS,
        systemPromptAppend: SYSTEM_PROMPT,
        auditLog: deps.auditLog,
        // Onboarding is a fixed, shallow procedure on a screen that is in front
        // of the model. It is tool-volume-bound, not reasoning-depth-bound.
        modelTier: 'fast',
        ...(deps.apiKey === undefined ? {} : { apiKey: deps.apiKey }),
        ...(deps.nonDestructiveOnly === undefined ? {} : { nonDestructiveOnly: deps.nonDestructiveOnly }),
        extraTools: onboardingTools(page, isDone, origin, signal, state),
      });
      for await (const message of query) {
        // The messages are not read: what happened is measured on the page, not
        // reported by the model. Draining the generator is what runs the session.
        void message;
        if (state.done || signal.aborted) break;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { ok: false, detail: `the onboarding session failed: ${reason}`, actions: state.actions };
    }

    // Re-checked rather than trusting `state.done`: the session may have ended
    // between the last action and here, and the page is the authority.
    if (await isDone()) {
      return { ok: true, detail: `onboarding completed in ${String(state.actions)} action(s)`, actions: state.actions };
    }
    return {
      ok: false,
      detail:
        state.actions === 0
          ? 'onboarding was attempted but nothing on the page could be acted on'
          : `onboarding ran ${String(state.actions)} action(s) without the client minting an identity`,
      actions: state.actions,
    };
  };
}
