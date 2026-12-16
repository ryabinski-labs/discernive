# ADR 0036: a run attempt is fenced by a number inside the signature

## Status

Accepted.

## Context

ADR 0010 gave a run a lease and a sweeper that requeues it when that lease
expires. What it did not give the run was an *identity* for whoever holds it.

`LeaseExpiresAt` is a deadline, not an owner. `RequeueRun` removes it
outright. So between a requeue and the next claim there is nothing at all in
the record to compare a writer against — and after the next claim, the run
looks exactly as it did before, because a requeued run keeps its `RunID`.

The signed envelope does not help. It binds a write to a *run*, and both the
superseded attempt and the live one are writing to the same run, holding the
same shared secret, signing valid envelopes. Nothing in the transport can tell
them apart, because from the transport's point of view there is nothing to
tell apart.

The concrete failure (issue #191): a dispatcher's pod is being replaced and
keeps executing its run through the termination grace period. The sweeper
requeues the run. A live dispatcher claims it. The old process then posts
`run_completed` with findings from its own partial attempt, and the run goes
terminal on stale data while the real attempt is still executing. The run
record is the product's evidence, so this is a correctness defect in the
evidence, not merely in the scheduling.

Two smaller versions of the same hole were found while fixing it:

- `appendEvent` is unconditional, so a superseded attempt's ordinary events
  land in the timeline and the SSE stream with no check whatsoever.
- The event-ingest `run_started` transition calls `ClaimRun`, whose condition
  is `status = "queued"` — which a requeued run satisfies. A superseded
  attempt could therefore *re-claim* the run it had just lost, and because
  that path sets no lease, `leaseDecision` would never sweep it again. The run
  sits `running` forever.

## Decision

A run carries a monotonic `Attempt`. `ClaimRunForDispatch` increments it when
an attempt begins and `RequeueRun` increments it when one is taken away, so
exactly one number is current at any instant and a spent number never returns.

The dispatcher passes the number it claimed with to the runner as `--attempt`.
The runner carries it in every signed envelope. The control plane rejects any
event or result whose attempt is not the run's current one.

Three things about that decision are load-bearing:

**The number is inside the signature, not beside it.** It is an input to an
authorization decision, and every other such input in the envelope — which
run, when, once — is covered by the HMAC. A trailing unsigned integer that
decides whether a write lands is exactly what a canonical encoding exists to
protect. It is appended as `BE64(attempt)` after `LP(payload)`.

**Zero means unfenced, and is omitted everywhere.** `attempt` is left out of
the JSON body and out of the signing bytes when it is zero, so every envelope
written before the field existed signs to precisely the bytes it always did.
The three golden vectors recorded before this change were regenerated
afterwards and came out byte-for-byte identical; `vector-004-fenced-attempt`
pins the trailing eight bytes on the other side. Had the layout appended
`BE64(0)` unconditionally, every historical vector would have had to be
rewritten — and a rewritten vector proves nothing about what the old one
signed.

**The ingest-path claim does not mint an attempt.** `ClaimRun` is left alone
and a second entry point added, because the two claims mean different things.
`ClaimRun`'s other caller is a runner announcing `run_started` on a run no
dispatcher ever claimed: that is not a new executor taking the run away from
another one, it is the only executor there is — and it was launched without an
`--attempt` to carry, so minting one would fence out the very sender that just
claimed. A run with no dispatcher has no competing writer to arbitrate
between. It stays unfenced, exactly as ADR 0010 already decided for the lease
("such a run is outside this sweeper's scope, not a regression").

## Consequences

- A superseded attempt's events and results are rejected with
  `apperr.ErrConflict` (HTTP 409) and logged with both numbers, rather than
  silently applied. The rejection names the sender's attempt and the current
  one, so the log line says which process lost and to whom.
- 409 is a 4xx, which the runner's event client already treats as a permanent
  failure: the write is dropped and the buffer advances rather than retrying
  against a fence that will never open. Issue #191's third acceptance
  criterion needed no new code — it was already the established behaviour.
- The superseded `run_started` re-claim is closed by the same check, because
  `RequeueRun` spends the attempt on the way out rather than waiting for the
  next claim to mint a new one. Without that, the window between requeue and
  re-claim would still be open, which is the window the stale process is most
  likely to write in.
- `Run` gains one `omitempty` field. Existing items read back as `Attempt: 0`
  — unfenced — a state that drains within one run's lifetime, because every
  dispatcher claim from now on increments. No migration.
- A rolling deploy briefly runs new runners against old API replicas, whose
  verifier does not know the trailing bytes. Those writes fail signature
  verification and the run is swept and retried once the rollout completes.
  This is bounded and self-healing, and it is the same window in which the
  runner deployment is itself being replaced — in-flight runs do not survive a
  deploy either way.
- Fencing arbitrates between competing dispatchers; it is not an
  authentication boundary. A holder of the shared secret can still write as
  any attempt it can name. That is unchanged from before and is what the HMAC
  secret, not this field, exists to control.
