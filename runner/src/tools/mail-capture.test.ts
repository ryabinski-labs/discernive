import { describe, expect, it } from 'vitest';
import { EvidenceRecorder } from '../evidence/recorder.js';
import type { ToolContext } from '../sdk/agent-tool.js';
import type { MailboxMessage, MailboxReader } from '../env/mailbox.js';
import { MailboxUnavailable } from '../env/mailbox.js';
import {
  attributeMessage,
  createAwaitEmailTool,
  DEFAULT_AWAIT_TIMEOUT_MS,
  extractLoginUrl,
  MAIL_CAPTURE_LIMIT,
  MAX_AWAIT_TIMEOUT_MS,
  renderMessage,
} from './mail-capture.js';

const CONTEXT: ToolContext = { cwd: '/repo', bashTimeoutMs: 1_000, maxOutputChars: 100_000 };
const ADDRESS = 'agent@inbox.example';
const START = new Date('2026-08-26T00:00:00.000Z');

function message(overrides: Partial<MailboxMessage> = {}): MailboxMessage {
  return {
    receivedAt: new Date('2026-08-26T00:00:05.000Z'),
    to: ADDRESS,
    subject: 'Your sign-in link',
    bodyText: 'Tap to sign in: https://app.example/auth/verify?token=abc123def456\n\nIgnore if this was not you.',
    ...overrides,
  };
}

/**
 * A mailbox whose contents are a script: each poll shifts one batch off the
 * front. An empty batch is "nothing has arrived yet", which is what drives the
 * polling loop without any real time passing.
 */
function scriptedMailbox(batches: readonly (readonly MailboxMessage[])[]): { mailbox: MailboxReader; calls: { to: string; since: Date }[] } {
  const remaining = [...batches];
  const calls: { to: string; since: Date }[] = [];
  return {
    calls,
    mailbox: {
      messagesTo(to: string, since: Date): Promise<readonly MailboxMessage[]> {
        calls.push({ to, since });
        return Promise.resolve(remaining.shift() ?? []);
      },
    },
  };
}

function toolWith(
  batches: readonly (readonly MailboxMessage[])[],
  options: { recorder?: EvidenceRecorder; tokenParam?: string; clock?: () => Date; targetHosts?: readonly string[] } = {},
) {
  const recorder = options.recorder ?? new EvidenceRecorder([], () => START);
  const { mailbox, calls } = scriptedMailbox(batches);
  // Advances a second per read so a poll loop reaches its deadline without
  // waiting one, and so `now()` is never the same instant twice.
  let ticks = 0;
  const clock = options.clock ?? ((): Date => new Date(START.getTime() + ticks++ * 1_000));
  const tool = createAwaitEmailTool({
    mailbox,
    address: ADDRESS,
    // The host the default fixture's link points at, so a test that says
    // nothing about attribution reads its own mail.
    targetHosts: options.targetHosts ?? ['app.example'],
    recorder,
    ...(options.tokenParam === undefined ? {} : { tokenParam: options.tokenParam }),
    now: clock,
    sleep: () => Promise.resolve(),
  });
  return { tool, recorder, calls };
}

describe('extractLoginUrl', () => {
  it('returns the whole URL, not just the token — following the link is the capability under test', () => {
    expect(extractLoginUrl('go here https://app.example/verify?token=abc')).toBe('https://app.example/verify?token=abc');
  });

  it('honours a product whose parameter is not named "token"', () => {
    expect(extractLoginUrl('https://app.example/verify?code=xyz', 'code')).toBe('https://app.example/verify?code=xyz');
    expect(extractLoginUrl('https://app.example/verify?code=xyz')).toBeUndefined();
  });

  it('ignores URLs that carry no token, so a footer or tracking link is not mistaken for a credential', () => {
    const body = 'https://example.com/unsubscribe?id=9 and https://app.example/verify?token=real';
    expect(extractLoginUrl(body)).toBe('https://app.example/verify?token=real');
  });

  it('returns undefined for a message with no link at all', () => {
    expect(extractLoginUrl('Your code is 123456.')).toBeUndefined();
  });

  it('skips a string that looks like a URL but does not parse', () => {
    expect(extractLoginUrl('http://[bad and https://app.example/v?token=t')).toBe('https://app.example/v?token=t');
  });

  it('ignores an empty token value', () => {
    expect(extractLoginUrl('https://app.example/verify?token=')).toBeUndefined();
  });
});

describe('renderMessage', () => {
  it('states recipient, subject and receipt time above the body', () => {
    expect(renderMessage(message({ bodyText: 'hello' }))).toBe(
      ['To: agent@inbox.example', 'Subject: Your sign-in link', 'Received: 2026-08-26T00:00:05.000Z', '', 'hello'].join('\n'),
    );
  });
});

describe('await_email — retrieving what the target sent', () => {
  it('captures the message and returns an evidence_id and the login URL', async () => {
    const { tool, recorder } = toolWith([[message()]]);
    const out = await tool.run({ summary: 'the sign-in link' }, CONTEXT);

    expect(out).toContain('evidence_id: ');
    expect(out).toContain('login_url: https://app.example/auth/verify?token=abc123def456');
    expect(out).toContain('received "Your sign-in link"');

    const [artifact] = recorder.all();
    expect(artifact?.kind).toBe('email');
    expect(artifact?.summary).toBe('the sign-in link');
    expect(artifact?.call?.path).toContain(ADDRESS);
  });

  /**
   * The whole payload of this tool is a live credential. The model must be
   * handed it — a tool that withheld the link would have fetched the mail and
   * kept the only part that completes the flow — but the durable artifact must
   * not keep it. That split is the design, so it is asserted directly.
   */
  it('redacts the token from the stored artifact while still returning the link to the model', async () => {
    const { tool, recorder } = toolWith([[message()]]);
    const out = await tool.run({ summary: 'the sign-in link' }, CONTEXT);

    expect(out).toContain('abc123def456');
    const [artifact] = recorder.all();
    expect(artifact?.body).not.toContain('abc123def456');
  });

  /**
   * The shape-pattern layer catches the default `?token=` spelling on its own.
   * Announcing the literal value to the recorder is what covers a product
   * whose parameter is named something the pattern set has never heard of —
   * and this is the case that fails without it.
   */
  it('redacts a token whose parameter name no shape pattern would recognise', async () => {
    const body = 'Sign in: https://app.example/verify?whatsit=zzz-secret-zzz';
    const { tool, recorder } = toolWith([[message({ bodyText: body })]], { tokenParam: 'whatsit' });
    const out = await tool.run({ summary: 'link' }, CONTEXT);

    expect(out).toContain('login_url: https://app.example/verify?whatsit=zzz-secret-zzz');
    expect(recorder.all()[0]?.body).not.toContain('zzz-secret-zzz');
  });

  it('polls until the message arrives rather than answering on the first empty read', async () => {
    const { tool, calls } = toolWith([[], [], [message()]]);
    const out = await tool.run({ summary: 'link' }, CONTEXT);

    expect(calls).toHaveLength(3);
    expect(out).toContain('evidence_id: ');
  });

  it('reads only the address it was constructed with, whatever the model passes', async () => {
    const { tool, calls } = toolWith([[message()]]);
    await tool.run({ summary: 'link', to: 'someone-else@example.com', address: 'victim@example.com' }, CONTEXT);

    expect(calls[0]?.to).toBe(ADDRESS);
  });

  it('filters by subject when asked, and keeps waiting for one that matches', async () => {
    const other = message({ subject: 'Weekly digest', receivedAt: new Date('2026-08-26T00:00:03.000Z') });
    const { tool } = toolWith([[other], [other, message()]]);
    const out = await tool.run({ summary: 'link', subject_contains: 'SIGN-IN' }, CONTEXT);

    expect(out).toContain('received "Your sign-in link"');
  });

  /**
   * The watermark is what keeps a stale token from a previous attempt from
   * satisfying the current one, and what makes two links requested in one
   * batch resolve to two different messages rather than the same one twice.
   */
  it('never returns the same message twice, and advances its window past what it handed out', async () => {
    const first = message({ subject: 'Link one', receivedAt: new Date('2026-08-26T00:00:05.000Z') });
    const second = message({ subject: 'Link two', receivedAt: new Date('2026-08-26T00:00:09.000Z') });
    const { tool, calls } = toolWith([[first], [second]]);

    const one = await tool.run({ summary: 'first link' }, CONTEXT);
    const two = await tool.run({ summary: 'second link' }, CONTEXT);

    expect(one).toContain('received "Link one"');
    expect(two).toContain('received "Link two"');
    expect(calls[1]?.since).toEqual(first.receivedAt);
  });

  it('leaves the window open when nothing arrived, so mail still in flight is not skipped past', async () => {
    const { tool, calls } = toolWith([[], []]);
    await tool.run({ summary: 'link', timeout_seconds: 1 }, CONTEXT);
    await tool.run({ summary: 'link again', timeout_seconds: 1 }, CONTEXT);

    expect(calls.every((call) => call.since.getTime() === START.getTime())).toBe(true);
  });

  it('reports an absence without capturing anything — a non-event is not evidence', async () => {
    const { tool, recorder } = toolWith([[], []]);
    const out = await tool.run({ summary: 'link', timeout_seconds: 1 }, CONTEXT);

    expect(out).toContain('no mail arrived');
    expect(out).toContain('Nothing was captured');
    expect(recorder.all()).toHaveLength(0);
  });

  it('names the subject filter in the absence message so the model can tell "no mail" from "no matching mail"', async () => {
    const { tool } = toolWith([[message({ subject: 'Weekly digest' })]]);
    const out = await tool.run({ summary: 'link', subject_contains: 'sign-in', timeout_seconds: 1 }, CONTEXT);

    expect(out).toContain('whose subject contains "sign-in"');
  });

  it('says so when the message carries no link, rather than implying one was found', async () => {
    const { tool } = toolWith([[message({ bodyText: 'Your code is 123456.' })]]);
    const out = await tool.run({ summary: 'the code' }, CONTEXT);

    expect(out).toContain('No link carrying a "token" parameter was found');
    expect(out).not.toContain('login_url');
  });
});

/**
 * The inbox is the tenant's, not the project's: every product this platform
 * assesses receives its login mail at the same address, so a run has to decide
 * which of it is its own. These pin that decision, and the cost of getting it
 * wrong — another product's live single-use link written into this project's
 * evidence and handed to a model told to follow it in a browser.
 */
describe('attributeMessage — telling this run\'s mail from a neighbour\'s', () => {
  it('accepts a login link from the target itself', () => {
    const result = attributeMessage('Sign in: https://app.example/auth/verify?token=t', 'token', ['app.example']);
    expect(result.attributable).toBe(true);
    expect(result.rejectedHosts).toEqual([]);
  });

  it('accepts a link from a relative of the target, which is how a product with split origins sends mail', () => {
    expect(attributeMessage('https://mail.app.example/v?token=t', 'token', ['app.example']).attributable).toBe(true);
    expect(attributeMessage('https://app.example/v?token=t', 'token', ['mail.app.example']).attributable).toBe(true);
  });

  it('refuses a look-alike host rather than treating a shared suffix as kinship', () => {
    const result = attributeMessage('https://evil-app.example/v?token=t', 'token', ['app.example']);
    expect(result.attributable).toBe(false);
    expect(result.rejectedHosts).toEqual(['evil-app.example']);
  });

  it('refuses another product\'s login mail and names who sent it', () => {
    const result = attributeMessage('Sign in: https://offermettle.com/auth/verify?token=live', 'token', ['nightlamp.app']);
    expect(result.attributable).toBe(false);
    expect(result.rejectedHosts).toEqual(['offermettle.com']);
  });

  /**
   * The narrow half of the rule. Without a sender the provider does not give
   * us, a message with no link cannot be attributed to anyone — and refusing
   * it would break the ordinary captures this tool exists for.
   */
  it('accepts a message carrying no login link at all', () => {
    const result = attributeMessage('Your code is 481923. It expires in ten minutes.', 'token', ['app.example']);
    expect(result.attributable).toBe(true);
    expect(result.rejectedHosts).toEqual([]);
  });

  it('accepts a message that carries the target\'s link beside a foreign one', () => {
    const body = 'https://other.test/v?token=theirs and https://app.example/v?token=ours';
    const result = attributeMessage(body, 'token', ['app.example']);
    expect(result.attributable).toBe(true);
    // Nothing to report: the message was captured, and `extractLoginUrl` is
    // what keeps the foreign link from being the one handed over.
    expect(result.rejectedHosts).toEqual([]);
  });

  it('attributes nothing when the run cannot say what its target is', () => {
    expect(attributeMessage('https://app.example/v?token=t', 'token', []).attributable).toBe(false);
  });

  it('deduplicates and sorts the hosts it rejected, so the message reads the same every run', () => {
    const body = 'https://b.test/v?token=1 https://a.test/v?token=2 https://b.test/v?token=3';
    expect(attributeMessage(body, 'token', ['app.example']).rejectedHosts).toEqual(['a.test', 'b.test']);
  });
});

describe('await_email — a shared inbox', () => {
  it('does not capture another product\'s login mail, and says why nothing arrived', async () => {
    const foreign = message({
      subject: 'Sign in to Offermettle',
      bodyText: 'Sign in: https://offermettle.com/auth/verify?token=live-credential',
    });
    const { tool, recorder } = toolWith([[foreign], [foreign], [foreign]], { targetHosts: ['nightlamp.app'] });

    const out = await tool.run({ summary: 'the sign-in link' }, CONTEXT);

    expect(out).toContain('offermettle.com');
    expect(out).toContain('another one and was left alone');
    // The whole point: the credential never reaches the model or the bundle.
    expect(out).not.toContain('live-credential');
    expect(out).not.toContain('evidence_id');
    expect(recorder.all()).toHaveLength(0);
  });

  it('waits past a neighbour\'s mail and captures its own when it lands', async () => {
    const foreign = message({
      receivedAt: new Date('2026-08-26T00:00:03.000Z'),
      subject: 'Sign in to Offermettle',
      bodyText: 'https://offermettle.com/auth/verify?token=theirs',
    });
    const mine = message({ receivedAt: new Date('2026-08-26T00:00:07.000Z') });
    const { tool } = toolWith([[foreign], [foreign, mine]]);

    const out = await tool.run({ summary: 'the sign-in link' }, CONTEXT);

    expect(out).toContain('evidence_id');
    expect(out).toContain('login_url: https://app.example/auth/verify?token=abc123def456');
    expect(out).not.toContain('theirs');
  });

  /**
   * A neighbour's message is skipped, not consumed: the watermark must stay
   * where it was or this run's own mail, arriving a second later, would fall
   * outside the window and never be seen.
   */
  it('does not advance its window past mail it refused', async () => {
    const foreign = message({ bodyText: 'https://offermettle.com/v?token=theirs' });
    const { tool, calls } = toolWith([[foreign], [foreign], [foreign]], { targetHosts: ['nightlamp.app'] });

    await tool.run({ summary: 'link' }, CONTEXT);

    expect(calls.length).toBeGreaterThan(1);
    const windows = new Set(calls.map((call) => call.since.toISOString()));
    expect(windows.size).toBe(1);
  });

  it('hands over the target\'s link, not the foreign one sharing the message', async () => {
    const mixed = message({
      bodyText: 'Old: https://offermettle.com/auth/verify?token=theirs\nNew: https://app.example/auth/verify?token=ours',
    });
    const { tool } = toolWith([[mixed]]);

    const out = await tool.run({ summary: 'link' }, CONTEXT);

    expect(out).toContain('login_url: https://app.example/auth/verify?token=ours');
    expect(out).not.toContain('login_url: https://offermettle.com');
  });
});

describe('await_email — refusals and failures', () => {
  it('requires a non-empty summary', async () => {
    const { tool, calls } = toolWith([[message()]]);
    for (const bad of [{}, { summary: '' }, { summary: '   ' }, { summary: 7 }]) {
      expect(await tool.run(bad, CONTEXT)).toContain('non-empty "summary" is required');
    }
    expect(calls).toHaveLength(0);
  });

  /**
   * A mailbox refusing the request is this platform misconfigured. Saying so
   * is what stops the model writing it up as the product failing to send mail
   * — the exact confusion that produced blocked reasons describing the runner
   * as though they described the target.
   */
  it('names a mailbox failure as the platform\'s, not the product\'s', async () => {
    const recorder = new EvidenceRecorder([], () => START);
    const tool = createAwaitEmailTool({
      mailbox: { messagesTo: () => Promise.reject(new MailboxUnavailable('rejected the API key (HTTP 401)')) },
      address: ADDRESS,
      targetHosts: ['app.example'],
      recorder,
      now: () => START,
      sleep: () => Promise.resolve(),
    });
    const out = await tool.run({ summary: 'link' }, CONTEXT);

    expect(out).toContain('This is a runner configuration problem');
    expect(out).toContain('do not file a finding about the product');
    expect(recorder.all()).toHaveLength(0);
  });

  it('reports a transport failure without capturing it', async () => {
    const recorder = new EvidenceRecorder([], () => START);
    const tool = createAwaitEmailTool({
      mailbox: { messagesTo: () => Promise.reject(new Error('ECONNRESET')) },
      address: ADDRESS,
      targetHosts: ['app.example'],
      recorder,
      now: () => START,
      sleep: () => Promise.resolve(),
    });
    const out = await tool.run({ summary: 'link' }, CONTEXT);

    expect(out).toContain('reading the mailbox failed (ECONNRESET)');
    expect(recorder.all()).toHaveLength(0);
  });

  it('reports a rejection that is not an Error at all', async () => {
    const tool = createAwaitEmailTool({
      // Rejecting with a bare string is the whole point of this case: a
      // `MailboxReader` is an interface any implementation may satisfy, and
      // the tool has to survive one that throws something other than an Error
      // rather than rendering "[object Object]" into the model's transcript.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      mailbox: { messagesTo: () => Promise.reject('socket closed') },
      address: ADDRESS,
      targetHosts: ['app.example'],
      recorder: new EvidenceRecorder([], () => START),
      now: () => START,
      sleep: () => Promise.resolve(),
    });

    expect(await tool.run({ summary: 'link' }, CONTEXT)).toContain('reading the mailbox failed (socket closed)');
  });

  it('truncates a body that would otherwise dominate the hand-off', async () => {
    const { tool, recorder } = toolWith([[message({ bodyText: 'x'.repeat(MAIL_CAPTURE_LIMIT * 2) })]]);
    await tool.run({ summary: 'a very long message' }, CONTEXT);

    const body = recorder.all()[0]?.body ?? '';
    expect(body).toContain(`[truncated at ${String(MAIL_CAPTURE_LIMIT)} bytes]`);
    expect(body.length).toBeLessThan(MAIL_CAPTURE_LIMIT + 200);
  });
});

describe('await_email — the wait is bounded', () => {
  /**
   * A phase's wall-clock and turn budget are shared across every capability in
   * its batch. An uncapped wait lets one capability spend the batch on mail
   * that was never sent and block the rest.
   */
  it('caps the wait the model may ask for', async () => {
    let ticks = 0;
    const { mailbox } = scriptedMailbox([]);
    const tool = createAwaitEmailTool({
      mailbox,
      address: ADDRESS,
      targetHosts: ['app.example'],
      recorder: new EvidenceRecorder([], () => START),
      // A minute per read, so a request for a day of waiting reaches its
      // deadline in a handful of polls and the reported bound is the cap
      // rather than what was asked for.
      now: () => new Date(START.getTime() + ticks++ * 60_000),
      sleep: () => Promise.resolve(),
    });

    const out = await tool.run({ summary: 'link', timeout_seconds: 86_400 }, CONTEXT);
    expect(out).toContain(`within ${String(MAX_AWAIT_TIMEOUT_MS / 1000)}s`);
  });

  it('falls back to the default when no timeout is given', async () => {
    const { tool } = toolWith([[], [], [], []], { clock: (() => { let t = 0; return (): Date => new Date(START.getTime() + t++ * DEFAULT_AWAIT_TIMEOUT_MS); })() });
    const out = await tool.run({ summary: 'link' }, CONTEXT);
    expect(out).toContain(`within ${String(DEFAULT_AWAIT_TIMEOUT_MS / 1000)}s`);
  });

  it('ignores a non-numeric or absurdly small timeout rather than spinning', async () => {
    const { tool } = toolWith([[], []]);
    const out = await tool.run({ summary: 'link', timeout_seconds: 0 }, CONTEXT);
    expect(out).toContain('Nothing was captured');
  });
});
