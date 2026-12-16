# ADR 0004 — Magic-link tokens and sessions are self-keyed by credential hash

**Status:** Accepted
**Date:** 2026-08-06

## Context

`docs/PRD.md` §8.5 defines `User` as `PK = TENANT#<id>`, `SK = USER#<id>` but
does not give magic-link tokens or sessions an entity row of their own. Both
need exactly one access pattern: "does this exact opaque credential the
caller just presented correspond to a live, unused, unexpired grant" — never
"list a user's tokens" or "list a user's sessions" (there is no such screen
in this milestone, and nothing in the PRD's API surface needs one).

Login also needs "does a user with this email already exist" without a scan
or a third GSI, to keep magic-link issuance idempotent and to key it before a
user id is known.

## Decision

1. **`USEREMAIL#<normalized email>`** is a second item written in the same
   `TENANT#<id>` partition as the `User` item it resolves to, carrying only
   `user_id`. `CreateUser` writes both items in one `TransactWriteItems`
   call, each conditioned on not already existing, so the user row and its
   email index can never disagree about whether the email is taken.
   `GetUserByEmail` is then a plain `GetItem` on this index followed by a
   plain `GetItem` on the user it points at — two point reads, no query, no
   GSI.

2. **`MagicLinkToken`** and **`Session`** are each keyed
   `PK = SK = <PREFIX>#<sha256 of the raw credential>`, not scoped under a
   tenant or user partition. The raw credential (32 random bytes, handed to
   the caller once) is the only thing that can ever look one up — a caller
   who does not already hold it cannot enumerate, list, or guess the key of
   another user's token or session, because the key itself *is* the secret's
   hash. Putting them under `TENANT#<id>` or `USER#<id>` instead would add a
   partition scan surface for zero benefit: nothing in this milestone reads
   "list this user's sessions."

3. Both items store only the **hash** of the credential (`token_hash`), never
   the raw value — `backend/internal/auth.hashToken` (SHA-256, hex-encoded).
   A backup, a DynamoDB console session, or a leaked table export therefore
   never yields a value that can complete a login or authenticate a request.

4. Single-use and TTL enforcement is one atomic `ConsumeMagicLinkToken`
   conditional `UpdateItem`: `attribute_exists(PK) AND
   attribute_not_exists(used_at) AND expires_at > :now`, all three evaluated
   and applied server-side in one round trip. Two concurrent verify
   requests for the same token can never both succeed — DynamoDB's
   conditional write is atomic, the same guarantee `internal/db.ClaimRun`
   already relies on for run-status transitions. `expires_at` is also the
   table's TTL attribute name (matching `RunEvent.ExpiresAt`'s convention),
   but this package never relies on DynamoDB TTL for correctness: TTL
   deletion is background and can lag by hours, so the `expires_at > :now`
   condition — checked against the caller's own clock at the moment of the
   request — is what actually enforces expiry. TTL is only ever a
   storage-cost cleanup, applied on top.

## Consequences

- `backend/internal/db` gains no query method for "list tokens/sessions for
  a user" — if a future milestone needs "sign out everywhere" or "active
  sessions" UI, that is a new access pattern (and likely a new GSI or a
  `USER#<id>` scoped item), not a retrofit of this key scheme.
- Every lookup this ADR describes is a single-digit-millisecond point read
  or a two-item transaction — no query, no scan, no GSI, regardless of
  table size.
- This task's scope is explicitly single-tenant (`docs/PRD.md` M1): every
  `User`, `MagicLinkToken` and `Session` this process writes carries
  whatever `tenant_id` `internal/auth.Service` was constructed with
  (`cmd/api` names it once via `AUTH_TENANT_ID`, default `"default"`).
  Multi-tenant login (resolving *which* tenant a request is for before an
  email lookup) is out of scope here and does not change this key scheme —
  it changes how `internal/auth.Service.tenantID` is supplied per request.

## Alternatives considered

- **Scope tokens/sessions under `USER#<id>`** (`PK = USER#<id>`,
  `SK = AUTHTOKEN#<hash>` / `SESSION#<hash>`). Rejected for this milestone:
  it would require knowing the user id *before* the lookup, but the only
  thing verify/session-middleware ever has is the raw credential — they'd
  need a GSI on the hash anyway, which is exactly what self-keying gives for
  free without a GSI.
- **A GSI keyed on `token_hash`.** Rejected: adds an index (and its
  eventual-consistency window) to serve a lookup a self-keyed item already
  serves as a strongly consistent point read.
