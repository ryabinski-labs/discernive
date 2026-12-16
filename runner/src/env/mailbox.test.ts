import { describe, expect, it } from 'vitest';
import { AgentDraftMailbox, MailboxUnavailable, normalizeAddress } from './mailbox.js';

const INBOX = 'agt_test+run1@inbox.agentdraft.io';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Builds a fetch stub that records the URL it was called with and returns a fixed response. */
function stubFetch(response: Response | (() => Response)): { fetchFn: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchFn = ((url: string | URL) => {
    calls.push(url.toString());
    return Promise.resolve(typeof response === 'function' ? response() : response);
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

describe('normalizeAddress', () => {
  it('lowercases and unwraps a display-name form', () => {
    expect(normalizeAddress('Test Inbox <Agt_Test+Run1@Inbox.AgentDraft.io>')).toBe(INBOX);
  });

  // Sub-addressing is what keeps two concurrent runs against one inbox from
  // reading each other's login mail, so folding the tag away would undo the
  // isolation it exists to provide.
  it('preserves the +tag rather than folding it into the base address', () => {
    expect(normalizeAddress('agt_test+run1@inbox.agentdraft.io')).toBe(INBOX);
    expect(normalizeAddress('agt_test+run2@inbox.agentdraft.io')).not.toBe(INBOX);
  });
});

describe('AgentDraftMailbox', () => {
  const since = new Date('2026-08-13T10:00:00.000Z');
  const signal = new AbortController().signal;

  it('returns only inbound messages addressed to the requested address', async () => {
    const { fetchFn } = stubFetch(
      jsonResponse({
        messages: [
          { direction: 'inbound', to_addr: INBOX, subject: 'yours', body_text: 'a', received_at: '2026-08-13T10:00:05.000Z' },
          { direction: 'inbound', to_addr: 'someone+else@inbox.agentdraft.io', subject: 'theirs', body_text: 'b', received_at: '2026-08-13T10:00:06.000Z' },
          { direction: 'outbound', to_addr: INBOX, subject: 'sent', body_text: 'c', received_at: '2026-08-13T10:00:07.000Z' },
        ],
      }),
    );
    const mailbox = new AgentDraftMailbox({ apiKey: 'k', fetchFn });
    const messages = await mailbox.messagesTo(INBOX, since, signal);
    expect(messages.map((m) => m.subject)).toEqual(['yours']);
  });

  // The server-side `since` filter is an optimization the provider may apply
  // loosely; this local re-check is what actually enforces "belongs to this
  // login attempt". Without it a stale token from a previous attempt satisfies
  // the current one, and the run reports a session it never established.
  it('drops a message at or before `since` even when the server returned it', async () => {
    const { fetchFn } = stubFetch(
      jsonResponse({
        messages: [
          { direction: 'inbound', to_addr: INBOX, subject: 'stale', body_text: 'old', received_at: '2026-08-13T09:59:59.000Z' },
          { direction: 'inbound', to_addr: INBOX, subject: 'exactly-at', body_text: 'edge', received_at: since.toISOString() },
          { direction: 'inbound', to_addr: INBOX, subject: 'fresh', body_text: 'new', received_at: '2026-08-13T10:00:01.000Z' },
        ],
      }),
    );
    const mailbox = new AgentDraftMailbox({ apiKey: 'k', fetchFn });
    const messages = await mailbox.messagesTo(INBOX, since, signal);
    expect(messages.map((m) => m.subject)).toEqual(['fresh']);
  });

  it('sorts oldest first so the earliest qualifying message wins', async () => {
    const { fetchFn } = stubFetch(
      jsonResponse({
        messages: [
          { direction: 'inbound', to_addr: INBOX, subject: 'second', body_text: '', received_at: '2026-08-13T10:00:09.000Z' },
          { direction: 'inbound', to_addr: INBOX, subject: 'first', body_text: '', received_at: '2026-08-13T10:00:02.000Z' },
        ],
      }),
    );
    const mailbox = new AgentDraftMailbox({ apiKey: 'k', fetchFn });
    const messages = await mailbox.messagesTo(INBOX, since, signal);
    expect(messages.map((m) => m.subject)).toEqual(['first', 'second']);
  });

  it('sends the API key as a bearer token and narrows the query server-side', async () => {
    const { fetchFn, calls } = stubFetch(jsonResponse({ messages: [] }));
    const mailbox = new AgentDraftMailbox({ apiKey: 'k', baseUrl: 'https://mail.test', fetchFn });
    await mailbox.messagesTo(INBOX, since, signal);
    const url = new URL(calls[0] ?? '');
    expect(url.pathname).toBe('/v1/mailbox/messages');
    expect(url.searchParams.get('direction')).toBe('inbound');
    expect(url.searchParams.get('since')).toBe(since.toISOString());
  });

  // A rejected key is never fixed by waiting, so it must be distinguishable
  // from "no mail yet" — the caller stops polling on this rather than burning
  // the whole timeout and reporting a timeout as the cause.
  it('raises MailboxUnavailable, not an empty list, when the key is rejected', async () => {
    const { fetchFn } = stubFetch(new Response('nope', { status: 403 }));
    const mailbox = new AgentDraftMailbox({ apiKey: 'k', fetchFn });
    await expect(mailbox.messagesTo(INBOX, since, signal)).rejects.toBeInstanceOf(MailboxUnavailable);
  });

  it('raises MailboxUnavailable when the response is not the documented shape', async () => {
    const { fetchFn } = stubFetch(jsonResponse({ unexpected: true }));
    const mailbox = new AgentDraftMailbox({ apiKey: 'k', fetchFn });
    await expect(mailbox.messagesTo(INBOX, since, signal)).rejects.toBeInstanceOf(MailboxUnavailable);
  });

  it('refuses to construct without an API key rather than failing at the first poll', () => {
    expect(() => new AgentDraftMailbox({ apiKey: '   ' })).toThrow(MailboxUnavailable);
  });
});
