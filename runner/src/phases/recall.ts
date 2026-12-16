/**
 * Phase 1.8 entrypoint — independent recall estimation (PRD §6.4.1, FR-1.8).
 * Re-exports `./recall/index.js` so callers `import { runRecallPhase } from
 * '../phases/recall.js'` the same way `comprehension.ts` sits alongside it
 * as a single-file phase entrypoint, while the five enumeration sources
 * plus matching/dedup logic live under `./recall/` (mirroring
 * `repo/index.ts` barrelling `repo/local-path.ts`, `repo/shallow-clone.ts`,
 * etc.). See `./recall/index.ts` for the module doc.
 */
export * from './recall/index.js';
