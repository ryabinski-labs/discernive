import { describe, expect, it } from 'vitest';
import { selectCapabilitiesForScope, SCOPE_PRESET_QUICK, SCOPE_PRESET_STANDARD } from './scope.js';
import type { Capability } from './schemas/index.js';

function capability(key: string, criticality: Capability['criticality']): Capability {
  return {
    capability_key: key,
    name: key,
    surface: 'api',
    entry_points: [`GET /${key}`],
    criticality,
    intended_behavior: `${key} behaves`,
    acceptance_criteria: [`${key} works`],
    provenance: 'auto',
    provenance_actor: 'system',
    provenance_at: '2026-08-11T00:00:00.000Z',
  };
}

/**
 * The project screen sells Quick as "a fast pass over the highest-signal
 * capabilities". Before this module the runner tested every capability under
 * every preset, so that sentence was false — which is the actual gap, not a
 * missing optimisation.
 */
describe('selectCapabilitiesForScope', () => {
  const map = [
    capability('checkout', 'critical'),
    capability('login', 'critical'),
    capability('profile', 'high'),
    capability('theme', 'low'),
  ];

  it('narrows a quick run to the critical capabilities', () => {
    const selection = selectCapabilitiesForScope(map, SCOPE_PRESET_QUICK);

    expect(selection.selected.map((c) => c.capability_key)).toEqual(['checkout', 'login']);
    expect(selection.outOfScope.map((c) => c.capability_key)).toEqual(['profile', 'theme']);
    expect(selection.selectedTier).toBe('critical');
  });

  it('gives the excluded capabilities a reason that says what to run instead', () => {
    const selection = selectCapabilitiesForScope(map, SCOPE_PRESET_QUICK);

    // The reason travels into `blocked_reason`, where a `scope:` prefix keeps
    // it distinguishable from a budget or provisioning block.
    expect(selection.outOfScopeReason).toMatch(/^scope:/);
    expect(selection.outOfScopeReason).toContain(SCOPE_PRESET_STANDARD);
  });

  it('tests everything under standard', () => {
    const selection = selectCapabilitiesForScope(map, SCOPE_PRESET_STANDARD);

    expect(selection.selected).toHaveLength(4);
    expect(selection.outOfScope).toEqual([]);
    expect(selection.outOfScopeReason).toBeNull();
  });

  it('tests everything when no preset was given', () => {
    expect(selectCapabilitiesForScope(map, undefined).selected).toHaveLength(4);
  });

  it('tests everything under an unrecognised preset rather than guessing', () => {
    // The control plane rejects an unknown preset at project-creation time.
    // Down here, assessing less of the product than the customer asked for is
    // the worse failure, so the safe reading is "everything".
    expect(selectCapabilitiesForScope(map, 'deep').selected).toHaveLength(4);
  });

  it('falls to the highest populated tier when nothing is marked critical', () => {
    const noCritical = [capability('profile', 'high'), capability('theme', 'low')];
    const selection = selectCapabilitiesForScope(noCritical, SCOPE_PRESET_QUICK);

    // A Quick run that tests zero capabilities is a broken run, not a fast one.
    expect(selection.selected.map((c) => c.capability_key)).toEqual(['profile']);
    expect(selection.selectedTier).toBe('high');
  });

  it('excludes nothing when the whole map sits in one tier', () => {
    const allCritical = [capability('a', 'critical'), capability('b', 'critical')];
    const selection = selectCapabilitiesForScope(allCritical, SCOPE_PRESET_QUICK);

    expect(selection.selected).toHaveLength(2);
    expect(selection.outOfScopeReason).toBeNull();
  });

  it('never returns an empty selection for a non-empty map', () => {
    for (const preset of [SCOPE_PRESET_QUICK, SCOPE_PRESET_STANDARD, undefined, 'nonsense']) {
      expect(selectCapabilitiesForScope(map, preset).selected.length).toBeGreaterThan(0);
    }
  });

  it('handles an empty map without inventing a tier', () => {
    const selection = selectCapabilitiesForScope([], SCOPE_PRESET_QUICK);
    expect(selection.selected).toEqual([]);
    expect(selection.selectedTier).toBeNull();
  });
});
