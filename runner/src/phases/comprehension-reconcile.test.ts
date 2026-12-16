import { describe, expect, it } from 'vitest';
import type { Capability, CapabilityMap } from '../schemas/index.js';
import { validateCapabilityMap } from './capability-map-validator.js';
import { dedupeCapabilityKeys, reconcileWithCheckpoints } from './comprehension-reconcile.js';

const PROVENANCE = {
  provenance: 'auto',
  provenance_actor: 'system',
  provenance_at: '2026-08-15T00:00:00Z',
} as const;

/**
 * The shape the entry_points/doc_references backfill exists for: a finalized
 * capability that names nowhere it can be reached. `entry_points` is required
 * by the schema, so this fixture is built by removing the field rather than by
 * the builder quietly omitting it — the stripping is the test's whole point and
 * belongs at the call site.
 */
function withEntryPointsStripped(cap: Capability): Capability {
  const stripped: Record<string, unknown> = { ...cap };
  delete stripped.entry_points;
  return stripped as unknown as Capability;
}

function capability(key: string, overrides: Partial<Capability> = {}): Capability {
  return {
    capability_key: key,
    name: key,
    surface: 'web',
    entry_points: [`GET /${key}`],
    criticality: 'medium',
    intended_behavior: `Behaviour of ${key}.`,
    acceptance_criteria: [`${key} works`],
    ...PROVENANCE,
    ...overrides,
  };
}

function map(capabilities: readonly Capability[]): CapabilityMap {
  return {
    product_summary: 'A product under test.',
    detected_stack: { languages: ['Go'] },
    capabilities: [...capabilities],
  };
}

describe('reconcileWithCheckpoints', () => {
  it('leaves a map that already accounts for every checkpoint untouched', () => {
    const caps = [
      capability('web:auth:log-in', { entry_points: ['POST /api/auth/login'] }),
      capability('web:notes:list-notes', { entry_points: ['GET /api/notes'] }),
    ];
    const result = reconcileWithCheckpoints(map(caps), caps);
    expect(result.capability_map.capabilities).toHaveLength(2);
    expect(result.notes).toEqual([]);
  });

  it('rebuilds the map from checkpoints when the final map dropped more than it kept', () => {
    // The exact shape of two live Gemini recordings: the run announced 15
    // capabilities and then serialised one, with subtype `success`.
    const checkpoints = Array.from({ length: 15 }, (_, i) =>
      capability(`web:notes:cap-${i}`, { entry_points: [`GET /api/thing-${i}`] }),
    );
    const finalized = map([capability('web:notes:cap-0', { entry_points: ['GET /api/thing-0'] })]);

    const result = reconcileWithCheckpoints(finalized, checkpoints);

    expect(result.capability_map.capabilities).toHaveLength(15);
    expect(result.notes.join(' ')).toContain('rebuilt from those checkpoints');
    // The whole-product judgement still comes from the final map: no
    // checkpoint carries a product summary or a detected stack.
    expect(result.capability_map.product_summary).toBe('A product under test.');
    expect(validateCapabilityMap(result.capability_map).valid).toBe(true);
  });

  it('names a final capability it drops as a rename during a rebuild', () => {
    const checkpoints = Array.from({ length: 4 }, (_, i) =>
      capability(`web:notes:cap-${i}`, { entry_points: [`GET /api/thing-${i}`] }),
    );
    const finalized = map([capability('api:system:health-check')]);

    const result = reconcileWithCheckpoints(finalized, checkpoints);

    expect(result.capability_map.capabilities.map((c) => c.capability_key)).not.toContain('api:system:health-check');
    expect(result.notes.join(' ')).toContain('api:system:health-check');
  });

  it('appends the few that went missing rather than rebuilding, when the final map is broadly right', () => {
    const checkpoints = Array.from({ length: 5 }, (_, i) =>
      capability(`web:notes:cap-${i}`, { entry_points: [`GET /api/thing-${i}`] }),
    );
    const finalized = map([
      ...checkpoints.slice(0, 4),
      // A capability the model only settled on for the final answer: it is
      // kept, because the final map is the considered one when it is not a
      // truncation.
      capability('web:extra:late-discovery', { entry_points: ['GET /api/late'] }),
    ]);

    const result = reconcileWithCheckpoints(finalized, checkpoints);

    expect(result.capability_map.capabilities.map((c) => c.capability_key)).toEqual([
      'web:notes:cap-0',
      'web:notes:cap-1',
      'web:notes:cap-2',
      'web:notes:cap-3',
      'web:extra:late-discovery',
      'web:notes:cap-4',
    ]);
    expect(result.notes.join(' ')).toContain('web:notes:cap-4');
  });

  it('matches a checkpoint the final answer renamed, by its entry point', () => {
    // A live recording renamed every key between checkpoint and final answer
    // while keeping the routes. Matching on the key alone would have doubled
    // a 15-capability map to 30.
    const checkpoints = [capability('web:auth:create-account', { entry_points: ['POST /api/auth/signup'] })];
    const finalized = map([capability('web:auth:signup', { entry_points: ['POST /api/auth/signup'] })]);

    const result = reconcileWithCheckpoints(finalized, checkpoints);

    expect(result.capability_map.capabilities).toHaveLength(1);
    expect(result.capability_map.capabilities[0]?.capability_key).toBe('web:auth:signup');
  });

  it('does not merge two capabilities that only share a key group segment', () => {
    const checkpoints = [capability('web:auth:log-in'), capability('web:auth:log-out')];
    const finalized = map([capability('web:auth:log-in')]);

    const result = reconcileWithCheckpoints(finalized, checkpoints);

    expect(result.capability_map.capabilities.map((c) => c.capability_key)).toEqual(['web:auth:log-in', 'web:auth:log-out']);
  });

  it('restores entry_points and doc_references the final map stripped', () => {
    // The committed Gemini fixture: 26 of 26 capabilities lost every
    // repository reference, so none of them could be grounded (FR-1.2 AC2)
    // and the testing phase had no route to exercise.
    const checkpoints = [
      capability('web:auth:log-in', {
        entry_points: ['POST /api/auth/login'],
        doc_references: ['internal/web/auth.go'],
      }),
    ];
    const finalized = map([withEntryPointsStripped(capability('web:auth:log-in'))]);

    const result = reconcileWithCheckpoints(finalized, checkpoints);

    expect(result.capability_map.capabilities[0]?.entry_points).toEqual(['POST /api/auth/login']);
    expect(result.capability_map.capabilities[0]?.doc_references).toEqual(['internal/web/auth.go']);
    expect(result.notes.join(' ')).toContain('Restored entry_points/doc_references onto 1');
  });

  it('never overwrites entry_points the final map did state', () => {
    const checkpoints = [capability('web:auth:log-in', { entry_points: ['POST /api/auth/login'] })];
    const finalized = map([
      capability('web:auth:log-in', { entry_points: ['POST /api/auth/login', 'frontend/src/pages/LoginPage.vue'] }),
    ]);

    const result = reconcileWithCheckpoints(finalized, checkpoints);

    expect(result.capability_map.capabilities[0]?.entry_points).toEqual([
      'POST /api/auth/login',
      'frontend/src/pages/LoginPage.vue',
    ]);
    expect(result.notes).toEqual([]);
  });

  it('is a no-op when the run emitted no checkpoints at all', () => {
    const finalized = map([capability('web:auth:log-in')]);
    const result = reconcileWithCheckpoints(finalized, []);
    expect(result.capability_map).toBe(finalized);
    expect(result.notes).toEqual([]);
  });

  it('keeps the model’s map, and says so, if reconciling would produce an invalid one', () => {
    const checkpoints = [
      capability('web:auth:log-in'),
      // `surface` is not a schema enum member. `coerceCheckpointCapability`
      // would never emit this, but a repair must not be able to turn a valid
      // map into an invalid one whatever it is handed.
      { ...capability('web:auth:log-out'), surface: 'telepathy' } as unknown as Capability,
      capability('web:auth:reset'),
    ];
    const finalized = map([capability('web:notes:list-notes')]);

    const result = reconcileWithCheckpoints(finalized, checkpoints);

    expect(result.capability_map.capabilities.map((c) => c.capability_key)).toEqual(['web:notes:list-notes']);
    expect(result.notes.join(' ')).toContain('failed schema validation');
    expect(result.notes.join(' ')).toContain('kept unchanged');
    expect(validateCapabilityMap(result.capability_map).valid).toBe(true);
  });

  it('does not claim the map was kept unchanged when the fallback still applied a backfill', () => {
    // Seen live: a target-api recording where the final map named all 13
    // capabilities but gave none of them entry_points, and 3 checkpoints
    // matched nothing. The backfill repaired 10 of the 13 and survives the
    // fallback by design — only the append is dropped — but the note said the
    // capabilities "were kept unchanged". A note that understates a repair is
    // the same defect as one that hides it: the report is no longer a true
    // account of what the run did to its own answer.
    const checkpoints = [
      capability('web:auth:log-in', { entry_points: ['POST /api/auth/login'] }),
      { ...capability('web:auth:log-out'), surface: 'telepathy' } as unknown as Capability,
    ];
    // The final map names the same capability but not where it lives — the
    // exact shape the backfill exists for.
    const finalized = map([withEntryPointsStripped(capability('web:auth:log-in'))]);

    const result = reconcileWithCheckpoints(finalized, checkpoints);

    const joined = result.notes.join(' ');
    expect(joined).toContain('failed schema validation');
    expect(joined).toContain('Restored entry_points');
    expect(joined).not.toContain('kept unchanged');
    // And the backfill the note now describes is really there.
    expect(result.capability_map.capabilities[0]?.entry_points ?? []).not.toHaveLength(0);
    expect(validateCapabilityMap(result.capability_map).valid).toBe(true);
  });
});

describe('dedupeCapabilityKeys — a map may not carry the same key twice', () => {
  function dupeCap(key: string, name: string): Capability {
    return {
      capability_key: key,
      name,
      surface: 'api',
      entry_points: [`GET /${name.replace(/\s+/g, '-').toLowerCase()}`],
      criticality: 'medium',
      intended_behavior: 'does the thing',
      acceptance_criteria: ['the thing happens'],
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: '2026-08-17T00:00:00.000Z',
    };
  }

  it('leaves a map with unique keys untouched', () => {
    const map = { capabilities: [dupeCap('api:budget:view-budget', 'a'), dupeCap('api:budget:set-budget', 'b')] } as CapabilityMap;
    const result = dedupeCapabilityKeys(map);

    expect(result.removed).toBe(0);
    expect(result.notes).toEqual([]);
    expect(result.capability_map).toBe(map);
  });

  it('keeps the first of a repeated key and says so', () => {
    // The shape production run `6439d01a` died on: 69 capabilities tested, 68
    // distinct names, "View Budget" twice.
    const map = {
      capabilities: [
        dupeCap('api:budget:view-budget', 'View Budget'),
        dupeCap('api:budget:set-budget', 'Set Budget'),
        dupeCap('api:budget:view-budget', 'View Budget'),
      ],
    } as CapabilityMap;
    const result = dedupeCapabilityKeys(map);

    expect(result.removed).toBe(1);
    expect(result.capability_map.capabilities.map((c) => c.capability_key)).toEqual([
      'api:budget:view-budget',
      'api:budget:set-budget',
    ]);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain('api:budget:view-budget');
    expect(result.notes[0]).toContain('2 times');
  });

  it('matches exactly, never the broader identity reconciliation uses', () => {
    // `reconcileWithCheckpoints` treats these as the same capability. This
    // function must not: the control plane compares keys byte for byte, so
    // removing either would delete a capability it would have accepted.
    const map = {
      capabilities: [dupeCap('api:budget:view-budget', 'a'), dupeCap('API:Budget:View-Budget', 'b')],
    } as CapabilityMap;

    expect(dedupeCapabilityKeys(map).removed).toBe(0);
  });
});
