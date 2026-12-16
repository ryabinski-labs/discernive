/**
 * `await_email` — the producer that lets a run read the mail its target sent
 * it, and the one that makes `email` a real evidence kind again.
 *
 * # Why the testing phase needs its own mailbox
 *
 * `env/mode-b.ts` already completes a magic-link login at provisioning time,
 * so a passwordless product's *other* capabilities are reachable. What it does
 * not do is let the testing phase exercise the login itself. A capability like
 * `web:auth:verify-magic-link` describes the emailed-link flow as the thing
 * under test, and a model with a browser and an HTTP client can perform every
 * step of it except the one in the middle: it can ask the product to send a
 * link and it can exchange a token for a session, but it cannot read the mail
 * that carries the token. Across production runs that gap reported itself
 * honestly and uselessly — the capability came back `blocked` with "cannot
 * read magic link from email without inbox API access", which is the runner
 * describing its own missing tool as a property of the product.
 *
 * Provisioning's mailbox and this one are the same `MailboxReader`; what
 * differs is who drives it. There the runner performs a fixed flow it wrote;
 * here the model performs the product's flow and asks for the mail when the
 * product should have sent some.
 *
 * # Why `email` evidence came back
 *
 * `models.EvidenceKind` states the rule: a kind exists if and only if
 * something in the runner can emit it. `email` was removed in #212 for
 * failing exactly that test. It is restored here with its producer attached,
 * on the same terms `doc` was added under — and it is not a relabelling of
 * `api_response`, because the provenance genuinely differs. An
 * `api_response` artifact is a call this runner made to the target; this is a
 * message the target sent to a third party, retrieved from that third party.
 * A reader deciding whether to believe "the product emails a working login
 * link" needs to know which of those they are looking at.
 *
 * # The token is a credential and is treated as one
 *
 * The whole payload of this tool is a live single-use credential, which makes
 * it the one capture where the model must be handed something the artifact
 * must not keep. Both halves are handled explicitly:
 *
 *   - Before the message is recorded, any token parsed out of it is announced
 *     to the recorder (`EvidenceRecorder.addSecret`), so the stored artifact
 *     is redacted rather than retroactively unfixable — the same ordering
 *     `tools/http-capture.ts` uses for a `Set-Cookie` on the response that
 *     established the session. The shape-pattern layer already catches the
 *     default `?token=` spelling; announcing the literal value is what covers
 *     a product whose parameter is named something else.
 *   - The login URL is returned to the model in the clear, once, on its own
 *     line. It has to be: a tool that redacted the link would have retrieved
 *     the mail and withheld the only part of it that completes the flow. The
 *     body preview beside it is the redacted text, so the token appears in the
 *     transcript exactly where it is needed and nowhere else.
 *
 * # Which mail in a shared inbox is this run's
 *
 * The mailbox belongs to the tenant, not to the project: one AgentDraft agent
 * routes one address, tagged variants are discarded, and so every product this
 * platform assesses delivers its login mail to the same inbox. Two runs of one
 * tenant that overlap in time are therefore reading the same stream, and
 * `since` cannot separate them — it is per-attempt, not per-target.
 *
 * `attributeMessage` separates them by the only thing the message itself
 * discloses: the host of the link it carries. A message whose login links all
 * point somewhere else is skipped, never captured and never shown. That is the
 * guard `acquireMagicLinkSession` has had since run a3e579df sent Nightlamp's
 * live sign-in token to offermettle.com; this tool went without it, so the
 * same mail that the provisioning path refuses to redeem could still be
 * written into a project's evidence bundle and handed to a model whose tool
 * description tells it to follow the link in a browser.
 */
import type { AgentTool, ToolContext } from '../sdk/agent-tool.js';
import type { EvidenceRecorder } from '../evidence/recorder.js';
import type { MailboxMessage, MailboxReader } from '../env/mailbox.js';
import { MailboxUnavailable, normalizeAddress } from '../env/mailbox.js';
import { DEFAULT_TOKEN_PARAM, extractTokenLinks, hostIsRelated } from '../env/magic-link.js';

/** Ceiling on the stored message body. A newsletter is not evidence for a login, and the hand-off is JSON. */
export const MAIL_CAPTURE_LIMIT = 20_000;
/** How much of the redacted body is echoed back to the model. */
const PREVIEW_LIMIT = 2_000;

/** Default wait before reporting that nothing arrived. Real delivery is seconds; this is generous. */
export const DEFAULT_AWAIT_TIMEOUT_MS = 120_000;
/**
 * Ceiling on the wait the model may ask for.
 *
 * A phase has a wall-clock timeout and a turn budget shared across every
 * capability in its batch. Left uncapped, one model that decided to wait a
 * quarter of an hour for mail that was never sent would spend the batch's
 * remaining time on a single capability and block the rest.
 */
export const MAX_AWAIT_TIMEOUT_MS = 300_000;
/** Gap between mailbox polls. */
export const DEFAULT_AWAIT_POLL_INTERVAL_MS = 3_000;

export interface MailCaptureConfig {
  readonly mailbox: MailboxReader;
  /**
   * The single address this run controls.
   *
   * Bound at construction and deliberately not a tool parameter. The mailbox
   * credential is the platform's, not the target's, and a model that could
   * name any recipient could read mail addressed to someone who is not part of
   * this run. Every flow this tool exists for is addressed to the run's own
   * account, so the restriction costs nothing a real test needed.
   */
  readonly address: string;
  /**
   * The hosts whose login links belong to the product under test — its web
   * origin, its API origin when they differ, and every other origin the
   * operator attested for the project.
   *
   * Required rather than optional because it is the only thing separating one
   * run's mail from another's. The mailbox is the tenant's, not the project's:
   * AgentDraft routes one address per agent and discards tagged variants (see
   * `env/mailbox.ts`), so every product this platform tests delivers its login
   * mail to the same inbox, and they all spell the link the same way. An empty
   * list is honest — it says nothing can be attributed — and makes every
   * message carrying a login link ineligible rather than guessing.
   */
  readonly targetHosts: readonly string[];
  readonly recorder: EvidenceRecorder;
  /** The query parameter the product's login link carries its token in. Defaults to `token`. */
  readonly tokenParam?: string;
  readonly now?: () => Date;
  /** Injected so no test waits real seconds between polls. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Renders a retrieved message into the text the artifact stores. */
export function renderMessage(message: MailboxMessage): string {
  return [
    `To: ${message.to}`,
    `Subject: ${message.subject}`,
    `Received: ${message.receivedAt.toISOString()}`,
    '',
    message.bodyText,
  ].join('\n');
}

/**
 * The first URL in `body` carrying `tokenParam`, as a whole URL rather than
 * just the token.
 *
 * `extractTokenFromBody` answers what the token is, which is what the
 * provisioning flow needs because it posts the token to a verify endpoint
 * itself. A model testing the product's own flow needs the link, because what
 * a user does with that mail is follow it — and whether following it works is
 * the capability under test.
 */
export function extractLoginUrl(
  body: string,
  tokenParam: string = DEFAULT_TOKEN_PARAM,
  hosts?: readonly string[],
): string | undefined {
  const urlPattern = /https?:\/\/[^\s<>"')\]]+/g;
  for (const raw of body.match(urlPattern) ?? []) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    const token = url.searchParams.get(tokenParam);
    if (token === null || token.length === 0) {
      continue;
    }
    // A message that reached this point is attributable to the target, but it
    // may still carry more than one link — a shared inbox can put two
    // products' mail in one thread. Returning the first token link regardless
    // of host is how the provisioning path once sent Nightlamp's live sign-in
    // token to offermettle.com (see `extractTokenLinks`); the link handed to a
    // model that is told to follow it in a browser deserves the same check.
    if (hosts !== undefined && !hosts.some((host) => hostIsRelated(url.hostname.toLowerCase(), host))) {
      continue;
    }
    return url.toString();
  }
  return undefined;
}

/** Whether a retrieved message can be attributed to the product under test. */
export interface MailAttribution {
  readonly attributable: boolean;
  /** Hosts that sent a login link in this message but are not the target's, deduplicated and sorted. */
  readonly rejectedHosts: readonly string[];
}

/**
 * Decides whether a message in a shared inbox belongs to this run.
 *
 * The rule is deliberately narrow: a message is ineligible only when it
 * carries login links and *none* of them are the target's. Mail with no link
 * at all stays eligible, because the provider gives us no sender to attribute
 * it by and refusing it would break the ordinary captures this tool exists for
 * — a verification code, a receipt, a "your account is ready" notice.
 *
 * What it does close is the case that costs something. A magic-link mail from
 * another product carries a live, single-use credential issued to a different
 * origin. Handing it to this run would write that credential into this
 * project's evidence bundle and put its URL in front of a model whose tool
 * description tells it to follow the link in a browser.
 * `acquireMagicLinkSession` has refused to redeem a foreign token since run
 * a3e579df; this is the same refusal for the testing phase, which never got it.
 */
export function attributeMessage(
  body: string,
  tokenParam: string,
  targetHosts: readonly string[],
): MailAttribution {
  const links = extractTokenLinks(body, tokenParam);
  if (links.length === 0) {
    return { attributable: true, rejectedHosts: [] };
  }
  const rejected = new Set<string>();
  let attributable = false;
  for (const link of links) {
    if (targetHosts.some((host) => hostIsRelated(link.host, host))) {
      attributable = true;
    } else {
      rejected.add(link.host);
    }
  }
  return { attributable, rejectedHosts: attributable ? [] : [...rejected].sort() };
}

/** Builds the `await_email` tool bound to one run's mailbox, address and recorder. */
export function createAwaitEmailTool(config: MailCaptureConfig): AgentTool {
  const now = config.now ?? ((): Date => new Date());
  const sleep = config.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));
  const tokenParam = config.tokenParam ?? DEFAULT_TOKEN_PARAM;
  const address = normalizeAddress(config.address);

  /**
   * Messages received at or before this are never returned again.
   *
   * Initialized to when the batch built its tools, so mail from an earlier
   * batch or an earlier run sitting in the same inbox cannot satisfy a call
   * here — the same guard `acquireMagicLinkSession` gets from its per-attempt
   * `since`. It advances past every message this tool hands out, so a model
   * that requests two links in one batch gets the second one on the second
   * call rather than the first one twice.
   *
   * It is not by itself isolation between concurrent runs sharing one address
   * — see `env/mailbox.ts`'s `normalizeAddress` for why tagging the address
   * does not buy that either. `attributeMessage` is what keeps another
   * product's login mail out of this run; the watermark only keeps this run
   * from reading its own mail twice.
   */
  let watermark = now();

  return {
    name: 'await_email',
    description:
      `Waits for the next email the product under test sends to the test account (${address}) and returns it, with an evidence_id. ` +
      'Use this after triggering any flow that sends mail — a magic-link or passwordless login, a password reset, a verification or invitation. ' +
      'If the message contains a login link, the link is returned in full so you can follow it in the browser. ' +
      'Only mail that arrives after this tool was last used is returned, so trigger the flow first and then call this. ' +
      'The test account is shared with the other products this platform assesses, so mail whose login link points somewhere other than this target is not returned — an absence here is about this product. ' +
      'Cite the evidence_id in any finding about what the product did or did not send.',
    parameters: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description: 'What you expect this message to be, in one line — it is the caption a reader sees beside the artifact.',
        },
        subject_contains: {
          type: 'string',
          description: 'Optional case-insensitive filter, when the account may receive more than one message. Omit to take the next message of any kind.',
        },
        timeout_seconds: {
          type: 'integer',
          description: `How long to wait before reporting that nothing arrived. Defaults to ${String(DEFAULT_AWAIT_TIMEOUT_MS / 1000)}, capped at ${String(MAX_AWAIT_TIMEOUT_MS / 1000)}.`,
        },
      },
      required: ['summary'],
    },

    async run(input: Record<string, unknown>, _context: ToolContext): Promise<string> {
      const summary = input.summary;
      if (typeof summary !== 'string' || summary.trim() === '') {
        return 'await_email: a non-empty "summary" is required. Nothing was captured.';
      }
      const subjectFilter = typeof input.subject_contains === 'string' ? input.subject_contains.trim().toLowerCase() : '';
      const requested = typeof input.timeout_seconds === 'number' && Number.isFinite(input.timeout_seconds) ? input.timeout_seconds * 1000 : DEFAULT_AWAIT_TIMEOUT_MS;
      const timeoutMs = Math.max(DEFAULT_AWAIT_POLL_INTERVAL_MS, Math.min(requested, MAX_AWAIT_TIMEOUT_MS));

      const controller = new AbortController();
      const deadline = now().getTime() + timeoutMs;
      const since = watermark;

      let match: MailboxMessage | undefined;
      // Hosts that delivered a login link to this inbox during the wait but
      // are not this target's. Kept so a timeout can say "another product's
      // mail arrived and was left alone" instead of "nothing arrived", which
      // would send the model looking for a bug in a send that worked.
      const foreignHosts = new Set<string>();
      for (;;) {
        let messages: readonly MailboxMessage[];
        try {
          messages = await config.mailbox.messagesTo(address, since, controller.signal);
        } catch (error) {
          if (error instanceof MailboxUnavailable) {
            // Named apart from "nothing arrived" because the operator action
            // differs and the model's next move differs with it: no amount of
            // waiting or re-triggering fixes a mailbox that is refusing the
            // request, and a capability blocked on this is blocked on the
            // platform rather than on the product.
            return `await_email: the mailbox is unavailable (${error.message}). This is a runner configuration problem, not a defect in the product under test — do not file a finding about the product for it. Nothing was captured.`;
          }
          return `await_email: reading the mailbox failed (${error instanceof Error ? error.message : String(error)}). Nothing was captured.`;
        }

        match = undefined;
        for (const candidate of messages) {
          if (subjectFilter !== '' && !candidate.subject.toLowerCase().includes(subjectFilter)) {
            continue;
          }
          const attribution = attributeMessage(candidate.bodyText, tokenParam, config.targetHosts);
          if (!attribution.attributable) {
            for (const host of attribution.rejectedHosts) {
              foreignHosts.add(host);
            }
            // Skipped without advancing the watermark, so this run's own mail
            // arriving a moment later is still inside the window.
            continue;
          }
          match = candidate;
          break;
        }
        if (match !== undefined) {
          break;
        }
        const remaining = deadline - now().getTime();
        if (remaining <= 0) {
          break;
        }
        await sleep(Math.min(DEFAULT_AWAIT_POLL_INTERVAL_MS, remaining));
      }

      if (match === undefined) {
        // Not captured. No message means no bytes, and storing the runner's
        // own timeout under `email` would put a non-event in front of a reader
        // as if the product had sent it. It is still a usable answer: "the
        // product never sent the link" is frequently the finding, and this is
        // how the model learns that rather than assuming it.
        const nothingArrived = `await_email: no ${subjectFilter === '' ? 'mail' : `mail whose subject contains "${subjectFilter}"`} arrived at ${address} within ${String(Math.round(timeoutMs / 1000))}s of ${since.toISOString()}.`;
        if (foreignHosts.size > 0) {
          return [
            `${nothingArrived} Mail carrying a login link did arrive, but it came from ${[...foreignHosts].sort().join(', ')} rather than ${config.targetHosts.length === 0 ? 'this target' : config.targetHosts.join(', ')}.`,
            'This test account\'s inbox is shared by every product this platform assesses, so that message belongs to another one and was left alone — its link is a live single-use credential issued to a different origin.',
            'Nothing was captured. The product under test most likely never sent its own mail; that absence is worth reporting, cited against the request you made rather than against this message.',
          ].join('\n');
        }
        return [
          nothingArrived,
          'Nothing was captured. If you triggered a send that should have produced this message, that absence is itself worth reporting — but cite evidence of the request you made, not this message.',
        ].join('\n');
      }

      // Before the recorder sees the body. The link is about to be written
      // into a stored artifact, and its token is a live credential; announcing
      // it here is what makes the stored copy redacted rather than something
      // no later step can fix.
      // Every token in the body, not just the first: a shared mailbox can put
      // two products' links in one retrieved message, and a token left
      // unannounced is a live credential written unredacted into the artifact.
      for (const link of extractTokenLinks(match.bodyText, tokenParam)) {
        config.recorder.addSecret(link.token);
      }
      const loginUrl = extractLoginUrl(match.bodyText, tokenParam, config.targetHosts);

      // Advanced only once a message is actually handed out, so a call that
      // timed out leaves the window open for the next one rather than
      // silently skipping past mail that was still in flight.
      watermark = match.receivedAt;

      const rendered = renderMessage(match);
      const truncated = rendered.length > MAIL_CAPTURE_LIMIT;
      const stored = truncated ? `${rendered.slice(0, MAIL_CAPTURE_LIMIT)}\n\n[truncated at ${String(MAIL_CAPTURE_LIMIT)} bytes]` : rendered;

      const captured = config.recorder.record({
        kind: 'email',
        contentType: 'text/plain',
        summary,
        body: stored,
        // The same question the other producers answer with a URL, an argv or
        // a repo path: what did the runner do to obtain this. The recipient
        // and the receipt time are that, and neither is a secret.
        call: { path: `${address} @ ${match.receivedAt.toISOString()}` },
      });

      // Built from the *stored* body, not from what was retrieved. `record`
      // redacts before it hashes, so `captured.body` is the redacted text —
      // previewing the raw message would put the token in the transcript a
      // second time, beside the one place it is genuinely needed.
      const redacted = captured.body;
      const preview = redacted.length > PREVIEW_LIMIT ? `${redacted.slice(0, PREVIEW_LIMIT)}\n[preview truncated]` : redacted;
      return [
        `received "${match.subject}" at ${match.receivedAt.toISOString()}`,
        `evidence_id: ${captured.evidence_id}`,
        ...(loginUrl === undefined
          ? ['No link carrying a "' + tokenParam + '" parameter was found in this message.']
          : [`login_url: ${loginUrl}`, 'Follow that URL to complete the flow. It is single-use and short-lived: if it fails, request a new one rather than reusing this.']),
        'Cite this exact evidence_id in any finding this message supports.',
        '',
        preview,
      ].join('\n');
    },
  };
}
