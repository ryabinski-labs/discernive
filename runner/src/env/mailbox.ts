/**
 * Reading a target's outbound mail, so a passwordless login can be completed
 * by the runner rather than by a human.
 *
 * Products increasingly have no password to send. A magic-link product's whole
 * auth contract is "we email you a token" — there is no endpoint that accepts
 * a secret the platform could store and replay. Without somewhere to receive
 * that mail, every capability behind such a product's login is permanently
 * unreachable, and the run can only report it as blocked.
 *
 * The reader is an interface rather than a concrete client because the mailbox
 * is a property of the *run*, not of the platform: a team testing their own
 * product should be able to point this at whatever inbox their test account
 * already uses. `AgentDraftMailbox` is the first implementation, not the
 * contract.
 */
import type { FetchFn } from './readiness.js';

/** One received message, normalized away from any provider's wire shape. */
export interface MailboxMessage {
  readonly receivedAt: Date;
  /** The envelope recipient, lowercased — the address the message was delivered to. */
  readonly to: string;
  readonly subject: string;
  /** The plain-text body. Providers that only carry HTML should render it down to text. */
  readonly bodyText: string;
}

export interface MailboxReader {
  /**
   * Inbound messages delivered to `to` strictly after `since`.
   *
   * `since` is exclusive and compared against the provider's own receipt
   * timestamp, which is what makes a login flow safe to retry: a token from a
   * previous attempt sitting in the same inbox is older than the current
   * attempt's start and so can never be mistaken for this attempt's.
   */
  messagesTo(to: string, since: Date, signal: AbortSignal): Promise<readonly MailboxMessage[]>;
}

/** Raised when the mailbox itself is misconfigured or refuses the request — distinct from "no mail yet". */
export class MailboxUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailboxUnavailable';
  }
}

interface AgentDraftMessage {
  readonly to_addr?: unknown;
  readonly subject?: unknown;
  readonly body_text?: unknown;
  readonly received_at?: unknown;
  readonly direction?: unknown;
}

/**
 * Normalizes an address for comparison: lowercased and trimmed, with any
 * angle-bracket display form (`Name <a@b>`) reduced to the address.
 *
 * Sub-addressing (`user+tag@host`) is preserved rather than stripped, because
 * this compares an envelope recipient against the address the run was told to
 * use: folding a tag away would match mail the run was not addressed.
 *
 * It does *not* buy per-run isolation, and an earlier version of this comment
 * claimed it did. Whether a tag is deliverable is the provider's decision, not
 * ours. AgentDraft — the only implementation today — routes exactly one address
 * per agent and silently discards tagged variants: `POST /v1/mailbox/send` to
 * `local+tag@host` answers 200 with a message_id and the message never arrives.
 * So a run that tags its own address does not get an inbox of its own; it gets
 * a filter that matches nothing, and waits out its mail timeout.
 *
 * Two concurrent runs sharing one inbox therefore *can* see each other's login
 * mail. What separates their attempts is `since` (see `messagesTo`), which is
 * per-attempt and provider-independent. `since` cannot disambiguate two
 * attempts that overlap in time against the same address — for that, give each
 * run a mailbox the provider actually routes separately.
 */
export function normalizeAddress(raw: string): string {
  const trimmed = raw.trim();
  const angled = /<([^>]+)>/.exec(trimmed);
  return (angled?.[1] ?? trimmed).trim().toLowerCase();
}

export interface AgentDraftMailboxConfig {
  readonly apiKey: string;
  /** Defaults to the public API. Overridable so tests never leave the process. */
  readonly baseUrl?: string;
  readonly fetchFn?: FetchFn;
}

const DEFAULT_AGENTDRAFT_BASE_URL = 'https://api.agentdraft.io';

/**
 * `MailboxReader` over the AgentDraft v1 mailbox API.
 *
 * The API's `since` filter is passed through as a server-side narrowing, but
 * the receipt time is re-checked locally against every returned message. The
 * two are not redundant: `since` is an optimization the provider is free to
 * interpret loosely (inclusive vs exclusive, clock skew, second-granularity
 * truncation), while the local check is what actually enforces "belongs to
 * this login attempt". Trusting the server's filter alone would let a stale
 * token from a previous attempt satisfy the current one.
 */
export class AgentDraftMailbox implements MailboxReader {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchFn;

  constructor(config: AgentDraftMailboxConfig) {
    if (config.apiKey.trim().length === 0) {
      throw new MailboxUnavailable('AgentDraft mailbox requires an API key; none was supplied.');
    }
    this.apiKey = config.apiKey.trim();
    this.baseUrl = (config.baseUrl ?? DEFAULT_AGENTDRAFT_BASE_URL).replace(/\/+$/, '');
    this.fetchFn = config.fetchFn ?? fetch;
  }

  async messagesTo(to: string, since: Date, signal: AbortSignal): Promise<readonly MailboxMessage[]> {
    const wanted = normalizeAddress(to);
    const url = new URL(`${this.baseUrl}/v1/mailbox/messages`);
    url.searchParams.set('direction', 'inbound');
    url.searchParams.set('limit', '25');
    url.searchParams.set('since', since.toISOString());

    const response = await this.fetchFn(url.toString(), {
      signal,
      headers: { authorization: `Bearer ${this.apiKey}`, accept: 'application/json' },
    });
    if (response.status === 401 || response.status === 403) {
      // Named apart from a transport failure because the operator action is
      // different: this one is never fixed by waiting or retrying.
      throw new MailboxUnavailable(
        `AgentDraft mailbox rejected the API key (HTTP ${String(response.status)}). The key must be valid and carry the mailbox:read scope.`,
      );
    }
    if (!response.ok) {
      throw new MailboxUnavailable(`AgentDraft mailbox returned HTTP ${String(response.status)}.`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new MailboxUnavailable('AgentDraft mailbox returned a body that is not JSON.');
    }
    const messages = (payload as { messages?: unknown } | null)?.messages;
    if (!Array.isArray(messages)) {
      throw new MailboxUnavailable('AgentDraft mailbox response did not contain a "messages" array.');
    }

    const out: MailboxMessage[] = [];
    for (const entry of messages as readonly AgentDraftMessage[]) {
      if (entry.direction !== undefined && entry.direction !== 'inbound') {
        continue;
      }
      const toAddr = typeof entry.to_addr === 'string' ? normalizeAddress(entry.to_addr) : '';
      if (toAddr !== wanted) {
        continue;
      }
      const receivedAtRaw = typeof entry.received_at === 'string' ? entry.received_at : '';
      const receivedAt = new Date(receivedAtRaw);
      if (Number.isNaN(receivedAt.getTime()) || receivedAt.getTime() <= since.getTime()) {
        continue;
      }
      out.push({
        receivedAt,
        to: toAddr,
        subject: typeof entry.subject === 'string' ? entry.subject : '',
        bodyText: typeof entry.body_text === 'string' ? entry.body_text : '',
      });
    }
    // Oldest first, so a caller taking the first match gets the earliest
    // message that satisfies the attempt rather than an arbitrary one.
    return out.sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
  }
}
