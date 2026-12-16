/**
 * Barrel for the frontend's API surface: the single fetch client (see
 * client.ts) plus the wire types generated from runner/src/schemas (see
 * docs/CONVENTIONS.md — "TypeScript interfaces are generated from the same
 * JSON Schemas, never hand-typed"). Pages and composables import
 * request/response shapes from here instead of hand-typing them.
 *
 * types.gen.ts is produced by `make generate` (runner/scripts/generate.ts)
 * and must never be hand-edited.
 */
export { api, ApiError } from './client'
export type { ApiRequestOptions, ApiErrorBody, HttpMethod } from './client'
export type {
  CapabilityMap,
  Capability,
  DimensionResult,
  Finding,
  Location,
  EvidenceItem,
  Recommendation,
} from './types.gen'
