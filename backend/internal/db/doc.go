// Package db is the single-table DynamoDB data layer for the control plane,
// implementing docs/PRD.md §8.5.
//
// # Design
//
// One table holds every entity, distinguished by a PK/SK prefix scheme:
//
//	Entity                  PK                    SK
//	Tenant                  TENANT#<id>           PROFILE
//	User                    TENANT#<id>           USER#<id>
//	User email index        TENANT#<id>           USEREMAIL#<email>
//	Project                 TENANT#<id>           PROJECT#<id>
//	Capability (current)    PROJECT#<id>          CAP#<capability_key>
//	Run                     PROJECT#<id>          RUN#<ts>#<run_id>
//	Run capability result   RUN#<run_id>          CAP#<capability_key>
//	Finding                 PROJECT#<id>          FINDING#<fingerprint>
//	Run event               RUN#<run_id>          EVENT#<seq>
//	Evidence                RUN#<run_id>          EVID#<id>
//	Magic-link token        AUTHTOKEN#<hash>      AUTHTOKEN#<hash>
//	Session                 SESSION#<hash>        SESSION#<hash>
//
// MagicLinkToken and Session are self-keyed by the hash of the opaque
// credential they authenticate, not scoped under a tenant or user
// partition — see docs/adr/0004-auth-token-session-keys.md.
//
// Two global secondary indexes support the two access patterns that a
// PK/SK-only design cannot serve:
//
//   - GSI1 (capability history) — GSI1PK = PROJECT#<id>#CAP#<key>,
//     GSI1SK = <run_ts>. Set on run-capability-result items. A query
//     returns one capability's score trend across runs; see
//     [Client.QueryCapabilityHistory].
//   - GSI2 (run queue/status) — GSI2PK = STATUS#<status>, GSI2SK = <ts>.
//     Set on run items. A query returns the operator's queued/active runs
//     in FIFO order; see [Client.QueryRunQueue].
//
// # Access-pattern-scoped API
//
// Client exposes one method per access pattern (PutTenant, GetProject,
// ListFindingsByProject, QueryCapabilityHistory, ...) rather than a generic
// PutItem/Query passthrough. Callers outside this package never build a
// DynamoDB key, expression or index name themselves — that keeps the key
// scheme centralized here and reversible without hunting call sites.
//
// # Invariant
//
// Per docs/CONVENTIONS.md, no package outside backend/internal/db may import
// an aws-sdk-go package, and no package outside backend/internal/db may call
// DynamoDB directly. This package is the only seam.
package db
