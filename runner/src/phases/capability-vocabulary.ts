/**
 * Resolves the `capability_key` a comprehension run proposed against the keys
 * the project already has, so the same real capability keeps one name across
 * runs.
 *
 * ## Why this exists
 *
 * ADR 0032 gave `capability_key` a fixed form and a canonical verb table, on
 * the premise — stated in ADR 0041 — that the web, API and CLI surfaces "get
 * their identity for free" from a route the product itself declares. The route
 * half of that is true. The key half is not, because nothing connects them:
 * the key is prose the model writes after reading the route.
 *
 * Measured across eleven comprehension runs of one product (1,031
 * capabilities), matching capabilities by normalised entry point — an identity
 * the model had no hand in:
 *
 *   - normalised entry point sets, run-pair Jaccard: mean 0.890
 *   - `capability_key` sets, run-pair Jaccard:       mean 0.252
 *   - of 2,662 entry-point-matched pairs, 1,557 (58.5%) carry different keys
 *
 * The disagreement has no dominant lexical cause (verb 32.6%, both segments
 * 26.6%, noun 22.2%, group 18.4%), and some of it — `log-out`/`logout`,
 * `delete-seat`/`remove-seat` — is already covered by rows in the shipped
 * canonical verb table. More prompt text is not the remedy for a rule the
 * model already has and does not reliably follow.
 *
 * ## What this does about it
 *
 * The model still proposes a key; the proposal stops being the identity. A
 * proposed key is rewritten to an existing project key when, and only when,
 * the two match on normalised entry point *and* verb family, and that match is
 * unique in both directions. Everything else keeps what the model proposed.
 *
 * Deliberately *not* done instead:
 *
 *   - Deriving the whole key from the route. It scores well across runs
 *     (Jaccard 0.252 to 0.747) and is unusable inside one: on this corpus it
 *     collapsed eleven distinct capabilities — create-passkey, delete-seat,
 *     update-prefs and eight more — onto `web:settings:view-settings`, which
 *     is the per-page enumeration ADR 0032's follow-up exists to prevent.
 *   - Matching on name or key similarity. A wrong merge deletes a capability
 *     from the scoring denominator silently, which is strictly worse than an
 *     unstable key; every tie here is resolved by leaving the key alone.
 */
import type { Capability } from '../schemas/index.js';

import { candidateKeysForMapEntry } from './recall/match.js';

/**
 * One capability the project already has, as the control plane knows it.
 * Deliberately narrow: a key and the entry points it was last seen at. Nothing
 * about names, criticality or provenance takes part in resolution.
 */
export interface VocabularyEntry {
  readonly capability_key: string;
  readonly entry_points: readonly string[];
}

/**
 * What `resolveCapabilityKeys` did, for the caller to put on the run. The four
 * outcomes are reported separately because they mean very different things and
 * only one of them is a problem:
 *
 *   - `already`   — the run proposed the key the project already uses. This is
 *                   the outcome the whole change exists to produce, and it is
 *                   deliberately not folded into `unmatched`: a note reading
 *                   "70% had no counterpart" when 40 points of that is exact
 *                   agreement would report success as failure.
 *   - `resolved`  — the proposed key was rewritten onto the project's.
 *   - `ambiguous` — this rule declined to resolve rather than guess.
 *   - `unmatched` — there was genuinely nothing to resolve it to.
 */
export interface ResolveTally {
  readonly total: number;
  readonly already: number;
  readonly resolved: number;
  readonly ambiguous: number;
  readonly unmatched: number;
}

/**
 * The canonical verb families of ADR 0032's table, plus the synonyms that
 * table names as the spellings to avoid. A family is what two runs must agree
 * on before their keys are treated as the same capability — `view-couple` and
 * `get-couple` are one family, `view-couple` and `delete-couple` are not.
 *
 * A verb with no row is its own family, so an unlisted action still resolves
 * against another run that used the same word, and never against a different
 * word. Longest-prefix wins, so `log-in` is not read as the family of `log`.
 */
const VERB_FAMILIES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    create: 'create', add: 'create', new: 'create', submit: 'create', post: 'create',
    view: 'view', get: 'view', read: 'view', show: 'view', fetch: 'view', detail: 'view',
    list: 'list', index: 'list', browse: 'list', 'get-all': 'list',
    search: 'search', filter: 'search', query: 'search', find: 'search',
    update: 'update', edit: 'update', modify: 'update', change: 'update', patch: 'update', set: 'update',
    delete: 'delete', remove: 'delete', destroy: 'delete', archive: 'delete',
    'log-in': 'log-in', login: 'log-in', 'sign-in': 'log-in', 'login-user': 'log-in', authenticate: 'log-in',
    'log-out': 'log-out', logout: 'log-out', 'sign-out': 'log-out', 'logout-user': 'log-out',
    'sign-up': 'sign-up', signup: 'sign-up', register: 'sign-up', 'register-user': 'sign-up', 'create-account': 'sign-up',
    'request-password-reset': 'request-password-reset', 'request-reset': 'request-password-reset', 'forgot-password': 'request-password-reset',
    'reset-password': 'reset-password', 'confirm-password-reset': 'reset-password', 'change-password': 'reset-password',
    'check-health': 'check-health', 'health-check': 'check-health', 'check-status': 'check-health', healthz: 'check-health',
  }),
);

/** The verb families sorted longest-first, so `log-in` is matched before `log`. */
const VERB_PREFIXES: readonly string[] = [...VERB_FAMILIES.keys()].sort((a, b) => b.length - a.length);

/**
 * The family of a key's action segment. `surface:group:verb-noun` — everything
 * after the second colon is the action, so a noun containing a colon cannot
 * shift the split. A key that is not a triple has no family and never resolves.
 */
export function verbFamily(capabilityKey: string): string | undefined {
  const parts = capabilityKey.trim().toLowerCase().split(':');
  if (parts.length < 3) return undefined;
  const action = parts.slice(2).join(':');
  if (action.length === 0) return undefined;
  for (const prefix of VERB_PREFIXES) {
    if (action === prefix || action.startsWith(`${prefix}-`)) {
      return VERB_FAMILIES.get(prefix);
    }
  }
  return action.split('-')[0] ?? action;
}

/** Every (entry point, verb family) token a capability can be recognised by. */
function matchTokens(capabilityKey: string, entryPoints: readonly string[] | undefined): string[] {
  const family = verbFamily(capabilityKey);
  if (family === undefined) return [];
  const tokens = new Set<string>();
  for (const entryPoint of entryPoints ?? []) {
    for (const key of candidateKeysForMapEntry(entryPoint)) {
      tokens.add(`${key} ${family}`);
    }
  }
  return [...tokens];
}

/**
 * Rewrites proposed keys to the project's existing keys where the match is
 * unique, and returns what moved.
 *
 * Uniqueness is required in both directions, and this is the whole safety
 * argument. A proposed capability matching two vocabulary entries is left
 * alone — the alternative is picking one, which merges two capabilities that
 * the project distinguishes. A vocabulary entry matched by two proposed
 * capabilities is left alone for both — the alternative collapses two
 * capabilities this run distinguishes. Either merge silently shrinks the
 * scoring denominator; an unresolved key only leaves today's instability in
 * place, so every ambiguity resolves that way.
 */
export function resolveCapabilityKeys(
  capabilities: readonly Capability[],
  vocabulary: readonly VocabularyEntry[],
): { readonly capabilities: readonly Capability[]; readonly tally: ResolveTally } {
  if (capabilities.length === 0 || vocabulary.length === 0) {
    return {
      capabilities: [...capabilities],
      tally: { total: capabilities.length, already: 0, resolved: 0, ambiguous: 0, unmatched: capabilities.length },
    };
  }
  const existing = new Set(vocabulary.map((entry) => entry.capability_key));

  // token -> the vocabulary keys carrying it. A token claimed by more than one
  // existing key cannot identify either of them.
  const byToken = new Map<string, Set<string>>();
  for (const entry of vocabulary) {
    for (const token of matchTokens(entry.capability_key, entry.entry_points)) {
      const keys = byToken.get(token) ?? new Set<string>();
      keys.add(entry.capability_key);
      byToken.set(token, keys);
    }
  }

  // A key this run already proposes is not available as a rewrite target:
  // moving a second capability onto it would produce the duplicate key
  // `dedupeCapabilityKeys` has just finished removing.
  const proposed = new Set(capabilities.map((c) => c.capability_key));

  const candidates = capabilities.map((capability) => {
    const matched = new Set<string>();
    for (const token of matchTokens(capability.capability_key, capability.entry_points)) {
      for (const key of byToken.get(token) ?? []) matched.add(key);
    }
    matched.delete(capability.capability_key);
    return matched;
  });

  // Second direction: count how many of this run's capabilities want each key.
  const claimants = new Map<string, number>();
  for (const matched of candidates) {
    if (matched.size !== 1) continue;
    const [key] = [...matched];
    if (key === undefined) continue;
    claimants.set(key, (claimants.get(key) ?? 0) + 1);
  }

  let already = 0;
  let resolved = 0;
  let ambiguous = 0;
  let unmatched = 0;
  const out = capabilities.map((capability, i) => {
    // A key the project already has is already the project's name for this
    // capability. It is never a rewrite candidate, whatever else shares its
    // route and verb family — moving it would rename a capability onto a
    // sibling that happens to sit on the same route.
    if (existing.has(capability.capability_key)) {
      already += 1;
      return capability;
    }
    const matched = candidates[i] ?? new Set<string>();
    if (matched.size === 0) {
      unmatched += 1;
      return capability;
    }
    if (matched.size > 1) {
      ambiguous += 1;
      return capability;
    }
    const [target] = [...matched];
    if (target === undefined || proposed.has(target) || (claimants.get(target) ?? 0) > 1) {
      ambiguous += 1;
      return capability;
    }
    resolved += 1;
    // The proposed key becomes an alias, so a key already written into a log
    // line, an older report or someone's notes still resolves to this entry.
    const aliases = [...new Set([...(capability.aliases ?? []), capability.capability_key])];
    return { ...capability, capability_key: target, aliases };
  });

  return { capabilities: out, tally: { total: capabilities.length, already, resolved, ambiguous, unmatched } };
}

/**
 * The note a run carries when resolution moved anything, so a key that differs
 * between the model's own narration and the stored map has a stated reason.
 * Empty when nothing moved.
 */
export function resolveNote(tally: ResolveTally): string {
  if (tally.resolved === 0) return '';
  return (
    `${String(tally.resolved)} of ${String(tally.total)} capability key(s) were resolved to the name this project ` +
    `already uses for the same capability; the key comprehension proposed is kept as an alias. ` +
    `${String(tally.already)} already carried the project's name, ` +
    `${String(tally.ambiguous)} matched more than one existing capability and were left as proposed, ` +
    `and ${String(tally.unmatched)} had no counterpart in the project's vocabulary.`
  );
}
