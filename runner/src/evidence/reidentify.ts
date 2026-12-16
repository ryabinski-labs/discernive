/**
 * Re-derives evidence identities after the hand-off payload's final redaction
 * pass, and rewrites the citations that pointed at the old ids.
 *
 * ## Why this exists
 *
 * An artifact's `evidence_id` is the first 32 hex chars of the sha256 over its
 * bytes, computed by the recorder at capture time. `run-command.ts` then posts
 * `mustRedactBeforeWrite(payload, knownSecrets)` — a fail-closed gate over the
 * *whole* payload (ADR 0003), including each artifact's already-redacted
 * `body`. That gate's shape layer is not the recorder's literal-known-secrets
 * pass: `key_value_secret` matches any `"token": "..."`, `key=`, `secret:` —
 * which is ordinary content in an API response the runner captured. Every body
 * it touches stops hashing to its own name, and `persistEvidence` refuses it,
 * correctly, as content that does not match its digest.
 *
 * Measured on production run `29803e2d` (2026-08-24): 71 of 92 captured
 * artifacts refused, so a run that had genuinely captured its evidence
 * reported almost none of it. Run `c91603a4` lost 79 of 92 the same way.
 *
 * ## What this does about it
 *
 * The bytes that will be *served* are the redacted ones, so the digest shown
 * beside an artifact — and the name it is stored under — should be the digest
 * of those bytes. Recomputing here makes the id describe what a reader can
 * actually download, which is the property the digest exists to provide; it
 * does not weaken the gate, which still runs over everything, unchanged.
 *
 * Deliberately *not* done instead:
 *
 *   - Exempting `body` from the payload gate. That removes defence in depth
 *     from the one field carrying raw target output, against ADR 0003.
 *   - Dropping mismatched artifacts, which is what `record/fixture.ts` does
 *     for a *fixture* — correct there, because a fixture is committed to git
 *     and one lost exhibit is cheaper than a rewritten one. Here it is most of
 *     the run's evidence.
 */
import { createHash } from 'node:crypto';

import type { CapturedEvidence } from './recorder.js';

/** One artifact's identity as recomputed over its post-redaction bytes. */
interface Reidentified {
  readonly item: CapturedEvidence;
  /** The id this artifact arrived under, when re-derivation moved it. */
  readonly previousId?: string;
}

/**
 * What `reidentifyEvidence` did, for the caller to log and put on the run.
 * `changed` is the number of artifacts whose bytes the redaction pass altered
 * — every one of which would otherwise have been refused by the control plane.
 */
export interface ReidentifyTally {
  readonly total: number;
  readonly changed: number;
  /** Artifacts that collapsed onto another artifact's id once redacted. */
  readonly merged: number;
}

/** The subset of the hand-off this operates on, so tests need not build a whole payload. */
interface Citable {
  readonly evidence: readonly { readonly ref: string }[];
}

/**
 * Recomputes `sha256`, `evidence_id` and `size_bytes` from each artifact's
 * current `body`, and returns the id remapping needed to keep citations
 * pointing at their artifact.
 *
 * A `base64` body is re-encoded from its decoded bytes rather than passed
 * through. Node's decoder is lenient and skips characters outside the
 * alphabet, so a redaction marker spliced into base64 text decodes here but is
 * rejected outright by Go's `base64.StdEncoding.DecodeString`, which is
 * strict — the artifact would be dropped one step earlier, for a different
 * stated reason, and the digest would never be consulted. Canonicalising means
 * the bytes we hash are exactly the bytes the control plane will decode.
 */
export function reidentifyEvidence(evidence: readonly CapturedEvidence[]): {
  readonly evidence: readonly CapturedEvidence[];
  readonly remap: ReadonlyMap<string, string>;
  readonly tally: ReidentifyTally;
} {
  const remap = new Map<string, string>();
  const byId = new Map<string, CapturedEvidence>();
  let changed = 0;
  let merged = 0;

  for (const item of evidence) {
    const { item: rederived, previousId } = rederive(item);
    if (previousId !== undefined) {
      changed += 1;
      remap.set(previousId, rederived.evidence_id);
    }
    // Two artifacts can redact to identical bytes — a pair of responses
    // differing only in the secret that is now a marker. They are then the
    // same artifact by definition, since the id *is* the content. Keep the
    // first and point the other's citations at it, rather than storing the
    // same bytes twice under one name and letting the control plane's
    // last-write-wins decide which caption survives.
    const existing = byId.get(rederived.evidence_id);
    if (existing !== undefined) {
      merged += 1;
      continue;
    }
    byId.set(rederived.evidence_id, rederived);
  }

  return { evidence: [...byId.values()], remap, tally: { total: evidence.length, changed, merged } };
}

function rederive(item: CapturedEvidence): Reidentified {
  const encoding = item.encoding === 'base64' ? 'base64' : 'utf8';
  const bytes = Buffer.from(item.body, encoding);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const evidenceId = sha256.slice(0, 32);
  const body = encoding === 'base64' ? bytes.toString('base64') : item.body;

  if (sha256 === item.sha256 && evidenceId === item.evidence_id && body === item.body) {
    return { item };
  }
  return {
    item: { ...item, sha256, evidence_id: evidenceId, size_bytes: bytes.length, body },
    previousId: item.evidence_id,
  };
}

/**
 * Rewrites every `evidence[].ref` naming a remapped id. A ref that names
 * nothing in `remap` is left exactly as it was — including a ref that names no
 * artifact at all, which reconciliation has already marked `captured: false`
 * and which this must not quietly repair.
 */
export function remapCitations<T extends Citable>(items: readonly T[], remap: ReadonlyMap<string, string>): T[] {
  if (remap.size === 0) return [...items];
  return items.map((item) => ({
    ...item,
    evidence: item.evidence.map((cited) => {
      const moved = remap.get(cited.ref);
      return moved === undefined ? cited : { ...cited, ref: moved };
    }),
  }));
}

/**
 * The note a run carries when re-identification moved anything, so the reason
 * an id in a log line does not match the id on the stored artifact is on the
 * run rather than in someone's head. Empty when nothing moved.
 */
export function reidentifyNote(tally: ReidentifyTally): string {
  if (tally.changed === 0) return '';
  const note =
    `${String(tally.changed)} of ${String(tally.total)} captured artifact(s) were re-identified before hand-off: ` +
    'the final redaction pass altered their bytes, so each was renamed to the digest of what is actually stored ' +
    'and the findings citing them were repointed.';
  return tally.merged === 0
    ? note
    : `${note} ${String(tally.merged)} of them became byte-identical to another artifact and were merged into it.`;
}
