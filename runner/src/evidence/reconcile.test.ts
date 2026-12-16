import { describe, expect, it } from 'vitest';

import { EvidenceRecorder } from './recorder.js';
import { reconcileEvidenceRefs, uncapturedRefCount } from './reconcile.js';
import type { Finding } from '../schemas/types.gen.js';

const AT = () => new Date('2026-08-11T00:00:00.000Z');

/** A finding shaped like the model writes them, citing `refs` as evidence. */
function findingCiting(refs: readonly string[], overrides: Partial<Finding> = {}): Finding {
  return {
    capability_key: 'api:orders:list-orders',
    dimension: 'functional',
    severity: 'high',
    title: 'Orders list returns 500 for an empty account',
    user_impact: 'A new customer sees an error instead of an empty list.',
    location: { kind: 'endpoint', value: 'GET /v1/orders' },
    expected_behavior: 'An empty list.',
    observed_behavior: 'HTTP 500.',
    evidence: refs.map((ref) => ({ kind: 'api_response' as const, ref })),
    recommendation: { summary: 'Return an empty array.', location: 'orders handler' },
    ...overrides,
  } as Finding;
}

function recorderHolding(bodies: readonly string[]): EvidenceRecorder {
  const recorder = new EvidenceRecorder([], AT);
  for (const body of bodies) {
    recorder.record({ kind: 'api_response', contentType: 'application/json', summary: 'captured', body });
  }
  return recorder;
}

describe('reconcileEvidenceRefs', () => {
  it('marks a ref that names a captured artifact', () => {
    const recorder = recorderHolding(['{"orders":[]}']);
    const id = recorder.all()[0]!.evidence_id;

    const [finding] = reconcileEvidenceRefs([findingCiting([id])], recorder);

    expect(finding!.evidence[0].captured).toBe(true);
  });

  // The exact defect this exists for: the model invents a plausible filename
  // and the report offers an exhibit nothing ever produced.
  it('marks an invented ref as not captured', () => {
    const recorder = recorderHolding(['{"orders":[]}']);

    const [finding] = reconcileEvidenceRefs([findingCiting(['evidence/response.json'])], recorder);

    expect(finding!.evidence[0].captured).toBe(false);
  });

  // A model-supplied `captured` is a claim a caller makes about its own
  // content, which proves nothing — the same reason the control plane
  // recomputes an artifact's sha256 rather than storing the one it was handed.
  it('overwrites a model-supplied captured flag rather than trusting it', () => {
    const recorder = recorderHolding(['{"orders":[]}']);
    const finding = findingCiting(['evidence/response.json']);
    finding.evidence[0].captured = true;

    const [reconciled] = reconcileEvidenceRefs([finding], recorder);

    expect(reconciled!.evidence[0].captured).toBe(false);
  });

  it('marks each item independently when a finding cites both', () => {
    const recorder = recorderHolding(['{"orders":[]}']);
    const id = recorder.all()[0]!.evidence_id;

    const [finding] = reconcileEvidenceRefs([findingCiting([id, 'evidence/made-up.har'])], recorder);

    expect(finding!.evidence.map((e) => e.captured)).toEqual([true, false]);
  });

  it('marks everything not captured when the run captured nothing', () => {
    const [finding] = reconcileEvidenceRefs([findingCiting(['anything'])], recorderHolding([]));

    expect(finding!.evidence[0].captured).toBe(false);
  });

  // finish() hands over arrays the phases still hold references to; a
  // hand-off must not reach back and edit what a phase already reported.
  it('does not mutate the findings it was given', () => {
    const recorder = recorderHolding(['{"orders":[]}']);
    const original = findingCiting(['evidence/response.json']);

    reconcileEvidenceRefs([original], recorder);

    expect(original.evidence[0].captured).toBeUndefined();
  });

  it('preserves the rest of the finding untouched', () => {
    const recorder = recorderHolding(['{"orders":[]}']);
    const original = findingCiting(['evidence/response.json']);

    const [reconciled] = reconcileEvidenceRefs([original], recorder);

    expect(reconciled!.title).toBe(original.title);
    expect(reconciled!.evidence[0].ref).toBe('evidence/response.json');
    expect(reconciled!.recommendation).toEqual(original.recommendation);
  });
});

describe('uncapturedRefCount', () => {
  it('counts every uncaptured item across every finding', () => {
    const recorder = recorderHolding(['{"orders":[]}']);
    const id = recorder.all()[0]!.evidence_id;
    const reconciled = reconcileEvidenceRefs(
      [findingCiting([id, 'a']), findingCiting(['b', 'c'])],
      recorder,
    );

    expect(uncapturedRefCount(reconciled)).toBe(3);
  });

  it('is zero when every cited ref was captured', () => {
    const recorder = recorderHolding(['{"orders":[]}']);
    const id = recorder.all()[0]!.evidence_id;

    expect(uncapturedRefCount(reconcileEvidenceRefs([findingCiting([id])], recorder))).toBe(0);
  });

  // An unreconciled finding has no `captured` at all, and absent is not the
  // same fact as false — counting it would report old runs as defective.
  it('does not count items that were never reconciled', () => {
    expect(uncapturedRefCount([findingCiting(['evidence/response.json'])])).toBe(0);
  });
});
