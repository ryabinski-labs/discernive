// Tests for the join between a finding's cited evidence and the call the
// runner actually performed to capture it.
//
// A finding's ReproductionSteps is written by the model: it is the model's own
// account of what it did, and until this join existed nothing held a record
// that account could be read against — the same asymmetry docs/adr/0025 closed
// for Confidence, one layer down. runner/src/evidence/recorder.ts records the
// call at the point it is made, internal/runs.persistEvidence stores it, and
// this package stamps it onto the served evidence item the way it already
// stamps Retrievable.
//
// The two answers that matter here are "this is what the run sent" and "this
// run did not record it". There is deliberately no third state: unlike
// retrievability, nothing is claimed to the reader either way, so an absent
// call renders as nothing rather than as a denial.
package reports_test

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/reports"
)

// seedFindingWithEvidence sets up the one shape every test here needs: a
// completed run with one scored finding citing one artifact.
func seedFindingWithEvidence(t *testing.T, stack *testStack, tenantID string) (runID, fingerprint string) {
	t.Helper()

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{ScoringStrategy: "step@1"})
	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)

	fingerprint = "fp-" + randHex(t)
	stack.putFinding(t, projectID, fingerprint, capKey, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)
	stack.putDimensionResults(t, runID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "exercised", FindingFingerprints: []string{fingerprint}},
	})
	return runID, fingerprint
}

func TestListFindings_ServesTheCallTheRunRecorded(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	runID, fp := seedFindingWithEvidence(t, stack, tenantID)

	authenticated := true
	stack.putEvidenceWithCall(t, runID, evidenceRef(fp), &db.EvidenceCall{
		Method:        "POST",
		Path:          "/api/auth/logout",
		Status:        204,
		Authenticated: &authenticated,
	})

	result, err := stack.svc.ListFindings(context.Background(), tenantID, runID, reports.FindingsFilter{})
	require.NoError(t, err)
	require.Len(t, result.Scored, 1)
	require.Len(t, result.Scored[0].Evidence, 1)

	got := result.Scored[0].Evidence[0].Call
	require.NotNil(t, got, "the run recorded this call, so the reader is shown it")
	require.Equal(t, "POST", got.Method)
	require.Equal(t, "/api/auth/logout", got.Path)
	require.Equal(t, 204, got.Status)
	require.NotNil(t, got.Authenticated)
	require.True(t, *got.Authenticated)
}

// The common case for every run captured before this field existed. Nothing
// is claimed, and in particular the reader is not told the call was
// unauthenticated when the truth is that nobody recorded it.
func TestListFindings_LeavesTheCallNilWhenTheRunNeverRecordedOne(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	runID, fp := seedFindingWithEvidence(t, stack, tenantID)

	stack.putEvidence(t, runID, evidenceRef(fp))

	result, err := stack.svc.ListFindings(context.Background(), tenantID, runID, reports.FindingsFilter{})
	require.NoError(t, err)
	require.Len(t, result.Scored, 1)
	require.Nil(t, result.Scored[0].Evidence[0].Call)
	// The artifact is perfectly retrievable — the missing call is a separate
	// fact from a missing artifact, and neither implies the other.
	require.NotNil(t, result.Scored[0].Evidence[0].Retrievable)
	require.True(t, *result.Scored[0].Evidence[0].Retrievable)
}

// An unauthenticated call is a real recorded fact and must survive the round
// trip as false, not vanish into "not recorded". This is the distinction that
// makes an auth finding reproducible: a 401 an anonymous caller saw is a
// different claim from a 401 a session failed to satisfy.
func TestListFindings_DistinguishesAnAnonymousCallFromAnUnrecordedOne(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	runID, fp := seedFindingWithEvidence(t, stack, tenantID)

	anonymous := false
	stack.putEvidenceWithCall(t, runID, evidenceRef(fp), &db.EvidenceCall{
		Method:        "GET",
		Path:          "/api/profile",
		Status:        200,
		Authenticated: &anonymous,
	})

	result, err := stack.svc.ListFindings(context.Background(), tenantID, runID, reports.FindingsFilter{})
	require.NoError(t, err)

	got := result.Scored[0].Evidence[0].Call
	require.NotNil(t, got)
	require.NotNil(t, got.Authenticated, "false must not collapse into absent on the way through DynamoDB")
	require.False(t, *got.Authenticated)
}

// A screenshot has a path and nothing else. The zero Method and Status are
// meaningful absences, not an incomplete record, and must not be rendered as
// a call to "" returning 0.
func TestListFindings_ServesAPathOnlyCallForARenderedPage(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	runID, fp := seedFindingWithEvidence(t, stack, tenantID)

	stack.putEvidenceWithCall(t, runID, evidenceRef(fp), &db.EvidenceCall{Path: "/checkout"})

	result, err := stack.svc.ListFindings(context.Background(), tenantID, runID, reports.FindingsFilter{})
	require.NoError(t, err)

	got := result.Scored[0].Evidence[0].Call
	require.NotNil(t, got)
	require.Equal(t, "/checkout", got.Path)
	require.Empty(t, got.Method)
	require.Zero(t, got.Status)
	require.Nil(t, got.Authenticated)
}

// The join is by evidence id, so a run that recorded a call for a *different*
// artifact must not lend it to this finding. Answering from the run's evidence
// as a whole rather than per-id would attribute one finding's call to another.
func TestListFindings_DoesNotLendAnotherArtifactsCall(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	runID, fp := seedFindingWithEvidence(t, stack, tenantID)

	stack.putEvidence(t, runID, evidenceRef(fp))
	stack.putEvidenceWithCall(t, runID, "evidence-unrelated", &db.EvidenceCall{Method: "GET", Path: "/api/other", Status: 200})

	result, err := stack.svc.ListFindings(context.Background(), tenantID, runID, reports.FindingsFilter{})
	require.NoError(t, err)
	require.Nil(t, result.Scored[0].Evidence[0].Call)
}

// #340. A live screenshot came back with no call while the captures either
// side of it kept theirs, and nothing said why — so it read as an artifact
// that never named an action rather than one whose attribution the recorder
// deliberately withdrew because two actions produced identical pixels. Both
// still render no call; only one of them has something to explain.
func TestListFindings_SaysWhenTheRunWithdrewACall(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	runID, fp := seedFindingWithEvidence(t, stack, tenantID)

	stack.putWithdrawnEvidence(t, runID, evidenceRef(fp))

	result, err := stack.svc.ListFindings(context.Background(), tenantID, runID, reports.FindingsFilter{})
	require.NoError(t, err)
	require.Len(t, result.Scored, 1)

	item := result.Scored[0].Evidence[0]
	require.Nil(t, item.Call, "a withdrawn call is still no call to show")
	require.True(t, item.CallWithdrawn, "but the reader is told the run had one and took it back")
}

// The other half of the same distinction, and the one that must stay quiet:
// an artifact that never named a call has withdrawn nothing, and stamping
// every ordinary row with a false would read as a finding of its own.
func TestListFindings_ClaimsNoWithdrawalForAnArtifactThatNeverNamedACall(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	runID, fp := seedFindingWithEvidence(t, stack, tenantID)

	stack.putEvidence(t, runID, evidenceRef(fp))

	result, err := stack.svc.ListFindings(context.Background(), tenantID, runID, reports.FindingsFilter{})
	require.NoError(t, err)

	item := result.Scored[0].Evidence[0]
	require.Nil(t, item.Call)
	require.False(t, item.CallWithdrawn)
}
