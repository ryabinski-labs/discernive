// Tests for the gap between "the runner captured this" and "the control
// plane can serve it".
//
// `captured` is written by the runner at hand-off: the cited ref names an
// artifact its own recorder holds. Persisting those bytes happens later and
// somewhere else — internal/runs.persistEvidence omits an artifact rather
// than failing the run when no bucket is configured, when the body does not
// hash to its own id, or when the object store errors. Nothing joined the
// two, so a finding could show "Captured" over an artifact nobody could
// open, and the reader who clicked through got a 404 from a badge that had
// promised evidence.
//
// Every test here is about that join, and the three answers it can give.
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

// evidenceRef mirrors putFinding's ref convention, so a test can say which
// artifact it is storing without restating the format.
func evidenceRef(fingerprint string) string { return "evidence-" + fingerprint }

// The affirmative case: the pointer exists, so the artifact is servable and
// the finding says so.
func TestListFindings_MarksEvidenceRetrievableWhenTheRunStoredIt(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{ScoringStrategy: "step@1"})
	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)

	fp := "fp-" + randHex(t)
	stack.putFinding(t, projectID, fp, capKey, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)
	stack.putDimensionResults(t, runID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "exercised", FindingFingerprints: []string{fp}},
	})
	stack.putEvidence(t, runID, evidenceRef(fp))

	result, err := stack.svc.ListFindings(context.Background(), tenantID, runID, reports.FindingsFilter{})
	require.NoError(t, err)
	require.Len(t, result.Scored, 1)
	require.Len(t, result.Scored[0].Evidence, 1)

	got := result.Scored[0].Evidence[0]
	require.Equal(t, evidenceRef(fp), got.Ref)
	require.NotNil(t, got.Retrievable, "a run was supplied, so this question has an answer")
	require.True(t, *got.Retrievable)
}

// The case the whole change exists for. The finding is intact and its ref is
// perfectly well-formed; those particular bytes simply were never persisted,
// which is a normal outcome (no bucket configured, or the store errored) and
// one only the control plane can report.
//
// The run deliberately stores a *different* artifact. internal/runs.
// persistEvidence drops artifacts one at a time — a single failed PUT skips
// that item and moves on — so "this run stored nothing" and "this run did
// not store this" are different situations, and only the second is the
// common one. Answering from the run's total would call this retrievable.
func TestListFindings_MarksEvidenceNotRetrievableWhenThatArtifactWasNotStored(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{ScoringStrategy: "step@1"})
	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)

	fp := "fp-" + randHex(t)
	stack.putFinding(t, projectID, fp, capKey, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)
	stack.putDimensionResults(t, runID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "exercised", FindingFingerprints: []string{fp}},
	})
	// The run's other artifacts landed; this finding's did not.
	stack.putEvidence(t, runID, "evidence-some-other-artifact-entirely")

	result, err := stack.svc.ListFindings(context.Background(), tenantID, runID, reports.FindingsFilter{})
	require.NoError(t, err)
	require.Len(t, result.Scored, 1)
	require.Len(t, result.Scored[0].Evidence, 1)

	got := result.Scored[0].Evidence[0]
	require.NotNil(t, got.Retrievable, "the run is known, so 'no' is an answer, not an absence")
	require.False(t, *got.Retrievable)
}

// GET /findings/{id} without run_id. A finding is keyed by (project,
// fingerprint) and the same defect found by three runs is one record, so
// there is no run on it to read. Guessing one would be inventing the answer.
func TestGetFinding_LeavesRetrievableUnsetWithoutARun(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{ScoringStrategy: "step@1"})
	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)

	fp := "fp-" + randHex(t)
	stack.putFinding(t, projectID, fp, capKey, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)
	// Stored under the run — so an implementation that quietly searched every
	// run, or the most recent one, would answer true here and fail this test.
	stack.putEvidence(t, runID, evidenceRef(fp))

	found, err := stack.svc.GetFinding(context.Background(), tenantID, reports.FindingID(projectID, fp), "")
	require.NoError(t, err)
	require.Len(t, found.Evidence, 1)
	require.Nil(t, found.Evidence[0].Retrievable, "no run was named, so there is nothing to say")
}

// The same finding, the same id, with the run supplied. This is the path
// FindingDetailPage takes when it was reached from a run's findings list.
func TestGetFinding_AnswersRetrievableWhenGivenTheRun(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{ScoringStrategy: "step@1"})
	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)

	fp := "fp-" + randHex(t)
	stack.putFinding(t, projectID, fp, capKey, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)
	stack.putEvidence(t, runID, evidenceRef(fp))

	found, err := stack.svc.GetFinding(context.Background(), tenantID, reports.FindingID(projectID, fp), runID)
	require.NoError(t, err)
	require.Len(t, found.Evidence, 1)
	require.NotNil(t, found.Evidence[0].Retrievable)
	require.True(t, *found.Evidence[0].Retrievable)
}

// Retrievability is per run, which is the reason it could not simply be
// stamped onto the stored finding: the same finding is retrievable from the
// run that stored its artifact and not from one that did not, and a field on
// the shared record could only hold one of those answers.
func TestGetFinding_RetrievabilityIsPerRunNotPerFinding(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	capturingRun, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{ScoringStrategy: "step@1"})
	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)

	fp := "fp-" + randHex(t)
	stack.putFinding(t, projectID, fp, capKey, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)
	stack.putEvidence(t, capturingRun, evidenceRef(fp))

	// A later run over the same project reports the same defect — one stored
	// finding, two runs — but never stored the artifact itself.
	otherRun := stack.seedCompletedRunForProject(t, tenantID, projectID, time.Now().Add(time.Hour), db.Run{ScoringStrategy: "step@1"})

	id := reports.FindingID(projectID, fp)

	fromCapturing, err := stack.svc.GetFinding(context.Background(), tenantID, id, capturingRun)
	require.NoError(t, err)
	require.True(t, *fromCapturing.Evidence[0].Retrievable)

	fromOther, err := stack.svc.GetFinding(context.Background(), tenantID, id, otherRun)
	require.NoError(t, err)
	require.False(t, *fromOther.Evidence[0].Retrievable,
		"the artifact exists, but not under this run — which is exactly what the reader needs told")
}

// A run id belonging to somebody else must not become a read primitive.
// storedEvidenceFor goes through runs.Service.ListEvidence, which resolves
// the run under the caller's tenant first, so a foreign run is indisti-
// nguishable from a missing one: the answer degrades to "cannot say", never
// to a fact about another tenant's storage.
func TestGetFinding_ForeignRunIDDisclosesNothing(t *testing.T) {
	stack := newTestStack(t)
	ownerTenant := "tenant-owner-" + randHex(t)
	otherTenant := "tenant-other-" + randHex(t)

	ownerRun, ownerProject := stack.seedCompletedRun(t, ownerTenant, time.Now(), db.Run{ScoringStrategy: "step@1"})
	capKey := "cap-" + randHex(t)
	stack.putCapability(t, ownerProject, capKey)
	fp := "fp-" + randHex(t)
	stack.putFinding(t, ownerProject, fp, capKey, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)
	stack.putEvidence(t, ownerRun, evidenceRef(fp))

	// The other tenant has a finding of their own, and points at the owner's
	// run id to ask about it.
	_, otherProject := stack.seedCompletedRun(t, otherTenant, time.Now(), db.Run{ScoringStrategy: "step@1"})
	otherCap := "cap-" + randHex(t)
	stack.putCapability(t, otherProject, otherCap)
	otherFP := "fp-" + randHex(t)
	stack.putFinding(t, otherProject, otherFP, otherCap, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)

	found, err := stack.svc.GetFinding(context.Background(), otherTenant, reports.FindingID(otherProject, otherFP), ownerRun)
	require.NoError(t, err, "the finding is theirs; only the run reference is not")
	require.Len(t, found.Evidence, 1)
	require.Nil(t, found.Evidence[0].Retrievable,
		"a run the caller cannot see yields no answer, rather than one derived from it")
}
