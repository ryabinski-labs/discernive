/**
 * Reconciles a comprehension session's final Capability Map against the
 * `CAPABILITY_FOUND:` checkpoints the same session emitted while it worked.
 *
 * A comprehension run produces two accounts of what it found: the checkpoint
 * stream, written one capability at a time as the model discovers them, and
 * the single structured output it serialises at the end. They are supposed to
 * agree. When they don't, the checkpoint stream is the record of what the run
 * actually established and the final map is a summary of it — so a final map
 * that says *less* than the checkpoints is a serialisation artifact, not a
 * finding about the product.
 *
 * That is not hypothetical. Across six live recordings of the same target on
 * the same commit, three final maps disagreed with their own checkpoints:
 *
 *   - two announced 15 capabilities and then serialised exactly **1**, with
 *     `subtype: success`. Ground truth is 15. Nothing downstream could tell
 *     that map from a product that genuinely has one capability;
 *   - one announced 26 and serialised all 26, but dropped `entry_points` and
 *     `doc_references` from **every** one of them — so no capability could be
 *     grounded against a repository path (FR-1.2 AC2), recall matching
 *     (NFR-15) fell back to the coarse key segment, and the testing phase was
 *     handed capabilities with no route to test.
 *
 * Both are recoverable without a further model call, because the run already
 * said the missing thing out loud. This module is that recovery, and it
 * always reports what it changed: a repair that isn't visible in
 * `comprehension_notes` is indistinguishable from the defect never having
 * happened.
 *
 * Identity between the two accounts is deliberately narrow — a
 * case-insensitive `capability_key`, or a shared normalised entry point
 * (`candidateKeysForMapEntry`, the same matcher NFR-15 recall uses). Nothing
 * is matched on name similarity or on the key's group segment: `web:auth:a`
 * and `web:auth:b` share a segment and are different capabilities, and a
 * wrong merge silently deletes one.
 */
import type { Capability, CapabilityMap } from '../schemas/index.js';
import { candidateKeysForMapEntry } from './recall/match.js';
import { validateCapabilityMap } from './capability-map-validator.js';

/** Every token a capability can be recognised by: its own key, plus a normalised key per entry point. The key segment fallback `buildMappedKeys` uses for recall is deliberately *not* included — it is too coarse to decide identity. */
function identityTokens(capability: Pick<Capability, 'capability_key' | 'entry_points'>): string[] {
  const tokens = new Set<string>([`key:${capability.capability_key.trim().toLowerCase()}`]);
  for (const entryPoint of capability.entry_points ?? []) {
    for (const key of candidateKeysForMapEntry(entryPoint)) {
      tokens.add(`ep:${key}`);
    }
  }
  return [...tokens];
}

/**
 * Fills in `entry_points`/`doc_references` a checkpoint recorded and the final
 * map omitted. Only ever adds: a value the final map states is kept as-is,
 * because the final answer is the model's considered one and this is a repair
 * for silence, not a correction of content.
 */
function backfillProvenance(final: Capability, checkpoint: Capability): { capability: Capability; backfilled: boolean } {
  const needsEntryPoints = (final.entry_points ?? []).length === 0 && (checkpoint.entry_points ?? []).length > 0;
  const needsDocRefs = (final.doc_references ?? []).length === 0 && (checkpoint.doc_references ?? []).length > 0;
  if (!needsEntryPoints && !needsDocRefs) {
    return { capability: final, backfilled: false };
  }
  const capability: Capability = { ...final };
  if (needsEntryPoints) capability.entry_points = checkpoint.entry_points;
  if (needsDocRefs) capability.doc_references = checkpoint.doc_references;
  return { capability, backfilled: true };
}

export interface ReconcileResult {
  readonly capability_map: CapabilityMap;
  /** Notes describing every change made, appended to `comprehension_notes`. Empty when the two accounts already agreed. */
  readonly notes: readonly string[];
}

/**
 * Returns `finalized` reconciled against `checkpoints`.
 *
 * Three outcomes, by how much of the run the final map failed to account for:
 *
 * 1. **Every checkpoint is accounted for.** The final map stands; provenance
 *    is backfilled onto capabilities that lost it.
 * 2. **Some checkpoints are missing, but fewer than the final map's own
 *    size.** The final map is broadly right and lost a few — the missing ones
 *    are appended.
 * 3. **More checkpoints are missing than the final map holds any
 *    capabilities.** The final map is a truncation of the run rather than a
 *    summary of it, so the map is rebuilt from the checkpoint stream, keeping
 *    the final map's own version of any capability that did match. A final
 *    capability matching no checkpoint is dropped here and named in a note —
 *    in a map being reconstructed from a complete record of the run, it is a
 *    rename of one of them rather than a sixteenth discovery.
 *
 * `product_summary` and `detected_stack` always come from the final map: they
 * are the model's whole-product judgement and no checkpoint carries them.
 *
 * If reconciliation somehow produces a map that no longer satisfies
 * `capability_map.schema.json`, `finalized` is returned untouched with a note.
 * A repair must never be able to turn a valid map into an invalid one.
 */
export function reconcileWithCheckpoints(finalized: CapabilityMap, checkpoints: readonly Capability[]): ReconcileResult {
  if (checkpoints.length === 0) {
    return { capability_map: finalized, notes: [] };
  }

  const finalByToken = new Map<string, number>();
  finalized.capabilities.forEach((capability, index) => {
    for (const token of identityTokens(capability)) {
      if (!finalByToken.has(token)) {
        finalByToken.set(token, index);
      }
    }
  });

  // matchedFinalIndex[i] is the index in finalized.capabilities that
  // checkpoints[i] matched, or -1.
  const matchedFinalIndex = checkpoints.map((checkpoint) => {
    for (const token of identityTokens(checkpoint)) {
      const index = finalByToken.get(token);
      if (index !== undefined) {
        return index;
      }
    }
    return -1;
  });

  const notes: string[] = [];
  const capabilities = [...finalized.capabilities];
  let backfilledCount = 0;
  matchedFinalIndex.forEach((index, checkpointIndex) => {
    if (index < 0) return;
    const checkpoint = checkpoints[checkpointIndex];
    const current = capabilities[index];
    if (checkpoint === undefined || current === undefined) return;
    const { capability, backfilled } = backfillProvenance(current, checkpoint);
    if (backfilled) {
      capabilities[index] = capability;
      backfilledCount += 1;
    }
  });
  if (backfilledCount > 0) {
    notes.push(
      `Restored entry_points/doc_references onto ${backfilledCount} of ${finalized.capabilities.length} capability/capabilities from the run's own CAPABILITY_FOUND checkpoints — the final Capability Map named the capability but not where in the repository it lives, which leaves it ungroundable and untestable.`,
    );
  }

  const unmatched = checkpoints.filter((_, index) => matchedFinalIndex[index] === -1);
  if (unmatched.length === 0) {
    return { capability_map: { ...finalized, capabilities }, notes };
  }

  const unmatchedKeys = unmatched.map((capability) => capability.capability_key).join(', ');
  let reconciledCapabilities: Capability[];

  if (unmatched.length <= finalized.capabilities.length) {
    reconciledCapabilities = [...capabilities, ...unmatched];
    notes.push(
      `Recovered ${unmatched.length} capability/capabilities the run announced via CAPABILITY_FOUND and its final Capability Map then omitted: ${unmatchedKeys}. The map the model serialised described less of the product than the run had already found.`,
    );
  } else {
    // The final map holds fewer capabilities than it dropped. It is a
    // truncation of the run, so the checkpoint stream — a complete record of
    // what the run announced — becomes the map's spine.
    reconciledCapabilities = checkpoints.map((checkpoint, index) => {
      const matched = matchedFinalIndex[index];
      return matched !== undefined && matched >= 0 ? (capabilities[matched] ?? checkpoint) : checkpoint;
    });
    const droppedFinal = finalized.capabilities
      .filter((_, index) => !matchedFinalIndex.includes(index))
      .map((capability) => capability.capability_key);
    notes.push(
      `The final Capability Map held ${finalized.capabilities.length} capability/capabilities while the run had announced ${checkpoints.length} via CAPABILITY_FOUND, so it was rebuilt from those checkpoints. A map that omits more of the run than it reports is a truncated answer, not a finding that the product is small.`,
    );
    if (droppedFinal.length > 0) {
      notes.push(
        `Dropped ${droppedFinal.length} capability/capabilities present only in the truncated final map, as renames of checkpointed ones: ${droppedFinal.join(', ')}.`,
      );
    }
  }

  const reconciled: CapabilityMap = { ...finalized, capabilities: reconciledCapabilities };
  const validation = validateCapabilityMap(reconciled);
  if (!validation.valid) {
    // Keep the backfill and its note, and drop the recovery. The backfill only
    // ever fills `entry_points`/`doc_references` in, so it cannot be what broke
    // validation — and since `entry_points` became required it is frequently
    // the thing that repairs it, which is why the caller now reconciles before
    // it validates rather than after.
    return {
      capability_map: { ...finalized, capabilities },
      notes: [
        ...notes.slice(0, backfilledCount > 0 ? 1 : 0),
        `Could not reconcile the final Capability Map against ${checkpoints.length} CAPABILITY_FOUND checkpoint(s): the merged map failed schema validation (${validation.errors.join('; ')}), so the ${finalized.capabilities.length} capability/capabilities the model serialised were kept${
          backfilledCount > 0
            ? ', with the provenance backfill above still applied and only the recovery of missing capabilities dropped'
            : ' unchanged'
        }.`,
      ],
    };
  }

  return { capability_map: reconciled, notes };
}

/**
 * The result of collapsing a capability map onto unique `capability_key`s.
 */
export interface DedupedCapabilityMap {
  readonly capability_map: CapabilityMap;
  /** One note per key that appeared more than once, ready for `comprehension_notes`. */
  readonly notes: string[];
  /** How many capabilities were dropped as duplicates. */
  readonly removed: number;
}

/**
 * Collapses capabilities sharing a `capability_key` down to the first
 * occurrence, so a map can never carry the same identity twice.
 *
 * This exists because the control plane rejects a duplicate key outright:
 * `backend/internal/runs.validateResultsReferences` answers
 * `invalid input: duplicate capability "<key>"` with a 400, and
 * `internal/scoring.Score` independently returns `apperr.ErrConflict` for the
 * same shape. Neither is wrong. What was wrong is *when* the run found out —
 * at hand-off, after provisioning, testing and the entire budget. Production
 * run `6439d01a` tested 69 capabilities against a live target over ninety
 * minutes, spent $7.35 of its $8.00 ceiling, and had every result discarded by
 * a 400 it could not have recovered from, on a property of the capability map
 * that was already true and already checkable four minutes in.
 *
 * Collapsing rather than failing is deliberate. A duplicate key is a
 * comprehension defect, not a reason to refuse to assess a product: the run
 * still knows what the capability is, it merely listed it twice. Failing here
 * would trade a hand-off that loses everything for a comprehension that loses
 * everything, which is not an improvement.
 *
 * Matching is exact, not the case-insensitive/entry-point identity
 * `reconcileWithCheckpoints` uses. This function must remove exactly what the
 * control plane would reject and nothing more — a broader match here would
 * silently delete a capability the backend would have accepted, and a wrong
 * merge deletes a real assessment.
 */
export function dedupeCapabilityKeys(map: CapabilityMap): DedupedCapabilityMap {
  const seen = new Map<string, number>();
  const kept: Capability[] = [];
  for (const capability of map.capabilities) {
    const key = capability.capability_key;
    const count = seen.get(key);
    if (count === undefined) {
      seen.set(key, 1);
      kept.push(capability);
      continue;
    }
    seen.set(key, count + 1);
  }

  const notes = [...seen.entries()]
    .filter(([, count]) => count > 1)
    .map(
      ([key, count]) =>
        `Comprehension listed the capability "${key}" ${String(count)} times. Only the first was kept — a capability map may not carry the same key twice, and the control plane rejects the whole hand-off if it does.`,
    );

  return {
    capability_map: notes.length === 0 ? map : { ...map, capabilities: kept },
    notes,
    removed: map.capabilities.length - kept.length,
  };
}
