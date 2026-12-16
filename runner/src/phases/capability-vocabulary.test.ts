import { describe, expect, it } from 'vitest';

import type { Capability } from '../schemas/index.js';

import { resolveCapabilityKeys, resolveNote, verbFamily, type VocabularyEntry } from './capability-vocabulary.js';

/** A capability shaped the way comprehension emits one; only the fields resolution reads matter. */
function cap(capability_key: string, entry_points: string[], overrides: Partial<Capability> = {}): Capability {
  return {
    capability_key,
    name: capability_key,
    surface: capability_key.split(':')[0] === 'api' ? 'api' : 'web',
    entry_points,
    criticality: 'medium',
    intended_behavior: 'does the thing',
    acceptance_criteria: ['it does the thing'],
    provenance: 'auto',
    provenance_actor: 'system',
    provenance_at: '2026-08-25T00:00:00.000Z',
    ...overrides,
  } as Capability;
}

function vocab(capability_key: string, entry_points: string[]): VocabularyEntry {
  return { capability_key, entry_points };
}

describe('verbFamily', () => {
  it('folds the synonyms ADR 0032 names onto their canonical verb', () => {
    expect(verbFamily('api:auth:logout')).toBe('log-out');
    expect(verbFamily('api:auth:log-out')).toBe('log-out');
    expect(verbFamily('api:seats:remove-seat')).toBe('delete');
    expect(verbFamily('api:seats:delete-seat')).toBe('delete');
    expect(verbFamily('api:budget:set-budget')).toBe('update');
  });

  it('does not read log-in as the family of a bare log prefix', () => {
    expect(verbFamily('api:auth:log-in')).toBe('log-in');
    expect(verbFamily('api:audit:log-event')).toBe('log');
  });

  it('gives an unlisted verb its own family rather than guessing', () => {
    expect(verbFamily('api:quotes:extract-quote')).toBe('extract');
    expect(verbFamily('api:billing:process-webhook')).toBe('process');
  });

  it('has no family for a key that is not a triple', () => {
    expect(verbFamily('api:auth')).toBeUndefined();
    expect(verbFamily('')).toBeUndefined();
  });
});

describe('resolveCapabilityKeys', () => {
  // The production defect, in one case. Two runs of the same repository read
  // the same route and named it two ways — `logout` against `log-out`, both
  // rows in the canonical verb table the model already has. 58.5% of
  // entry-point-matched capability pairs disagreed this way across eleven runs.
  it('resolves a proposed key onto the name the project already uses for the same route', () => {
    const proposed = [cap('api:auth:logout', ['POST /api/auth/logout'])];
    const vocabulary = [vocab('api:auth:log-out', ['POST /api/auth/logout'])];

    const { capabilities, tally } = resolveCapabilityKeys(proposed, vocabulary);

    expect(tally).toEqual({ total: 1, already: 0, resolved: 1, ambiguous: 0, unmatched: 0 });
    expect(capabilities[0]!.capability_key).toBe('api:auth:log-out');
    // The proposed key survives as an alias, so it still resolves from a log line.
    expect(capabilities[0]!.aliases).toContain('api:auth:logout');
  });

  it('resolves across a group disagreement, the class no verb table can reach', () => {
    const { capabilities, tally } = resolveCapabilityKeys(
      [cap('api:health:check-health', ['GET /healthz'])],
      [vocab('api:system:check-health', ['GET /healthz'])],
    );
    expect(tally.resolved).toBe(1);
    expect(capabilities[0]!.capability_key).toBe('api:system:check-health');
  });

  it('matches a path parameter written two different ways', () => {
    const { capabilities } = resolveCapabilityKeys(
      [cap('api:notes:delete-note', ['DELETE /api/notes/{noteId}'])],
      [vocab('api:notes:remove-note', ['DELETE /api/notes/:id'])],
    );
    expect(capabilities[0]!.capability_key).toBe('api:notes:remove-note');
  });

  it('never resolves across verb families on the same route', () => {
    // GET and DELETE on one path are two capabilities, and a rule that merged
    // them would delete one from the scoring denominator.
    const { capabilities, tally } = resolveCapabilityKeys(
      [cap('api:notes:delete-note', ['/api/notes'])],
      [vocab('api:notes:view-note', ['/api/notes'])],
    );
    expect(tally.resolved).toBe(0);
    expect(capabilities[0]!.capability_key).toBe('api:notes:delete-note');
  });

  // The guard that makes this safe to run against a real map. A settings page
  // holds eleven capabilities; deriving a key from the route alone collapsed
  // all eleven onto `web:settings:view-settings` on the measured corpus, which
  // is exactly the per-page enumeration the shipped per-action rule prevents.
  it('leaves every capability on a shared route alone rather than collapsing them', () => {
    const page = ['/app/settings'];
    const proposed = [
      cap('web:seats:create-seat', page),
      cap('web:seats:delete-seat', page),
      cap('web:seats:list-seats', page),
      cap('web:settings:view-settings', page),
    ];
    const vocabulary = [vocab('web:settings:view-settings', page)];

    const { capabilities, tally } = resolveCapabilityKeys(proposed, vocabulary);

    expect(capabilities.map((c) => c.capability_key)).toEqual([
      'web:seats:create-seat',
      'web:seats:delete-seat',
      'web:seats:list-seats',
      'web:settings:view-settings',
    ]);
    expect(tally.resolved).toBe(0);
    expect(new Set(capabilities.map((c) => c.capability_key)).size).toBe(4);
  });

  it('declines when one proposed capability matches two existing keys', () => {
    const { capabilities, tally } = resolveCapabilityKeys(
      [cap('api:auth:log-in', ['POST /api/auth/verify'])],
      [vocab('api:auth:login', ['POST /api/auth/verify']), vocab('api:auth:sign-in', ['POST /api/auth/verify'])],
    );
    expect(tally).toEqual({ total: 1, already: 0, resolved: 0, ambiguous: 1, unmatched: 0 });
    expect(capabilities[0]!.capability_key).toBe('api:auth:log-in');
  });

  it('declines when two proposed capabilities would land on the same existing key', () => {
    // Both are `create` on the same route. Resolving either would be a guess,
    // and resolving both would produce a duplicate key.
    const { capabilities, tally } = resolveCapabilityKeys(
      [cap('api:seats:create-seat', ['POST /api/seats']), cap('api:seats:add-member', ['POST /api/seats'])],
      [vocab('api:seats:add-seat', ['POST /api/seats'])],
    );
    expect(tally.resolved).toBe(0);
    expect(tally.ambiguous).toBe(2);
    expect(capabilities.map((c) => c.capability_key)).toEqual(['api:seats:create-seat', 'api:seats:add-member']);
  });

  it('never rewrites onto a key this run already proposes', () => {
    // Resolving `remove-seat` onto `delete-seat` would duplicate the key
    // dedupeCapabilityKeys has just finished removing.
    const { capabilities, tally } = resolveCapabilityKeys(
      [cap('api:seats:delete-seat', ['DELETE /api/seats/{id}']), cap('api:seats:remove-seat', ['DELETE /api/seats/{id}'])],
      [vocab('api:seats:delete-seat', ['DELETE /api/seats/{id}'])],
    );
    expect(tally.resolved).toBe(0);
    expect(new Set(capabilities.map((c) => c.capability_key)).size).toBe(2);
  });

  it('never renames a capability that already carries a project key onto a sibling', () => {
    // `view-settings` is already the project's name for this capability. It
    // shares a route and a verb family with `view-preferences`, and a rule
    // that ranked matches instead of checking this first would rename it.
    const page = ['/app/settings'];
    const { capabilities, tally } = resolveCapabilityKeys(
      [cap('web:settings:view-settings', page)],
      [vocab('web:settings:view-settings', page), vocab('web:email:view-preferences', page)],
    );
    expect(tally).toEqual({ total: 1, already: 1, resolved: 0, ambiguous: 0, unmatched: 0 });
    expect(capabilities[0]!.capability_key).toBe('web:settings:view-settings');
    expect(capabilities[0]!.aliases).toBeUndefined();
  });

  it('leaves a first-seen capability exactly as proposed', () => {
    const { capabilities, tally } = resolveCapabilityKeys(
      [cap('api:quotes:extract-quote', ['POST /api/quotes/extract'])],
      [vocab('api:auth:log-out', ['POST /api/auth/logout'])],
    );
    expect(tally).toEqual({ total: 1, already: 0, resolved: 0, ambiguous: 0, unmatched: 1 });
    expect(capabilities[0]!.capability_key).toBe('api:quotes:extract-quote');
    expect(capabilities[0]!.aliases).toBeUndefined();
  });

  it('is a no-op on the first run of a project, when there is no vocabulary yet', () => {
    const proposed = [cap('api:auth:log-out', ['POST /api/auth/logout'])];
    const { capabilities, tally } = resolveCapabilityKeys(proposed, []);
    expect(capabilities).toEqual(proposed);
    expect(tally).toEqual({ total: 1, already: 0, resolved: 0, ambiguous: 0, unmatched: 1 });
  });

  it('resolves nothing for a capability carrying no entry point', () => {
    const { tally } = resolveCapabilityKeys(
      [cap('api:auth:logout', [])],
      [vocab('api:auth:log-out', ['POST /api/auth/logout'])],
    );
    expect(tally.unmatched).toBe(1);
  });

  it('keeps an alias a ground-truth map already carried', () => {
    const { capabilities } = resolveCapabilityKeys(
      [cap('api:auth:logout', ['POST /api/auth/logout'], { aliases: ['api:auth:sign-out'] })],
      [vocab('api:auth:log-out', ['POST /api/auth/logout'])],
    );
    expect(capabilities[0]!.aliases).toEqual(['api:auth:sign-out', 'api:auth:logout']);
  });
});

describe('resolveNote', () => {
  it('says nothing when nothing moved', () => {
    expect(resolveNote({ total: 40, already: 12, resolved: 0, ambiguous: 3, unmatched: 25 })).toBe('');
  });

  it('states the denominator and both reasons a key was left alone', () => {
    const note = resolveNote({ total: 95, already: 30, resolved: 58, ambiguous: 14, unmatched: 23 });
    expect(note).toContain('58 of 95');
    expect(note).toContain('14 matched more than one');
    expect(note).toContain('23 had no counterpart');
  });
});
