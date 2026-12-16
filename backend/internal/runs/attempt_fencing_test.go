package runs

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// signedIngestRequestForAttempt is signedIngestRequest with an explicit
// fencing attempt on the envelope — what a runner launched with --attempt
// sends. Attempt 0 reproduces a sender that predates the fence.
func signedIngestRequestForAttempt(
	t *testing.T,
	tp transport.Transport,
	runID string,
	attempt int64,
	payload any,
) (body []byte, signature, timestamp string) {
	t.Helper()
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)

	env := transport.Envelope{
		Version:  transport.Version,
		RunID:    envelopeRunID(runID),
		IssuedAt: time.Now().Unix(),
		Nonce:    uniqueID(t, "nonce"),
		Payload:  payloadJSON,
		Attempt:  attempt,
	}
	sig, ts, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)

	envJSON, err := json.Marshal(env)
	require.NoError(t, err)
	return envJSON, sig, ts
}

// dispatchedRun enqueues a run and claims it the way internal/dispatch does,
// returning the run and the attempt the claiming dispatcher would hand its
// runner as --attempt.
func dispatchedRun(t *testing.T, svc *Service, c *db.Client) (db.Run, int64) {
	t.Helper()
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	claimed, err := c.ClaimRunForDispatch(ctx, run.ProjectID, run.EnqueuedAt, run.RunID)
	require.NoError(t, err)
	require.Positive(t, claimed.Attempt, "a dispatcher claim must mint a fencing attempt")
	return claimed, claimed.Attempt
}

func TestClaimForDispatch_MintsAMonotonicAttemptAcrossRequeues(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	first, err := c.ClaimRunForDispatch(ctx, run.ProjectID, run.EnqueuedAt, run.RunID)
	require.NoError(t, err)
	require.Equal(t, int64(1), first.Attempt)

	// Requeue (what the sweeper does on lease expiry) and claim again. The
	// number must never repeat or go backwards: a superseded runner's
	// attempt coming back around would start verifying again.
	lease := "2026-08-01T00:00:00Z"
	_, err = c.HeartbeatRun(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, lease, run.Attempt)
	require.NoError(t, err)
	requeued, err := c.RequeueRun(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, lease)
	require.NoError(t, err)
	require.Greater(t, requeued.Attempt, first.Attempt,
		"a requeue spends the attempt on the way out, closing the window before the next claim")

	second, err := c.ClaimRunForDispatch(ctx, run.ProjectID, run.EnqueuedAt, run.RunID)
	require.NoError(t, err)
	require.Greater(t, second.Attempt, requeued.Attempt)
}

func TestIngestEvent_RejectsASupersededAttempt(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	run, attempt := dispatchedRun(t, svc, c)

	// The live attempt writes fine.
	body, sig, ts := signedIngestRequestForAttempt(t, tp, run.RunID, attempt, ingestPayload{
		EventType: "phase_completed", Message: "comprehension done",
	})
	_, err := svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	// The superseded one does not. It holds a real secret and signs a valid
	// envelope — the only thing wrong with it is that it no longer holds
	// the run, which is precisely what nothing could detect before.
	stale, staleSig, staleTs := signedIngestRequestForAttempt(t, tp, run.RunID, attempt-1, ingestPayload{
		EventType: "phase_completed", Message: "comprehension done (stale attempt)",
	})
	_, err = svc.IngestEvent(ctx, run.RunID, stale, staleSig, staleTs)
	require.ErrorIs(t, err, apperr.ErrConflict)
	require.ErrorContains(t, err, "no longer holds the run")
}

func TestIngestEvent_RejectionLeavesNothingInTheTimeline(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	run, attempt := dispatchedRun(t, svc, c)

	before, err := svc.ListEventsSince(ctx, testTenantID, run.RunID, 0)
	require.NoError(t, err)

	stale, sig, ts := signedIngestRequestForAttempt(t, tp, run.RunID, attempt+7, ingestPayload{
		EventType: "phase_completed", Message: "from an attempt that never held this run",
	})
	_, err = svc.IngestEvent(ctx, run.RunID, stale, sig, ts)
	require.ErrorIs(t, err, apperr.ErrConflict)

	after, err := svc.ListEventsSince(ctx, testTenantID, run.RunID, 0)
	require.NoError(t, err)
	require.Len(t, after, len(before),
		"a fenced-out event must not reach the timeline; appendEvent is otherwise unconditional")
}

func TestIngestEvent_StaleRunStartedCannotReclaimARequeuedRun(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	run, attempt := dispatchedRun(t, svc, c)

	// The sweeper requeues the run: status goes back to "queued" and the
	// lease is removed. This is the window the fence has to cover — the
	// run is claimable again and the superseded attempt is still alive.
	_, err := c.HeartbeatRun(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, "2026-08-01T00:00:00Z", run.Attempt)
	require.NoError(t, err)
	requeued, err := c.RequeueRun(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, "2026-08-01T00:00:00Z")
	require.NoError(t, err)
	require.Equal(t, db.RunStatusQueued, requeued.Status)

	// The superseded attempt announces run_started. Without the fence this
	// passes ClaimRun's `status = "queued"` condition and re-claims the run
	// it just lost — with no lease, so no sweeper will ever reclaim it.
	body, sig, ts := signedIngestRequestForAttempt(t, tp, run.RunID, attempt, ingestPayload{
		EventType: EventRunStarted, Message: "starting (superseded attempt)",
	})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.ErrorIs(t, err, apperr.ErrConflict)

	after, err := c.GetRunByID(ctx, run.RunID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusQueued, after.Status,
		"the run must stay claimable by a live dispatcher, not be re-claimed by the attempt that lost it")
}

func TestIngestResults_RejectsASupersededAttempt(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	run, attempt := dispatchedRun(t, svc, c)

	capKey := "cap-1"
	payload := resultsPayloadMap(run.RunID,
		[]models.Capability{resultsTestCapability(capKey)},
		[]models.DimensionResult{resultsTestDimension(capKey, 4)},
		nil, nil)

	body, sig, ts := signedIngestRequestForAttempt(t, tp, run.RunID, attempt-1, payload)
	_, err := svc.IngestResults(ctx, run.RunID, body, sig, ts)
	require.ErrorIs(t, err, apperr.ErrConflict)

	after, err := c.GetRunByID(ctx, run.RunID)
	require.NoError(t, err)
	require.NotEqual(t, db.RunStatusCompleted, after.Status,
		"a superseded attempt must not be able to mark the run terminal on its own partial results")
}

func TestIngestEvent_AnUnfencedRunStillAcceptsAnUnfencedWriter(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	// No dispatcher claim: this is a run whose only executor announces
	// itself, and a run claimed before the fence existed. Attempt stays 0 on
	// both sides and every write is accepted, exactly as before — the
	// compatibility this whole design turns on.
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{
		EventType: EventRunStarted, Message: "starting",
	})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	next, nextSig, nextTs := signedIngestRequest(t, tp, run.RunID, ingestPayload{
		EventType: "phase_completed", Message: "still the same writer",
	})
	_, err = svc.IngestEvent(ctx, run.RunID, next, nextSig, nextTs)
	require.NoError(t, err, "claiming through event ingest must not fence out the sender that just claimed")
}

// The sharpest version of the defect: `run_failed` from a superseded attempt
// used to fail the *live* attempt's run, and recordFailureBudget wrote that
// attempt's spend onto it on the way past. The fence sits ahead of both.
func TestIngestEvent_ASupersededAttemptCannotFailTheLiveRun(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	run, attempt := dispatchedRun(t, svc, c)

	spent, max := 4.25, 25.0
	body, sig, ts := signedIngestRequestForAttempt(t, tp, run.RunID, attempt-1, ingestPayload{
		EventType:      "run_failed",
		Message:        "the superseded attempt gave up",
		BudgetSpentUsd: &spent,
		BudgetMaxUsd:   &max,
	})
	_, err := svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.ErrorIs(t, err, apperr.ErrConflict)

	after, err := c.GetRunByID(ctx, run.RunID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusRunning, after.Status,
		"the live attempt is still executing; a process that lost the run must not be able to end it")
	require.Zero(t, after.BudgetSpentUsd,
		"nor write its own spend onto the run it lost")
}
