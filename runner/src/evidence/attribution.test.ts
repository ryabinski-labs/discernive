import { describe, expect, it } from 'vitest';
import { downgradeUnevidencedResults, unevidencedNote, UNEVIDENCED_RATIONALE_SUFFIX } from './attribution.js';
import type { DimensionResult } from '../schemas/types.gen.js';

function result(overrides: Partial<DimensionResult> = {}): DimensionResult {
  return {
    capability_key: 'api:/checkout:apply-promo',
    dimension: 'functional',
    score: 5,
    confidence: 'tested',
    rationale: 'Applied a valid promo code and the total dropped.',
    ...overrides,
  };
}

describe('downgradeUnevidencedResults', () => {
  it('leaves every result alone when the run captured something', () => {
    const results = [result(), result({ confidence: 'partial' })];
    const outcome = downgradeUnevidencedResults(results, 1);

    expect(outcome.downgraded).toBe(0);
    expect(outcome.capabilityKeys).toEqual([]);
    expect(outcome.results.map((r) => r.confidence)).toEqual(['tested', 'partial']);
  });

  it('admits an unevidenced tested result as inferred', () => {
    const outcome = downgradeUnevidencedResults([result()], 0);

    expect(outcome.downgraded).toBe(1);
    expect(outcome.results[0]?.confidence).toBe('inferred');
  });

  // partial carries the same 1.0 rollup multiplier as tested
  // (backend/internal/scoring/weights.go), so an unevidenced partial is the
  // same defect wearing a more modest word.
  it('admits an unevidenced partial result as inferred too', () => {
    const outcome = downgradeUnevidencedResults([result({ confidence: 'partial' })], 0);

    expect(outcome.results[0]?.confidence).toBe('inferred');
  });

  it('leaves an already-inferred result untouched', () => {
    const results = [result({ confidence: 'inferred', rationale: 'Read from the source.' })];
    const outcome = downgradeUnevidencedResults(results, 0);

    expect(outcome.downgraded).toBe(0);
    expect(outcome.results[0]?.rationale).toBe('Read from the source.');
  });

  // Rewriting a blocked result would strip the blocked_reason a coverage gap
  // is built from, turning "we could not reach this" into "we inferred this".
  it('leaves a blocked result and its reason untouched', () => {
    const results = [
      result({ confidence: 'blocked', blocked_reason: 'budget: the run budget is exhausted.' }),
    ];
    const outcome = downgradeUnevidencedResults(results, 0);

    expect(outcome.downgraded).toBe(0);
    expect(outcome.results[0]?.confidence).toBe('blocked');
    expect(outcome.results[0]?.blocked_reason).toBe('budget: the run budget is exhausted.');
  });

  it('keeps the model rationale and appends the reason for the downgrade', () => {
    const outcome = downgradeUnevidencedResults([result()], 0);

    expect(outcome.results[0]?.rationale).toContain('Applied a valid promo code and the total dropped.');
    expect(outcome.results[0]?.rationale).toContain(UNEVIDENCED_RATIONALE_SUFFIX);
  });

  it('counts results but names capabilities once each', () => {
    const outcome = downgradeUnevidencedResults(
      [
        result({ capability_key: 'api:/a:one', dimension: 'functional' }),
        result({ capability_key: 'api:/a:one', dimension: 'reliability' }),
        result({ capability_key: 'api:/b:two', dimension: 'functional' }),
      ],
      0,
    );

    expect(outcome.downgraded).toBe(3);
    expect(outcome.capabilityKeys).toEqual(['api:/a:one', 'api:/b:two']);
  });

  it('does not mutate the input results', () => {
    const results = [result()];
    downgradeUnevidencedResults(results, 0);

    expect(results[0]?.confidence).toBe('tested');
  });

  it('handles a run that claimed nothing at all', () => {
    const outcome = downgradeUnevidencedResults([], 0);

    expect(outcome.downgraded).toBe(0);
    expect(outcome.results).toEqual([]);
  });
});

describe('unevidencedNote', () => {
  it('names the counts and what the downgrade costs the score', () => {
    const outcome = downgradeUnevidencedResults(
      [result({ capability_key: 'api:/a:one' }), result({ capability_key: 'api:/b:two' })],
      0,
    );

    const note = unevidencedNote(outcome);
    expect(note).toContain('2 dimension result(s) across 2 capability/capabilities');
    expect(note).toContain('captured no artifact of any kind');
    expect(note).toContain('inferred');
    expect(note).toContain('Partial, not Tested');
  });
});
