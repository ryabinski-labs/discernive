/**
 * Checks what a finding *cites* against what the run actually *captured*.
 *
 * `finding.evidence[].ref` is a free string the model writes. Before the
 * recording HTTP tool existed there was nothing it could correctly point at,
 * and the model invented plausible filenames ("evidence/response.json") that
 * no part of the system ever produced — a report offering an exhibit that did
 * not exist. Capture fixed the supply side: `../tools/http-capture.ts` performs
 * the request itself and returns an `evidence_id`. Nothing, until now, checked
 * that a finding cited one.
 *
 * The check belongs here, at hand-off, rather than in a viewer. A ref that
 * names nothing is a defect in the finding itself, and it is the same defect
 * for every consumer — the report screen, the finding screen, the JSON export,
 * anything built later. Reconciling it once at the source means no consumer has
 * to re-derive it, and none of them can disagree about it.
 *
 * `captured` is written by us and never read from the model. This schema is the
 * model's own output format, so a response *can* carry the field; a model that
 * sets `captured: true` on an invented ref is making a claim about its own
 * content, which proves exactly nothing. Same reasoning the control plane
 * applies when it recomputes an artifact's sha256 instead of storing the one it
 * was handed.
 */
import type { Finding } from '../schemas/types.gen.js';
import type { EvidenceRecorder } from './recorder.js';

/**
 * Returns `findings` with every evidence item's `captured` set from
 * `recorder` — true when `ref` names an artifact this run captured, false
 * otherwise. Any value the model supplied is overwritten.
 *
 * Findings are copied rather than mutated: `finish()` receives arrays the
 * phases still hold references to, and a hand-off should not reach back and
 * edit the objects a phase already reported on.
 */
export function reconcileEvidenceRefs(
  findings: readonly Finding[],
  recorder: Pick<EvidenceRecorder, 'has'>,
): Finding[] {
  return findings.map((finding) => ({
    ...finding,
    // `evidence` is typed as a non-empty tuple (the schema sets minItems 1)
    // and `map` widens that to a plain array. The assertion restores the type
    // the input already satisfied: mapping preserves length, so a list that
    // was non-empty going in is non-empty coming out.
    evidence: finding.evidence.map((item) => ({
      ...item,
      captured: recorder.has(item.ref),
    })) as Finding['evidence'],
  }));
}

/**
 * How many cited refs name nothing that was captured. Reported as a testing
 * note so an operator can see the discrepancy on the run itself, rather than
 * discovering it one finding at a time.
 */
export function uncapturedRefCount(findings: readonly Finding[]): number {
  let count = 0;
  for (const finding of findings) {
    for (const item of finding.evidence) {
      if (item.captured === false) count += 1;
    }
  }
  return count;
}

/**
 * How many refs were cited at all — the denominator the count above needs.
 *
 * "5 cited references name nothing this run captured" reads as a rounding
 * error when the run cited six and as a total failure when it cited five, and
 * the note carried no way to tell which. Every recorded run in this repository
 * turns out to be the second case.
 */
export function citedRefCount(findings: readonly Finding[]): number {
  let count = 0;
  for (const finding of findings) {
    count += finding.evidence.length;
  }
  return count;
}
