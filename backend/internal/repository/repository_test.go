package repository

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

const defaultTestEndpoint = "http://localhost:21584"

// newTestClient mirrors internal/db's own test helper: it skips (not
// fails) when DynamoDB Local isn't reachable, per docs/CONVENTIONS.md.
func newTestClient(t *testing.T) *db.Client {
	t.Helper()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = defaultTestEndpoint
	}

	if u, err := url.Parse(endpoint); err == nil && u.Host != "" {
		conn, dialErr := net.DialTimeout("tcp", u.Host, 750*time.Millisecond)
		if dialErr != nil {
			t.Skipf("SKIP: DynamoDB Local not available at %s (start it with `make up`, or set DYNAMODB_ENDPOINT): %v", endpoint, dialErr)
		}
		_ = conn.Close()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	c, err := db.NewClient(ctx, db.Config{
		TableName: dbtest.TableName(), Region: "us-east-1", Endpoint: endpoint,
		AccessKeyID: "local", SecretAccessKey: "local",
	})
	require.NoError(t, err)

	if err := c.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, err)
	}
	return c
}

func testCtx(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func uniqueID(t *testing.T, prefix string) string {
	t.Helper()
	b := make([]byte, 6)
	_, err := rand.Read(b)
	require.NoError(t, err)
	return fmt.Sprintf("%s-%s", prefix, hex.EncodeToString(b))
}

// TestCapabilityRepository_SoftRemoveStaysListedAndVersioned exercises AC1,
// AC2 and AC3 together through the repository's models-typed API.
func TestCapabilityRepository_SoftRemoveStaysListedAndVersioned(t *testing.T) {
	client := newTestClient(t)
	repo := NewCapabilityRepository(client)
	ctx := testCtx(t)

	projectID := uniqueID(t, "project")
	capKey := "checkout"

	require.NoError(t, repo.Put(ctx, projectID, models.Capability{
		CapabilityKey: capKey, Name: "Checkout", Surface: models.SurfaceWeb,
		Criticality: models.CriticalityHigh, IntendedBehavior: "lets a user complete a purchase",
		AcceptanceCriteria: []string{"cart totals match"},
		Provenance:         models.ProvenanceAuto,
		ProvenanceActor:    "system",
		ProvenanceAt:       time.Date(2026, 8, 1, 0, 0, 0, 0, time.UTC),
	}))

	removed, err := repo.Remove(ctx, projectID, capKey, "user_42", "duplicate of another capability")
	require.NoError(t, err) // AC1: apperr sentinels, not raw AWS errors, on the happy path too
	require.Equal(t, models.ProvenanceUserRemoved, removed.Provenance)
	require.Equal(t, "user_42", removed.ProvenanceActor)
	require.Equal(t, "duplicate of another capability", removed.ExclusionReason)

	// AC2: the item is retained and still listed.
	list, err := repo.List(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, list, 1)
	require.Equal(t, models.ProvenanceUserRemoved, list[0].Provenance)

	got, err := repo.Get(ctx, projectID, capKey)
	require.NoError(t, err)
	require.Equal(t, "duplicate of another capability", got.ExclusionReason)

	// AC3: newest-first history with actor and timestamp for every mutation.
	history, err := repo.History(ctx, projectID, capKey)
	require.NoError(t, err)
	require.Len(t, history, 2)
	require.Equal(t, "user_42", history[0].Actor)
	require.Equal(t, models.ProvenanceUserRemoved, history[0].Provenance)
	require.True(t, history[0].Removed)
	require.False(t, history[0].Timestamp.IsZero())
	require.Equal(t, "system", history[1].Actor)
	require.True(t, history[0].Timestamp.After(history[1].Timestamp) || history[0].Timestamp.Equal(history[1].Timestamp))
}

// TestCapabilityRepository_RestoreReversesSoftRemoval covers the repository
// support the restore endpoint needs: a soft-removed capability comes back
// with removed/excluded_from_scoring cleared and a new history entry.
func TestCapabilityRepository_RestoreReversesSoftRemoval(t *testing.T) {
	client := newTestClient(t)
	repo := NewCapabilityRepository(client)
	ctx := testCtx(t)

	projectID := uniqueID(t, "project")
	capKey := "checkout"

	require.NoError(t, repo.Put(ctx, projectID, models.Capability{
		CapabilityKey: capKey, Name: "Checkout", Surface: models.SurfaceWeb,
		Criticality: models.CriticalityHigh, IntendedBehavior: "lets a user complete a purchase",
		AcceptanceCriteria: []string{"cart totals match"},
		Provenance:         models.ProvenanceAuto,
		ProvenanceActor:    "system",
	}))
	_, err := repo.Remove(ctx, projectID, capKey, "user_42", "duplicate")
	require.NoError(t, err)

	restored, err := repo.Restore(ctx, projectID, capKey, "user_43")
	require.NoError(t, err)
	require.NotEqual(t, models.ProvenanceUserRemoved, restored.Provenance)
	require.Empty(t, restored.ExclusionReason)

	list, err := repo.List(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, list, 1)
	require.NotEqual(t, models.ProvenanceUserRemoved, list[0].Provenance)

	history, err := repo.History(ctx, projectID, capKey)
	require.NoError(t, err)
	require.Len(t, history, 3) // put, remove, restore
	require.Equal(t, "user_43", history[0].Actor)
	require.False(t, history[0].Removed)
}

// TestCapabilityRepository_RestoreNotRemovedIsConflict covers the restore
// endpoint's "nothing to restore" error path.
func TestCapabilityRepository_RestoreNotRemovedIsConflict(t *testing.T) {
	repo := NewCapabilityRepository(newTestClient(t))
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")

	require.NoError(t, repo.Put(ctx, projectID, models.Capability{
		CapabilityKey: "cap", Name: "Cap", Surface: models.SurfaceWeb,
		Criticality: models.CriticalityLow, IntendedBehavior: "x", AcceptanceCriteria: []string{"y"},
	}))

	_, err := repo.Restore(ctx, projectID, "cap", "actor")
	require.ErrorIs(t, err, apperr.ErrConflict)
}

// TestCapabilityRepository_RemoveMissingIsNotFound covers AC1 for the
// Capability repository's error path specifically.
func TestCapabilityRepository_RemoveMissingIsNotFound(t *testing.T) {
	repo := NewCapabilityRepository(newTestClient(t))
	_, err := repo.Remove(testCtx(t), uniqueID(t, "project"), "nope", "actor", "reason")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// TestRunRepository_ClaimIsAtomic covers AC4 at the repository layer: two
// concurrent claims of the same queued run yield exactly one success and
// one apperr.ErrConflict.
func TestRunRepository_ClaimIsAtomic(t *testing.T) {
	repo := NewRunRepository(newTestClient(t))
	ctx := testCtx(t)

	projectID := uniqueID(t, "project")
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, repo.Enqueue(ctx, db.Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	const attempts = 2
	errs := make([]error, attempts)
	var wg sync.WaitGroup
	wg.Add(attempts)
	for i := 0; i < attempts; i++ {
		go func(i int) {
			defer wg.Done()
			_, errs[i] = repo.Claim(ctx, projectID, enqueuedAt, runID)
		}(i)
	}
	wg.Wait()

	successes, conflicts := 0, 0
	for _, err := range errs {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, apperr.ErrConflict):
			conflicts++
		default:
			t.Fatalf("unexpected error: %v", err)
		}
	}
	require.Equal(t, 1, successes)
	require.Equal(t, 1, conflicts)

	run, err := repo.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusRunning, run.Status)

	completed, err := repo.Complete(ctx, projectID, enqueuedAt, runID, 88, 0.95)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusCompleted, completed.Status)
}

// TestRunRepository_GetByIDCancelFailNextEventSeq covers the wrapper
// methods internal/runs.Service is built on: resolving a run by bare id,
// cancelling, failing, and allocating event sequence numbers.
func TestRunRepository_GetByIDCancelFailNextEventSeq(t *testing.T) {
	repo := NewRunRepository(newTestClient(t))
	ctx := testCtx(t)

	projectID := uniqueID(t, "project")
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, repo.Enqueue(ctx, db.Run{TenantID: "tenant-a", ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	byID, err := repo.GetByID(ctx, runID)
	require.NoError(t, err)
	require.Equal(t, projectID, byID.ProjectID)
	require.Equal(t, "tenant-a", byID.TenantID)

	seq1, err := repo.NextEventSeq(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	seq2, err := repo.NextEventSeq(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, seq1+1, seq2)

	cancelled, err := repo.Cancel(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusCancelled, cancelled.Status)

	_, err = repo.Fail(ctx, projectID, enqueuedAt, runID, "test failure")
	require.ErrorIs(t, err, apperr.ErrConflict, "failing an already-cancelled run must conflict")
}

func TestRunRepository_GetByIDMissingIsNotFound(t *testing.T) {
	repo := NewRunRepository(newTestClient(t))
	ctx := testCtx(t)

	_, err := repo.GetByID(ctx, uniqueID(t, "run-missing"))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// A failed run has no hand-off to persist, so SetRunResultMetadata cannot
// carry its spend. This wrapper is the only path by which what such a run
// spent reaches storage — including that the conflict sentinel survives the
// wrapping, since the caller decides whether to retry on it.
func TestRunRepository_SetRunBudgetRoundTripsAndPreservesConflict(t *testing.T) {
	repo := NewRunRepository(newTestClient(t))
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, repo.Enqueue(ctx, db.Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	_, err := repo.Claim(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	require.NoError(t, repo.SetRunBudget(ctx, projectID, enqueuedAt, runID, 8, 3.25))
	stored, err := repo.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.InDelta(t, 8, stored.BudgetMaxUsd, 0.0001)
	require.InDelta(t, 3.25, stored.BudgetSpentUsd, 0.0001)

	_, err = repo.Cancel(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.ErrorIs(t, repo.SetRunBudget(ctx, projectID, enqueuedAt, runID, 8, 4), apperr.ErrConflict)
}

func TestRunRepository_ResultMetadataAndAssessmentSnapshotsRoundTrip(t *testing.T) {
	client := newTestClient(t)
	runs := NewRunRepository(client)
	assessments := NewRunCapabilityResultRepository(client)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, runs.Enqueue(ctx, db.Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	_, err := runs.Claim(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	metadata := db.RunResultMetadata{RunMode: "replay", ResultsDigest: "sha256:digest", TerminationReason: "completed"}
	require.NoError(t, runs.SetRunResultMetadata(ctx, projectID, enqueuedAt, runID, metadata))
	storedRun, err := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, metadata.ResultsDigest, storedRun.ResultsDigest)

	capability := models.Capability{
		CapabilityKey: "api:orders:list", Name: "List orders", Surface: models.SurfaceAPI,
		Criticality: models.CriticalityHigh, IntendedBehavior: "returns orders",
		AcceptanceCriteria: []string{"returns 200"}, Provenance: models.ProvenanceAuto,
		ProvenanceActor: "system", ProvenanceAt: time.Date(2026, 8, 1, 0, 0, 0, 0, time.UTC),
	}
	finding := models.Finding{
		CapabilityKey: capability.CapabilityKey, Dimension: models.DimensionFunctional,
		Severity: models.SeverityHigh, Title: "Pagination skips rows",
	}
	dimensions := []models.DimensionResult{{
		CapabilityKey: capability.CapabilityKey, Dimension: models.DimensionFunctional,
		Score: 2, Confidence: models.ConfidenceTested, Rationale: "pagination failed",
		FindingFingerprints: []string{"fp-pagination"},
	}}
	require.NoError(t, assessments.PutCapabilityAssessment(ctx, runID, projectID, capability, enqueuedAt, dimensions, []models.Finding{finding}))
	require.NoError(t, assessments.PutCapabilityDimensions(ctx, runID, projectID, "api:health:check", enqueuedAt, []models.DimensionResult{{
		CapabilityKey: "api:health:check", Dimension: models.DimensionReliability,
		Score: 5, Confidence: models.ConfidenceTested, Rationale: "healthy",
	}}))

	capabilities, err := assessments.ListCapabilitySnapshots(ctx, runID)
	require.NoError(t, err)
	require.Equal(t, []models.Capability{capability}, capabilities)
	findings, err := assessments.ListFindingSnapshots(ctx, runID)
	require.NoError(t, err)
	require.Equal(t, []models.Finding{finding}, findings)
	results, err := assessments.ListDimensionResults(ctx, runID)
	require.NoError(t, err)
	require.Len(t, results, 2)
}

// TestFindingRepository_RequiresEvidence covers AC5: a finding cannot be
// persisted with an empty evidence list, and round-trips one that has
// evidence.
func TestFindingRepository_RequiresEvidence(t *testing.T) {
	repo := NewFindingRepository(newTestClient(t))
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")

	noEvidence := StoredFinding{
		ProjectID: projectID, Fingerprint: "fp_no_evidence", State: "open",
		FirstSeenAt: "2026-08-01T00:00:00Z", LastSeenAt: "2026-08-01T00:00:00Z",
		Finding: models.Finding{
			CapabilityKey: "checkout", Dimension: models.DimensionFunctional,
			Severity: models.SeverityHigh, Title: "Cart total wrong",
			UserImpact: "user overcharged", ExpectedBehavior: "total matches cart",
			ObservedBehavior: "total is doubled",
			Location:         models.Location{Kind: models.LocationKindRoute, Value: "/checkout"},
			Recommendation:   models.Recommendation{Summary: "fix total calc", Location: "checkout.ts"},
		},
	}
	err := repo.Put(ctx, noEvidence)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	withEvidence := noEvidence
	withEvidence.Fingerprint = "fp_with_evidence"
	withEvidence.Evidence = []models.EvidenceItem{{Kind: models.EvidenceKindScreenshot, Ref: "s3://demo/e1.png"}}
	require.NoError(t, repo.Put(ctx, withEvidence))

	got, err := repo.Get(ctx, projectID, "fp_with_evidence")
	require.NoError(t, err)
	require.Len(t, got.Evidence, 1)
	require.Equal(t, "s3://demo/e1.png", got.Evidence[0].Ref)

	list, err := repo.List(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, list, 1)
}

// The `cause` field shipped with a schema change, a Go model, ingest
// validation, a prompt discipline and a rendered UI block — and no field on
// the storage mirror, so it never reached the database and no read path ever
// returned one. This is the round trip that would have caught it.
func TestFindingRepository_CauseSurvivesTheRoundTrip(t *testing.T) {
	repo := NewFindingRepository(newTestClient(t))
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")

	base := StoredFinding{
		ProjectID: projectID, State: "open",
		FirstSeenAt: "2026-08-01T00:00:00Z", LastSeenAt: "2026-08-01T00:00:00Z",
		Finding: models.Finding{
			CapabilityKey: "api:github:list-installations", Dimension: models.DimensionFunctional,
			Severity: models.SeverityCritical, Title: "500 on every call",
			UserImpact: "integration unusable", ExpectedBehavior: "200 with a list",
			ObservedBehavior: "500 with an empty body",
			Location:         models.Location{Kind: models.LocationKindEndpoint, Value: "GET /github/installations"},
			Recommendation:   models.Recommendation{Summary: "return 501", Location: "routes/github.go"},
			Evidence: []models.EvidenceItem{
				{Kind: models.EvidenceKindAPIResponse, Ref: "s3://demo/500.json"},
				{Kind: models.EvidenceKindDoc, Ref: "s3://demo/main-go.txt"},
			},
		},
	}

	read := base
	read.Fingerprint = "fp_cause_code_read"
	read.Cause = &models.Cause{
		Statement:   "githubSvc is nil whenever GITHUB_APP_ENABLED is unset",
		Basis:       models.CauseBasisCodeRead,
		EvidenceRef: "s3://demo/main-go.txt",
	}
	require.NoError(t, repo.Put(ctx, read))

	got, err := repo.Get(ctx, projectID, "fp_cause_code_read")
	require.NoError(t, err)
	require.NotNil(t, got.Cause, "a cause that does not survive storage is a feature that does not exist")
	require.Equal(t, "githubSvc is nil whenever GITHUB_APP_ENABLED is unset", got.Cause.Statement)
	require.Equal(t, models.CauseBasisCodeRead, got.Cause.Basis)
	require.Equal(t, "s3://demo/main-go.txt", got.Cause.EvidenceRef,
		"the citation is the whole difference between a code read and a guess")

	// A conjecture keeps its statement and carries no ref, and must not come
	// back looking like a code read.
	guess := base
	guess.Fingerprint = "fp_cause_conjecture"
	guess.Cause = &models.Cause{Statement: "probably an unconfigured integration", Basis: models.CauseBasisConjecture}
	require.NoError(t, repo.Put(ctx, guess))

	gotGuess, err := repo.Get(ctx, projectID, "fp_cause_conjecture")
	require.NoError(t, err)
	require.NotNil(t, gotGuess.Cause)
	require.Equal(t, models.CauseBasisConjecture, gotGuess.Cause.Basis)
	require.Empty(t, gotGuess.Cause.EvidenceRef)

	// No cause at all stays no cause. A finding that reproduces without one is
	// complete, and nil must not round-trip into an empty-statement Cause that
	// renders as a blank explanation.
	none := base
	none.Fingerprint = "fp_cause_absent"
	require.NoError(t, repo.Put(ctx, none))

	gotNone, err := repo.Get(ctx, projectID, "fp_cause_absent")
	require.NoError(t, err)
	require.Nil(t, gotNone.Cause)

	// And through List, which is the path the findings screen actually uses.
	list, err := repo.List(ctx, projectID)
	require.NoError(t, err)
	byFingerprint := map[string]StoredFinding{}
	for _, f := range list {
		byFingerprint[f.Fingerprint] = f
	}
	require.NotNil(t, byFingerprint["fp_cause_code_read"].Cause)
	require.Nil(t, byFingerprint["fp_cause_absent"].Cause)
}

// TestFindingRepository_EmptyNonNilEvidenceSliceIsRejected is a QA-added
// companion to TestFindingRepository_RequiresEvidence: that test leaves
// Evidence unset, which is a nil slice in Go and could in principle take a
// different code path than an explicitly-constructed, non-nil, zero-length
// slice (e.g. a client that does `evidence := []models.EvidenceItem{}`
// after filtering out invalid items). AC5 says "empty evidence list", not
// "nil evidence list" — both must be rejected identically.
func TestFindingRepository_EmptyNonNilEvidenceSliceIsRejected(t *testing.T) {
	repo := NewFindingRepository(newTestClient(t))
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")

	f := StoredFinding{
		ProjectID: projectID, Fingerprint: "fp_empty_slice", State: "open",
		FirstSeenAt: "2026-08-01T00:00:00Z", LastSeenAt: "2026-08-01T00:00:00Z",
		Finding: models.Finding{
			CapabilityKey: "checkout", Dimension: models.DimensionFunctional,
			Severity: models.SeverityHigh, Title: "Cart total wrong",
			UserImpact: "user overcharged", ExpectedBehavior: "total matches cart",
			ObservedBehavior: "total is doubled",
			Location:         models.Location{Kind: models.LocationKindRoute, Value: "/checkout"},
			Recommendation:   models.Recommendation{Summary: "fix total calc", Location: "checkout.ts"},
			Evidence:         []models.EvidenceItem{}, // explicitly non-nil, zero-length
		},
	}
	require.NotNil(t, f.Evidence)
	require.Empty(t, f.Evidence)

	err := repo.Put(ctx, f)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	_, getErr := repo.Get(ctx, projectID, "fp_empty_slice")
	require.ErrorIs(t, getErr, apperr.ErrNotFound, "a rejected Put must not have persisted anything")
}

// TestCapabilityRepository_HistoryScopedToOneCapability is a QA-added test
// for AC3: two capabilities in the same project are each mutated, and each
// capability's History() must return only its own versions — never another
// capability's — even though both live in the same project and GSI1 is
// only reached by prefix scoping. This is only exercised indirectly at the
// internal/db layer (TestCapability_VersionHistory_NewestFirst); this test
// covers the same invariant through the repository's models-typed API.
func TestCapabilityRepository_HistoryScopedToOneCapability(t *testing.T) {
	repo := NewCapabilityRepository(newTestClient(t))
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")

	require.NoError(t, repo.Put(ctx, projectID, models.Capability{
		CapabilityKey: "checkout", Name: "Checkout", Surface: models.SurfaceWeb,
		Provenance: models.ProvenanceAuto, ProvenanceActor: "system",
	}))
	require.NoError(t, repo.Put(ctx, projectID, models.Capability{
		CapabilityKey: "login", Name: "Login", Surface: models.SurfaceWeb,
		Provenance: models.ProvenanceAuto, ProvenanceActor: "system",
	}))
	_, err := repo.Remove(ctx, projectID, "checkout", "user_1", "duplicate flow")
	require.NoError(t, err)

	checkoutHistory, err := repo.History(ctx, projectID, "checkout")
	require.NoError(t, err)
	require.Len(t, checkoutHistory, 2, "checkout's history must not include login's version")
	require.Equal(t, models.ProvenanceUserRemoved, checkoutHistory[0].Provenance)
	require.Equal(t, "user_1", checkoutHistory[0].Actor)

	loginHistory, err := repo.History(ctx, projectID, "login")
	require.NoError(t, err)
	require.Len(t, loginHistory, 1, "login's history must not include checkout's removal version")
	require.False(t, loginHistory[0].Removed)
}

// TestTenantProjectEvidenceEventRepositories_NotFoundIsSentinel covers AC1
// for the remaining entities: every Get returns apperr.ErrNotFound, never a
// raw AWS error, for a missing item.
func TestTenantProjectEvidenceEventRepositories_NotFoundIsSentinel(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	_, err := NewTenantRepository(client).Get(ctx, uniqueID(t, "tenant"))
	require.ErrorIs(t, err, apperr.ErrNotFound)

	_, err = NewProjectRepository(client).Get(ctx, uniqueID(t, "tenant"), uniqueID(t, "project"))
	require.ErrorIs(t, err, apperr.ErrNotFound)

	_, err = NewEvidenceRepository(client).Get(ctx, uniqueID(t, "run"), "nope")
	require.ErrorIs(t, err, apperr.ErrNotFound)

	events, err := NewEventRepository(client).List(ctx, uniqueID(t, "run"))
	require.NoError(t, err)
	require.Empty(t, events)
}

// TestRunRepository_ClaimForDispatchFencesWhatClaimDoesNot pins the pair at
// the repository seam, where internal/dispatch and internal/runs each pick
// one. The dispatcher's claim mints a fencing attempt (issue #191); the
// ingest-path claim in internal/runs deliberately does not, because the
// sender that just announced run_started was launched without an --attempt
// to carry and minting one would reject its very next write.
func TestRunRepository_ClaimForDispatchFencesWhatClaimDoesNot(t *testing.T) {
	repo := NewRunRepository(newTestClient(t))
	ctx := testCtx(t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	dispatched := uniqueID(t, "run")
	projectID := uniqueID(t, "project")
	require.NoError(t, repo.Enqueue(ctx, db.Run{ProjectID: projectID, RunID: dispatched, EnqueuedAt: enqueuedAt}))
	claimed, err := repo.ClaimForDispatch(ctx, projectID, enqueuedAt, dispatched)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusRunning, claimed.Status)
	require.Equal(t, int64(1), claimed.Attempt)

	// The wrapper must keep the conflict translation the dispatcher's queue
	// loop depends on to tell "someone else took it" from a real failure.
	_, err = repo.ClaimForDispatch(ctx, projectID, enqueuedAt, dispatched)
	require.ErrorIs(t, err, apperr.ErrConflict)

	ingested := uniqueID(t, "run")
	require.NoError(t, repo.Enqueue(ctx, db.Run{ProjectID: projectID, RunID: ingested, EnqueuedAt: enqueuedAt}))
	unfenced, err := repo.Claim(ctx, projectID, enqueuedAt, ingested)
	require.NoError(t, err)
	require.Zero(t, unfenced.Attempt)
}

// TestRunRepository_HeartbeatTranslatesTheLostAttemptIntoAConflict covers
// the seam internal/dispatch.heartbeatLoop reads: it treats apperr.ErrConflict
// as "you no longer hold this run" and stops execution, so the wrapper must
// keep that error identity intact through its own %w wrap.
func TestRunRepository_HeartbeatTranslatesTheLostAttemptIntoAConflict(t *testing.T) {
	repo := NewRunRepository(newTestClient(t))
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"
	firstLease := "2026-08-01T00:05:00Z"

	require.NoError(t, repo.Enqueue(ctx, db.Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	first, err := repo.ClaimForDispatch(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	renewed, err := repo.Heartbeat(ctx, projectID, enqueuedAt, runID, firstLease, first.Attempt)
	require.NoError(t, err)
	require.Equal(t, firstLease, renewed.LeaseExpiresAt)

	_, err = repo.Requeue(ctx, projectID, enqueuedAt, runID, firstLease)
	require.NoError(t, err)
	second, err := repo.ClaimForDispatch(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	_, err = repo.Heartbeat(ctx, projectID, enqueuedAt, runID, "2026-08-01T09:00:00Z", first.Attempt)
	require.ErrorIs(t, err, apperr.ErrConflict)

	_, err = repo.Heartbeat(ctx, projectID, enqueuedAt, runID, "2026-08-01T00:20:00Z", second.Attempt)
	require.NoError(t, err)
}

// Void and Unvoid are the wrappers internal/runs.Service reaches storage
// through. What matters at this layer is that the conflict sentinel survives
// the wrapping — the caller decides what a 409 means to the person who asked.
func TestRunRepository_VoidUnvoidRoundTripAndPreserveConflict(t *testing.T) {
	repo := NewRunRepository(newTestClient(t))
	ctx := testCtx(t)

	projectID := uniqueID(t, "project")
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, repo.Enqueue(ctx, db.Run{TenantID: "tenant-a", ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	_, err := repo.Void(ctx, projectID, enqueuedAt, runID, "not yet finished", "2026-08-27T00:00:00Z")
	require.ErrorIs(t, err, apperr.ErrConflict, "voiding a queued run must conflict, not silently succeed")

	_, err = repo.Cancel(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	voided, err := repo.Void(ctx, projectID, enqueuedAt, runID, "the run never reached the product", "2026-08-27T00:00:00Z")
	require.NoError(t, err)
	require.Equal(t, "2026-08-27T00:00:00Z", voided.VoidedAt)
	require.Equal(t, "the run never reached the product", voided.VoidedReason)

	restored, err := repo.Unvoid(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Empty(t, restored.VoidedAt)
	require.Empty(t, restored.VoidedReason)

	_, err = repo.Unvoid(ctx, projectID, enqueuedAt, runID)
	require.ErrorIs(t, err, apperr.ErrConflict, "there is nothing to restore twice")
}
