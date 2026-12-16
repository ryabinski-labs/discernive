# ADR 0003 — MustRedactBeforeWrite panics on a surviving known secret

**Status:** Accepted
**Date:** 2026-08-05

## Context

`docs/CONVENTIONS.md` invariant 8 requires secrets to be redacted before anything
is persisted (logs, transcripts, evidence, reports), and the same doc's Error
handling section says handlers never panic. `backend/internal/redact.Redact`
scrubs known secret shapes and literal known-secret values from a blob;
`MustRedactBeforeWrite` wraps it and is the function the log handler and the
`internal/db` evidence writer actually call.

## Decision

`MustRedactBeforeWrite` redacts, then re-scans its own output for every literal
value in `knownSecrets`. If one survived — meaning the pattern set had a gap for
this particular blob — it panics rather than returning an error a caller could
ignore or a zero-value a caller could silently persist.

This is a narrow, deliberate exception to "handlers never panic": invariant 8 is
absolute, and refusing to write is safer than persisting a secret. The blast
radius is bounded — `net/http` recovers a panic per request/connection, so this
does not take the process down; a run's log line or evidence write is dropped,
not the whole run.

## Consequences

- Any call site using `MustRedactBeforeWrite` on the request path should assume a
  panic is possible in the (expected-never) gap case, exactly as it already
  tolerates any other unexpected panic recovered by `net/http`.
- `Redact` itself never panics — it's `MustRedactBeforeWrite`'s job to enforce the
  invariant, so callers that only need best-effort scrubbing (not a
  before-persistence gate) can call `Redact` directly.
- If a future gap is found, the fix is always to widen `patterns` (or
  `redactKnownSecrets`) in `backend/internal/redact`, never to relax this
  assertion.

## Alternatives considered

- **Return an error instead of panicking.** Rejected: an error is trivially
  ignorable by a future call site (`_ = MustRedactBeforeWrite(...)` or a dropped
  `if err != nil`), which is exactly the failure mode this function exists to
  prevent.
- **Log-and-continue on a surviving secret.** Rejected: that persists the secret
  anyway, on the (safe) assumption that a warning will be read in time. It won't
  be — the whole point of invariant 8 is that no persisted secret is ever
  acceptable.
