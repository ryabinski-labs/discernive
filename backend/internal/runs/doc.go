// Package runs is the service layer behind backend/internal/routes/runs.go:
// enqueueing a run, resolving/cancelling it, and ingesting the signed events
// the TypeScript runner sidecar posts back over internal/transport (PRD
// §8.2, "signed job / event ingest").
//
// # Run lifecycle
//
// A run's status is queued -> running -> completed|failed, with cancelled
// reachable from either queued or running. Every transition is applied by a
// conditional DynamoDB write in internal/db (see ClaimRun/CompleteRun/
// FailRun/CancelRun); any attempt outside that graph — e.g. two
// "run_started" events for the same run, or cancelling an already-completed
// run — surfaces as apperr.ErrConflict, which internal/routes maps to HTTP
// 409.
//
// # Event ingest and the SSE timeline
//
// POST /internal/runs/{id}/events carries a transport.Envelope; Service
// verifies it (rejecting anything unsigned, badly signed, replayed, or
// addressed to the wrong run — all as apperr.ErrUnauthorized, HTTP 401,
// before touching storage) and then strictly decodes its payload — an
// unrecognised field (e.g. a raw SDKMessage tool-call dump instead of the
// {event_type, phase, message} shape this endpoint accepts) is rejected as
// apperr.ErrInvalidInput, HTTP 400.
//
// Three event types double as status transitions ("run_started",
// "run_completed", "run_failed"); every other event type is informational
// and only accepted while the run is "running". Every accepted event is
// persisted (internal/db.PutRunEvent, with a server-assigned, atomically
// allocated, gapless-per-run sequence number) and immediately fanned out to
// every subscriber of that run's SSE stream via Hub — see hub.go's doc
// comment for why that fan-out is in-process rather than the Steada/Redis
// shape PRD §8.2 names for a multi-replica deployment.
package runs
