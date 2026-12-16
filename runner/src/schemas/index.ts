/**
 * Barrel for the runner's schema surface. The JSON Schemas themselves are
 * loaded and validated directly in schemas.test.ts; this module re-exports
 * the TypeScript interfaces generated from them (see docs/CONVENTIONS.md —
 * "TypeScript interfaces are generated from the same JSON Schemas, never
 * hand-typed") so phases/, transport/ and record/ code can import wire
 * shapes from here instead of hand-typing them.
 *
 * types.gen.ts is produced by `make generate` (runner/scripts/generate.ts)
 * and must never be hand-edited.
 */
export type {
  CapabilityMap,
  Capability,
  DimensionResult,
  Finding,
  Location,
  EvidenceItem,
  Recommendation,
  HandoffResult,
} from './types.gen.js';
