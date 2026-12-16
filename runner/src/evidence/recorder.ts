/**
 * Captured evidence — the bytes a finding points at.
 *
 * Until now `finding.evidence[].ref` was a free string the model invented
 * ("evidence/response.json"), and nothing anywhere produced, stored or served
 * that file. A report promised an artifact that did not exist.
 *
 * The distinction this module exists to preserve: an artifact is *captured*,
 * not *narrated*. The model cannot hand us a response body it retyped and have
 * it called evidence — a hash over model-authored text proves only that nobody
 * altered the text after the model wrote it, which is not the claim a report
 * makes when it shows you a response. So the runner performs the request
 * itself (see `../tools/http-capture.ts`) and records the real bytes here; the
 * model receives an id and may cite it, but never supplies the content.
 *
 * Everything stored here is redacted first. The run's injected credentials are
 * known literal strings (FR-2.1), and a target that echoes an Authorization
 * header back in an error body would otherwise put it in durable storage.
 */
import { createHash } from 'node:crypto';

/**
 * The evidence kinds something in this runner can actually produce.
 *
 * `finding.schema.json` used to name five more with no producer anywhere —
 * values a model could cite and nothing could ever resolve. That list is now
 * this list: see `../tools/cli-capture.ts` for `test_output`,
 * `../tools/doc-capture.ts` for `doc`, and #212 for why the rest left the
 * vocabulary rather than staying as promises.
 *
 * `doc` is the medium a documentation finding is about. It was added with its
 * producer, not ahead of it: without it a D4 finding could cite no evidence,
 * `finding.schema.json` requires at least one item, so every documentation
 * finding was dropped — and `scoring/weights.go` anchors a dimension with no
 * findings at 5. An absent vocabulary entry was therefore not a gap in what a
 * finding could say, it was a guaranteed perfect documentation score.
 *
 * `email` is a message the target sent to the run's own test account,
 * retrieved from the mailbox that received it (`../tools/mail-capture.ts`).
 * It is not an `api_response` wearing a different label: that kind is a call
 * this runner made to the target, while this is the target's own outbound
 * mail obtained from a third party, and a reader weighing "the product emails
 * a working login link" needs to know which of the two they are looking at.
 * It too arrived with its producer rather than ahead of it — #212 removed it
 * for having none.
 *
 * `log` was the last of them, and the only one that stayed in the citable
 * vocabulary without a producer: 13 corpus findings already cited it, so
 * removing it would have dropped them and moved the published NFR figures for
 * a reason that had nothing to do with any product being measured. It was
 * left waiting on Mode A (#199) to own a target's process — which was the
 * wrong thing to wait for. A web target driven through a real Chromium is
 * already emitting its process output into a stream this runner had a handle
 * on and never read: see `../tools/console-capture.ts`. This list and
 * `finding.schema.json`'s are now the same list.
 */
export const CAPTURED_EVIDENCE_KINDS = ['api_response', 'screenshot', 'test_output', 'doc', 'email', 'log'] as const;

/**
 * A value rather than a bare union, because `handoff.schema.json` carries the
 * same list and nothing held the two together. The Go side already learned
 * this — `TestEvidenceKindVocabularyMatchesTheSchema` exists because `doc` and
 * `email` each "had to touch two files that nothing held together" — and the
 * runner had the identical seam between this file and the schema. A kind added
 * here and not there is an artifact the hand-off refuses; added there and not
 * here, a promise with no producer, which is the whole of #212.
 */
export type CapturedEvidenceKind = (typeof CAPTURED_EVIDENCE_KINDS)[number];

/**
 * How `body` encodes the artifact's actual bytes on the wire.
 *
 * `utf8` — the body *is* the artifact, as text.
 * `base64` — the artifact is binary (a PNG), and the body is its base64
 * transport encoding. The hand-off is JSON, and a PNG is not a JSON string:
 * writing raw image bytes into one mangles them into replacement characters,
 * which would then be faithfully hashed and stored as a corrupt artifact.
 *
 * In both cases `sha256` and `size_bytes` describe the *decoded* bytes, never
 * the encoding — the digest has to be over exactly what will be served, or a
 * reader checking the artifact against the digest shown beside it would find
 * they disagree.
 */
export type BodyEncoding = 'utf8' | 'base64';

/**
 * The target interaction that produced an artifact, as structure rather than
 * prose.
 *
 * `summary` has always carried this ("GET /api/notes → 200"), but only as a
 * formatted string, which means nothing downstream can render it, group by it,
 * or check a finding against it. A finding's `reproduction_steps` is the
 * model's own account of what it did, and it is trusted for exactly the reason
 * `confidence` was trusted before ADR 0025: nothing compared the claim to the
 * record. This is the record.
 *
 * It is written by the runner at the point of the call, never by the model, so
 * a step derived from it is something the platform observed itself.
 *
 * Deliberately not enough to rebuild a `curl` line. Headers are excluded: the
 * request's own headers carry the run's session and injected credentials, and
 * `redactSecrets` cannot help here because these fields are not hashed or
 * scrubbed body text — they are structure that would be rendered verbatim.
 * `authenticated` says whether a session was attached, which is the part of
 * the header set a reader actually needs to reproduce the call, without
 * carrying the credential that did it.
 */
export interface RecordedCall {
  /**
   * Absent for a page the browser rendered rather than a call the HTTP tool
   * issued — a screenshot has a path but no method or status of its own.
   */
  readonly method?: string;
  /** Path and query on the target, as resolved — never a model-supplied string. */
  readonly path: string;
  readonly status?: number;
  /**
   * Whether the run's session travelled with the call. The difference between
   * a reproduction that works and one that 401s, and the one thing about the
   * headers worth carrying.
   */
  readonly authenticated?: boolean;
}

export interface CapturedEvidence {
  /** Stable id the model cites and the artifact is stored under — derived from the content, so identical captures collapse to one artifact. */
  readonly evidence_id: string;
  readonly kind: CapturedEvidenceKind;
  /** Hex sha256 over the artifact's decoded bytes, after redaction. What makes the stored artifact tamper-evident. */
  readonly sha256: string;
  readonly content_type: string;
  /** Size of the decoded artifact, not of `body`'s encoding. */
  readonly size_bytes: number;
  readonly captured_at: string;
  /** One line naming what was captured, for a caption when the model writes none. */
  readonly summary: string;
  /**
   * What the runner performed to obtain this artifact. Optional because a
   * hand-off recorded before this field existed has no answer, and an absent
   * call is not the same fact as a call with no method — see the renderer.
   */
  readonly call?: RecordedCall;
  /**
   * Present, and only ever `true`, when this artifact once named a call and no
   * longer does: a later capture produced byte-identical bytes from a
   * different action, so `reconcileCall` withdrew the attribution rather than
   * pick a winner.
   *
   * Without it, an absent `call` carries two facts a reader cannot separate —
   * "the runner never recorded one", which is true of a browser page and of
   * any hand-off older than the field, and "the runner recorded two and
   * refused to choose". #340 is the second read as the first: a live screenshot
   * came back with `call: null` between two siblings that kept theirs, and
   * nothing in the record said why, so the artifact looked weaker than it was
   * for a reason that was never stated.
   *
   * A list of the competing calls was the other option and is deliberately not
   * what this is. It grows with every repeat of a screen, and it hands a reader
   * back the attribution problem the withdrawal exists to remove: the first
   * entry reads as the answer.
   */
  readonly call_withdrawn?: true;
  /** The redacted artifact, encoded per `encoding`. */
  readonly body: string;
  readonly encoding: BodyEncoding;
}

/**
 * Replaces every known secret with a fixed marker. Deliberately not a
 * pattern-based scrubber: the runner knows the exact literal values it
 * injected, and matching those is exact rather than heuristic. A heuristic
 * would both miss real secrets and mangle legitimate response content, and a
 * mangled artifact is worse than no artifact — it looks like evidence.
 */
export function redactSecrets(text: string, knownSecrets: readonly string[]): string {
  let out = text;
  for (const secret of knownSecrets) {
    if (secret.length === 0) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

/** Whether two records describe the same call. All four fields, so a repeat that differed in auth mode counts as different. */
function sameCall(a: RecordedCall, b: RecordedCall): boolean {
  return a.method === b.method && a.path === b.path && a.status === b.status && a.authenticated === b.authenticated;
}

/**
 * Collects the exchanges captured during one run. Content-addressed: two
 * identical captures produce one artifact, so a model that repeats a request
 * while reproducing a defect does not multiply storage — and a finding and its
 * reproduction can cite the same id and mean the same bytes.
 */
export class EvidenceRecorder {
  private readonly items = new Map<string, CapturedEvidence>();
  private readonly knownSecrets: string[];

  constructor(
    knownSecrets: readonly string[] = [],
    private readonly now: () => Date = () => new Date(),
  ) {
    this.knownSecrets = [...knownSecrets];
  }

  /**
   * Adds a credential discovered mid-run to the redaction set.
   *
   * The injected credentials are known before the run starts, but a session
   * cookie is not: it is minted by the target in response to a login the run
   * itself performs, and it arrives in a `Set-Cookie` header on an exchange
   * this recorder is about to store. `../tools/target-session.ts` announces
   * each one here the moment it is seen, so the artifact carrying it is
   * redacted rather than written in the clear.
   *
   * This only reaches artifacts recorded *after* the call, which is exactly
   * why the announcement happens before the recording rather than after the
   * response is handled. There is no retroactive scrub: an artifact is
   * content-addressed and already cited by the time anything could rewrite it.
   */
  addSecret(value: string): void {
    if (value.length === 0 || this.knownSecrets.includes(value)) {
      return;
    }
    this.knownSecrets.push(value);
  }

  /**
   * Whether these bytes carry a credential this recorder knows about.
   *
   * The one question `recordBinary` cannot answer for itself. Redaction there
   * is a literal string replacement and binary bytes have no safe substring to
   * replace — the doc on that method explains why running the scrubber over a
   * compressed stream either does nothing or corrupts the artifact while
   * appearing to have worked. Screenshots escape the problem because the DOM
   * is masked before the pixels exist; an HTTP response body has no such
   * earlier point.
   *
   * So the caller is given a check rather than a scrubber, and the only honest
   * response to `true` is to not store the body at all and say so. A secret is
   * matched as raw bytes (`latin1` maps one byte to one code unit, so the scan
   * is exact and never re-encodes), which is how an ASCII token would actually
   * appear if a target embedded one in a binary payload.
   */
  carriesKnownSecret(bytes: Buffer): boolean {
    if (this.knownSecrets.length === 0) {
      return false;
    }
    const scanned = bytes.toString('latin1');
    return this.knownSecrets.some((secret) => secret.length > 0 && scanned.includes(secret));
  }

  /**
   * Records one exchange and returns its id. `body` is redacted before it is
   * hashed or stored, so the id identifies the artifact as it will actually be
   * served — an id computed over unredacted bytes would not match its own
   * content.
   */
  record(input: {
    kind: CapturedEvidenceKind;
    contentType: string;
    summary: string;
    body: string;
    call?: RecordedCall;
  }): CapturedEvidence {
    const body = redactSecrets(input.body, this.knownSecrets);
    return this.store({
      kind: input.kind,
      contentType: input.contentType,
      summary: input.summary,
      bytes: Buffer.from(body, 'utf8'),
      body,
      encoding: 'utf8',
      call: input.call,
    });
  }

  /**
   * Records a binary artifact — today, a PNG from `../tools/browser.ts`.
   *
   * Deliberately a separate method rather than an overload of `record`,
   * because the one thing that differs is the thing that must not be blurred:
   * **these bytes are not redacted here, and cannot be.** `redactSecrets` is a
   * literal string replacement, and a credential rendered into an image is
   * pixels — there is no substring in a PNG to replace, and running the
   * scrubber over the compressed stream would either do nothing or corrupt the
   * image while appearing to have worked.
   *
   * Redaction for this kind therefore happens *before* capture, at the only
   * point where a secret is still addressable: the DOM. The browser tool masks
   * every element whose text or value contains a known secret, and Playwright
   * paints over them before encoding the image — see `../tools/browser.ts` for
   * what that does and does not cover.
   *
   * The summary is still scrubbed here: it is text the caller composed, and it
   * can quote a URL carrying a token.
   */
  recordBinary(input: {
    kind: CapturedEvidenceKind;
    contentType: string;
    summary: string;
    bytes: Buffer;
    call?: RecordedCall;
  }): CapturedEvidence {
    return this.store({
      kind: input.kind,
      contentType: input.contentType,
      summary: input.summary,
      bytes: input.bytes,
      body: input.bytes.toString('base64'),
      encoding: 'base64',
      call: input.call,
    });
  }

  /**
   * The shared tail of both record paths. `bytes` is the artifact as it will
   * be served and is what the digest is taken over; `body` is merely how it
   * travels. Content-addressing on the decoded bytes means an identical
   * capture collapses to one artifact regardless of how it was encoded.
   */
  private store(input: {
    kind: CapturedEvidenceKind;
    contentType: string;
    summary: string;
    bytes: Buffer;
    body: string;
    encoding: BodyEncoding;
    call?: RecordedCall;
  }): CapturedEvidence {
    const sha256 = createHash('sha256').update(input.bytes).digest('hex');
    const existing = this.items.get(sha256);
    if (existing) {
      // Collapsing is right for the bytes and wrong for the call. An
      // api_response cannot reach here from two different calls — the stored
      // exchange begins with its own request line, so differing calls produce
      // differing bytes — but a screenshot can: two pages that render the same
      // pixels hash the same. Keeping the first call would attribute this
      // artifact to a page that may not have produced it.
      //
      // So a disagreement withdraws the claim rather than picking a winner.
      // Absent means "this artifact cannot name one call", which is true, and
      // is a different fact from a call that named no method.
      return this.reconcileCall(sha256, existing, input.call);
    }

    const captured: CapturedEvidence = {
      evidence_id: sha256.slice(0, 32),
      kind: input.kind,
      sha256,
      content_type: input.contentType,
      size_bytes: input.bytes.byteLength,
      captured_at: this.now().toISOString(),
      summary: redactSecrets(input.summary, this.knownSecrets),
      body: input.body,
      encoding: input.encoding,
      ...(input.call === undefined ? {} : { call: input.call }),
    };
    this.items.set(sha256, captured);
    return captured;
  }

  /**
   * Resolves what an already-stored artifact should say about the call that
   * produced it, now that a second capture has produced the same bytes.
   * Identical calls keep the record; anything else drops it.
   */
  private reconcileCall(
    sha256: string,
    existing: CapturedEvidence,
    incoming: RecordedCall | undefined,
  ): CapturedEvidence {
    if (existing.call === undefined) {
      return existing;
    }
    if (incoming !== undefined && sameCall(existing.call, incoming)) {
      return existing;
    }
    // Rebuilt field by field rather than spread-minus-`call`, so the key is
    // genuinely absent rather than present-and-undefined. Every other field is
    // required, so a field added to CapturedEvidence later fails to compile
    // here instead of being silently dropped on a withdrawal.
    const withoutCall: CapturedEvidence = {
      evidence_id: existing.evidence_id,
      kind: existing.kind,
      sha256: existing.sha256,
      content_type: existing.content_type,
      size_bytes: existing.size_bytes,
      captured_at: existing.captured_at,
      summary: existing.summary,
      // The withdrawal is recorded in the same statement that performs it, so
      // there is no path that drops a call without saying so.
      call_withdrawn: true,
      body: existing.body,
      encoding: existing.encoding,
    };
    this.items.set(sha256, withoutCall);
    return withoutCall;
  }

  /**
   * Re-seeds this recorder with artifacts captured by an *earlier* run —
   * today, the ones `record` persisted beside a fixture's message stream.
   *
   * Replay does not execute tools. It re-yields a recorded stream, so the
   * `http_request` and browser calls that produced a run's artifacts never
   * happen again and the recorder a replayed run builds for itself is
   * necessarily empty. Every finding in every replayed hand-off therefore
   * reconciled to `captured: false` — not because the live run captured
   * nothing, but because nothing carried what it captured across the
   * recording boundary. The whole capture -> persist -> serve path had no
   * coverage from any fixture as a result.
   *
   * These bytes are inserted verbatim: they were redacted at capture time,
   * and the id is the digest of exactly what is here. Re-running the scrubber
   * over them would change the bytes without changing the id — producing an
   * artifact that does not hash to its own name, which the control plane
   * refuses on ingest and rightly so.
   *
   * An item whose id disagrees with its own content is dropped rather than
   * seeded, for the same reason: a recorder that hands out unresolvable ids
   * is worse than one that admits it has nothing.
   */
  hydrate(items: readonly CapturedEvidence[]): { readonly seeded: number; readonly rejected: number } {
    let seeded = 0;
    let rejected = 0;
    for (const item of items) {
      const bytes = item.encoding === 'base64' ? Buffer.from(item.body, 'base64') : Buffer.from(item.body, 'utf8');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (sha256 !== item.sha256 || item.evidence_id !== sha256.slice(0, 32)) {
        rejected += 1;
        continue;
      }
      if (!this.items.has(sha256)) {
        this.items.set(sha256, item);
        seeded += 1;
      }
    }
    return { seeded, rejected };
  }

  /** Every artifact captured, in capture order. */
  all(): CapturedEvidence[] {
    return [...this.items.values()];
  }

  /** Whether `evidenceId` names something actually captured — the check that keeps a model-invented ref out of a finding. */
  has(evidenceId: string): boolean {
    return this.all().some((item) => item.evidence_id === evidenceId);
  }
}
