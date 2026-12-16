/**
 * Fetches the keys a project already uses, so comprehension's freshly proposed
 * keys can be resolved against them (ADR 0043).
 *
 * The endpoint is addressed by run id and authorised by the same per-run
 * bearer token the source snapshot uses, so the runner never handles a project
 * id and a token cannot be pointed at another project's vocabulary.
 *
 * Every failure here returns an empty vocabulary rather than throwing. An
 * empty vocabulary resolves nothing, which is precisely the behaviour that
 * shipped before this existed — so a control plane that is unreachable, slow,
 * or serving an unexpected shape costs a run its key stability and nothing
 * else. A run must never fail because its keys could not be made consistent.
 */
import type { VocabularyEntry } from './capability-vocabulary.js';

export interface VocabularyFetchConfig {
  readonly runId: string;
  readonly controlPlaneUrl?: string;
  readonly token?: string;
  readonly fetch?: typeof globalThis.fetch;
  /** Wall-clock budget for the request. The vocabulary is an optimisation; it never delays a run for long. */
  readonly timeoutMs?: number;
}

export interface VocabularyFetchResult {
  readonly vocabulary: readonly VocabularyEntry[];
  /** Why the vocabulary is empty, when it is empty for a reason worth stating on the run. */
  readonly unavailable?: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/** Keeps only entries shaped the way resolution requires; a malformed row is dropped, not fatal. */
function parseEntries(payload: unknown): VocabularyEntry[] {
  if (typeof payload !== 'object' || payload === null) return [];
  const raw = (payload as { capabilities?: unknown }).capabilities;
  if (!Array.isArray(raw)) return [];
  const out: VocabularyEntry[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const { capability_key: key, entry_points: entryPoints } = item as { capability_key?: unknown; entry_points?: unknown };
    if (typeof key !== 'string' || key.trim().length === 0) continue;
    const points = Array.isArray(entryPoints) ? entryPoints.filter((e): e is string => typeof e === 'string' && e.trim().length > 0) : [];
    if (points.length === 0) continue; // An entry with no entry point can never match anything.
    out.push({ capability_key: key, entry_points: points });
  }
  return out;
}

export async function fetchCapabilityVocabulary(config: VocabularyFetchConfig): Promise<VocabularyFetchResult> {
  const base = config.controlPlaneUrl ?? process.env.CONTROL_PLANE_URL;
  const token = config.token ?? process.env.RUNNER_SNAPSHOT_TOKEN;
  if (base === undefined || base.trim().length === 0 || token === undefined || token.trim().length === 0) {
    // Not configured is not a failure: `runner record` and local pipeline runs
    // have no control plane, and their keys are simply never resolved.
    return { vocabulary: [] };
  }
  const endpoint = `${base.trim().replace(/\/$/, '')}/internal/runs/${encodeURIComponent(config.runId)}/capability-vocabulary`;
  const doFetch = config.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await doFetch(endpoint, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
    if (!response.ok) {
      return { vocabulary: [], unavailable: `the control plane answered HTTP ${String(response.status)}` };
    }
    return { vocabulary: parseEntries(await response.json()) };
  } catch (err) {
    return { vocabulary: [], unavailable: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}
