package reports_test

// Direct, DB-backed tests of reports.Service (BuildReport/ListFindings/
// GetFinding) — the read path backing GET /runs/{id}/report and GET
// /runs/{id}/findings, exercised here without going through
// internal/routes/internal/auth at all (this package needs no HTTP
// session — reports.Service takes tenantID as a plain argument), so
// coverage attributes to package reports itself under Go's default
// per-package `go test ./...` accounting, unlike internal/routes' own
// end-to-end tests of the same behavior.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/artifacts"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/reports"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/runs"
	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

const defaultTestEndpoint = "http://localhost:21584"

func randHex(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	_, err := rand.Read(b)
	require.NoError(t, err)
	return hex.EncodeToString(b)
}

type testStack struct {
	dbClient *db.Client
	svc      *reports.Service
	runSvc   *runs.Service
	runRepo  *repository.RunRepository
	capRepo  *repository.CapabilityRepository
	dimRepo  *repository.RunCapabilityResultRepository
	findRepo *repository.FindingRepository

	// evidRepo is wired so this package's tests can exercise the read path's
	// retrievability join against real stored pointers. A run that stores
	// nothing still exercises the "unconfigured storage" shape, since both
	// produce an empty list and therefore the same answer: not retrievable.
	evidRepo *repository.EvidenceRepository
}

func newTestStack(t *testing.T) *testStack {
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

	runRepo := repository.NewRunRepository(c)
	projectRepo := repository.NewProjectRepository(c)
	capRepo := repository.NewCapabilityRepository(c)
	dimRepo := repository.NewRunCapabilityResultRepository(c)
	findRepo := repository.NewFindingRepository(c)
	evidRepo := repository.NewEvidenceRepository(c)
	tp := transport.NewHMACHTTP([]byte("reports-test-hmac-secret-do-not-use-in-prod"))
	runSvc := runs.NewService(runRepo, repository.NewEventRepository(c), projectRepo, capRepo, dimRepo, findRepo, tp,
		runs.WithEvidence(artifacts.NewMemoryStore(), evidRepo))
	svc := reports.NewService(runSvc, runRepo, capRepo, dimRepo, findRepo, projectRepo, "bundle-test.0")

	return &testStack{dbClient: c, svc: svc, runSvc: runSvc, runRepo: runRepo, capRepo: capRepo, dimRepo: dimRepo, findRepo: findRepo, evidRepo: evidRepo}
}

// putEvidence records a pointer to a stored artifact under runID — what
// internal/runs.persistEvidence writes once the bytes are safely in the
// object store, and therefore exactly what the read path treats as proof
// that an artifact can be served.
func (s *testStack) putEvidence(t *testing.T, runID, evidenceID string) {
	t.Helper()
	s.putEvidenceWithCall(t, runID, evidenceID, nil)
}

// putEvidenceWithCall is putEvidence plus the call the runner recorded to
// obtain the artifact. A nil call is the ordinary case for a run captured
// before that field existed.
func (s *testStack) putEvidenceWithCall(t *testing.T, runID, evidenceID string, call *db.EvidenceCall) {
	t.Helper()
	require.NoError(t, s.evidRepo.Record(context.Background(), db.Evidence{
		RunID:       runID,
		EvidenceID:  evidenceID,
		Kind:        string(models.EvidenceKindAPIResponse),
		S3Key:       "tenants/t/runs/" + runID + "/evidence/" + evidenceID,
		ContentType: "application/json",
		CapturedAt:  time.Now().UTC().Format(time.RFC3339Nano),
		SHA256:      "0000000000000000000000000000000000000000000000000000000000000000",
		SizeBytes:   2,
		Call:        call,
	}))
}

// putWithdrawnEvidence records an artifact whose call the runner took back
// because a later capture produced the same bytes from a different action.
// Distinct from putEvidence, which is an artifact that never named one — the
// two look identical in the served item without CallWithdrawn, which is #340.
func (s *testStack) putWithdrawnEvidence(t *testing.T, runID, evidenceID string) {
	t.Helper()
	require.NoError(t, s.evidRepo.Record(context.Background(), db.Evidence{
		RunID:         runID,
		EvidenceID:    evidenceID,
		Kind:          string(models.EvidenceKindScreenshot),
		S3Key:         "tenants/t/runs/" + runID + "/evidence/" + evidenceID,
		ContentType:   "image/png",
		CapturedAt:    time.Now().UTC().Format(time.RFC3339Nano),
		SHA256:        "0000000000000000000000000000000000000000000000000000000000000000",
		SizeBytes:     2,
		CallWithdrawn: true,
	}))
}

func (s *testStack) seedCompletedRun(t *testing.T, tenantID string, enqueuedAt time.Time, meta db.Run) (runID, projectID string) {
	t.Helper()

	projectID = "proj-" + randHex(t)
	require.NoError(t, s.dbClient.PutProject(context.Background(),
		db.Project{TenantID: tenantID, ProjectID: projectID, Repo: "https://example.test/repo"}))

	return s.seedCompletedRunForProject(t, tenantID, projectID, enqueuedAt, meta), projectID
}

// seedCompletedRunForProject adds a run to a project that already exists —
// the shape that matters when a test needs two runs over one project, which
// is where a finding's per-run facts stop being per-finding facts.
func (s *testStack) seedCompletedRunForProject(t *testing.T, tenantID, projectID string, enqueuedAt time.Time, meta db.Run) (runID string) {
	t.Helper()
	ctx := context.Background()

	runID = "run-" + randHex(t) + randHex(t)
	meta.TenantID = tenantID
	meta.ProjectID = projectID
	meta.RunID = runID
	meta.EnqueuedAt = enqueuedAt.UTC().Format(time.RFC3339Nano)
	if meta.RunMode == "" {
		// A report can never be JSON-marshalled with an empty run_mode
		// (internal/scoring.ScoreIntegrity.MarshalJSON) — default it here
		// so every fixture in this file builds a report BuildReport can
		// actually serialise without every call site needing to know that.
		meta.RunMode = string(models.RunModeReplay)
	}
	require.NoError(t, s.runRepo.Enqueue(ctx, meta))

	_, err := s.runRepo.Claim(ctx, projectID, meta.EnqueuedAt, runID)
	require.NoError(t, err)
	_, err = s.runRepo.Complete(ctx, projectID, meta.EnqueuedAt, runID, meta.Score, meta.Coverage)
	require.NoError(t, err)

	return runID
}

func (s *testStack) putCapability(t *testing.T, projectID, key string) {
	t.Helper()
	require.NoError(t, s.capRepo.Put(context.Background(), projectID, models.Capability{
		CapabilityKey:      key,
		Name:               key,
		Surface:            models.SurfaceAPI,
		Criticality:        models.CriticalityHigh,
		IntendedBehavior:   "does the thing",
		AcceptanceCriteria: []string{"it works"},
		Provenance:         models.ProvenanceAuto,
		ProvenanceActor:    "system",
	}))
}

func (s *testStack) putDimensionResults(t *testing.T, runID, projectID, capKey string, dims []models.DimensionResult) {
	t.Helper()
	require.NoError(t, s.dimRepo.PutCapabilityDimensions(context.Background(), runID, projectID, capKey, time.Now().UTC().Format(time.RFC3339Nano), dims))
}

func (s *testStack) putFinding(t *testing.T, projectID, fingerprint, capKey string, dim models.Dimension, severity models.Severity, source models.FindingSource) {
	t.Helper()
	require.NoError(t, s.findRepo.Put(context.Background(), repository.StoredFinding{
		Finding: models.Finding{
			CapabilityKey:    capKey,
			Dimension:        dim,
			Severity:         severity,
			Title:            "something is wrong",
			UserImpact:       "a user hits this",
			Location:         models.Location{Kind: models.LocationKindEndpoint, Value: "/v1/widgets"},
			ExpectedBehavior: "200 OK",
			ObservedBehavior: "500",
			Evidence: []models.EvidenceItem{
				{Kind: models.EvidenceKindAPIResponse, Ref: "evidence-" + fingerprint},
			},
			Recommendation: models.Recommendation{Summary: "fix the handler", Location: "internal/api/widgets.go:42"},
			Source:         source,
		},
		ProjectID:   projectID,
		Fingerprint: fingerprint,
		State:       "open",
		FirstSeenAt: time.Now().UTC().Format(time.RFC3339Nano),
		LastSeenAt:  time.Now().UTC().Format(time.RFC3339Nano),
	}))
}

func TestBuildReport_HappyPathCarriesCoverageRecallAndStrategy(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{
		ScoringStrategy:     "step@1",
		SkillBundleVer:      "bundle-fixture",
		ComprehensionMisses: []string{},
	})

	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)

	highFP := "fp-high-" + randHex(t)
	unconfirmedFP := "fp-unconfirmed-" + randHex(t)
	stack.putFinding(t, projectID, highFP, capKey, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)
	stack.putFinding(t, projectID, unconfirmedFP, capKey, models.DimensionFunctional, models.SeverityMedium, models.FindingSourceUnconfirmed)

	stack.putDimensionResults(t, runID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "exercised paths", FindingFingerprints: []string{highFP, unconfirmedFP}},
		{CapabilityKey: capKey, Dimension: models.DimensionReliability, Confidence: models.ConfidenceTested, Rationale: "no errors observed"},
	})

	report, err := stack.svc.BuildReport(context.Background(), tenantID, runID)
	require.NoError(t, err)
	require.Equal(t, "step@1", string(report.ScoringStrategy))
	require.Equal(t, "step@1", string(report.ScoreIntegrity.ScoringStrategy))
	require.Greater(t, report.ScoreIntegrity.CoveragePercent, 0.0)
	require.True(t, report.IsBaseline, "a project's first run has no PreviousProductScore, so it must be a baseline")
}

func TestBuildReport_UnknownRunIsNotFound(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	_, err := stack.svc.BuildReport(context.Background(), tenantID, "run-does-not-exist-"+randHex(t))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestBuildReport_CrossTenantRunIsNotFound(t *testing.T) {
	stack := newTestStack(t)
	ownerTenant := "tenant-owner-" + randHex(t)
	otherTenant := "tenant-other-" + randHex(t)

	runID, _ := stack.seedCompletedRun(t, ownerTenant, time.Now(), db.Run{ScoringStrategy: "step@1"})

	_, err := stack.svc.BuildReport(context.Background(), otherTenant, runID)
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestBuildReport_CompletedRunWithoutScorableResultsIsUnavailable(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	runID, _ := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{ScoringStrategy: "step@1"})

	_, err := stack.svc.BuildReport(context.Background(), tenantID, runID)
	require.ErrorIs(t, err, apperr.ErrConflict)
	require.Contains(t, err.Error(), "no tested capability")
}

// The client has to be able to tell a withheld assessment from a broken
// request without parsing the message, because those two render as opposite
// things: one is a deliberate product decision, the other is a fault. A
// production run mapped 67 capabilities, exercised none of them, and the
// Report screen showed "Report failed to load" over a Retry button — the
// decision was right and the presentation said the software was broken.
func TestBuildReport_UnavailableAssessmentCarriesAMachineReadableReason(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	runID, _ := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{ScoringStrategy: "step@1"})

	_, err := stack.svc.BuildReport(context.Background(), tenantID, runID)

	require.ErrorIs(t, err, apperr.ErrConflict)
	var detailer apperr.Detailer
	require.True(t, errors.As(err, &detailer), "the withheld assessment must expose details, not only a sentence")
	details := detailer.Details()
	require.Equal(t, "no_tested_capability", details["reason"])
	require.Contains(t, details, "capabilities_mapped")
	require.Contains(t, details, "dimensions_recorded")
}

// withheldDetails runs BuildReport against a run whose every dimension result
// is blocked for blockedReason, and returns the conflict's details.
func withheldDetails(t *testing.T, blockedReason string) map[string]any {
	t.Helper()
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{ScoringStrategy: "step@1"})
	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)
	stack.putDimensionResults(t, runID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceBlocked, BlockedReason: blockedReason, Rationale: "not exercised"},
		{CapabilityKey: capKey, Dimension: models.DimensionReliability, Confidence: models.ConfidenceBlocked, BlockedReason: blockedReason, Rationale: "not exercised"},
	})

	_, err := stack.svc.BuildReport(context.Background(), tenantID, runID)
	require.ErrorIs(t, err, apperr.ErrConflict)
	var detailer apperr.Detailer
	require.True(t, errors.As(err, &detailer))
	return detailer.Details()
}

// A run blocked by the production policy and a run blocked by a crashed
// testing phase are both "no score", and telling them apart is the whole
// point — the first is a decision the operator can act on, the second is a
// defect. Without the code, the Report screen can only say "no score".
func TestBuildReport_WithheldAssessmentNamesTheProductionPolicy(t *testing.T) {
	details := withheldDetails(t, "production_policy: dynamic capability testing is disabled for production targets; only non-destructive readiness and recall inspection are authorized.")

	require.Equal(t, "production_policy", details["blocked_reason_code"])
	require.Contains(t, details["blocked_reason_detail"], "only non-destructive readiness and recall")
}

// A whole run the target rate-limited is the case this code exists for, and
// its text is written by internal/runs, not caught from anything — so unlike
// testing_phase_failed it is safe to show verbatim, and a reader who is told
// only "rate_limited" has to guess whether that is their limit or ours.
func TestBuildReport_WithheldAssessmentDisclosesWhyTheRunWasTurnedAway(t *testing.T) {
	details := withheldDetails(t, "rate_limited: the target rate-limited this run (HTTP 429), so its answer describes our request rate rather than the product; nothing about this capability was measured")

	require.Equal(t, "rate_limited", details["blocked_reason_code"])
	require.Contains(t, details["blocked_reason_detail"], "describes our request rate rather than the product")
}

func TestBuildReport_WithheldAssessmentDisclosesThatTheRunSentNoIdentity(t *testing.T) {
	details := withheldDetails(t, "identity_not_sent: this run called the capability with no session attached and was refused (HTTP 401/403), which is the target behaving correctly; nothing about this capability was measured")

	require.Equal(t, "identity_not_sent", details["blocked_reason_code"])
	require.Contains(t, details["blocked_reason_detail"], "which is the target behaving correctly")
}

func TestBuildReport_WithheldAssessmentNeverDisclosesAnInternalFailureMessage(t *testing.T) {
	details := withheldDetails(t, "testing_phase_failed: Error: connect ECONNREFUSED 10.244.1.7:8080 at TCPConnectWrap.afterConnect")

	// The code is a fact about the run and is safe; the text after it is an
	// arbitrary caught exception and must not reach a customer's screen.
	require.Equal(t, "testing_phase_failed", details["blocked_reason_code"])
	require.NotContains(t, details, "blocked_reason_detail")
	for key, value := range details {
		if text, ok := value.(string); ok {
			require.NotContains(t, text, "ECONNREFUSED", "detail %q leaked an internal error string", key)
		}
	}
}

func TestBuildReport_SecondRunCarriesPreviousProductScoreNotBaseline(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	firstRunID, projectID := stack.seedCompletedRun(t, tenantID, time.Now().Add(-time.Hour), db.Run{ScoringStrategy: "step@1", Score: 85, Coverage: 100})

	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)
	stack.putDimensionResults(t, firstRunID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "ok"},
	})

	secondRunID := "run-" + randHex(t) + randHex(t)
	enqueuedAt := time.Now().UTC().Format(time.RFC3339Nano)
	require.NoError(t, stack.runRepo.Enqueue(context.Background(), db.Run{
		TenantID: tenantID, ProjectID: projectID, RunID: secondRunID, EnqueuedAt: enqueuedAt, ScoringStrategy: "step@1",
	}))
	_, err := stack.runRepo.Claim(context.Background(), projectID, enqueuedAt, secondRunID)
	require.NoError(t, err)
	_, err = stack.runRepo.Complete(context.Background(), projectID, enqueuedAt, secondRunID, 85, 90)
	require.NoError(t, err)
	stack.putDimensionResults(t, secondRunID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "ok"},
	})

	report, err := stack.svc.BuildReport(context.Background(), tenantID, secondRunID)
	require.NoError(t, err)
	require.False(t, report.IsBaseline, "a project's second completed run has a PreviousProductScore and is never a baseline")
}

func TestListFindings_PartitionsScoredAndUnconfirmedAndFilters(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{ScoringStrategy: "step@1"})
	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)

	scoredFP := "fp-scored-" + randHex(t)
	unconfirmedFP := "fp-unconfirmed-" + randHex(t)
	stack.putFinding(t, projectID, scoredFP, capKey, models.DimensionFunctional, models.SeverityCritical, models.FindingSourceReproduced)
	stack.putFinding(t, projectID, unconfirmedFP, capKey, models.DimensionFunctional, models.SeverityLow, models.FindingSourceUnconfirmed)
	stack.putDimensionResults(t, runID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "x", FindingFingerprints: []string{scoredFP, unconfirmedFP}},
	})

	result, err := stack.svc.ListFindings(context.Background(), tenantID, runID, reports.FindingsFilter{})
	require.NoError(t, err)
	require.Len(t, result.Scored, 1)
	require.Len(t, result.Unconfirmed, 1)
	require.Equal(t, capKey, result.Scored[0].CapabilityKey)
	require.Equal(t, reports.FindingID(projectID, scoredFP), result.Scored[0].ID)
	require.Equal(t, reports.FindingID(projectID, unconfirmedFP), result.Unconfirmed[0].ID)

	filtered, err := stack.svc.ListFindings(context.Background(), tenantID, runID, reports.FindingsFilter{Severity: models.SeverityLow})
	require.NoError(t, err)
	require.Empty(t, filtered.Scored, "the critical scored finding must not match a Low severity filter")
}

func TestGetFinding_HappyPathAndCrossTenantNotFound(t *testing.T) {
	stack := newTestStack(t)
	ownerTenant := "tenant-owner-" + randHex(t)
	otherTenant := "tenant-other-" + randHex(t)

	_, projectID := stack.seedCompletedRun(t, ownerTenant, time.Now(), db.Run{ScoringStrategy: "step@1"})
	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)
	fp := "fp-" + randHex(t)
	stack.putFinding(t, projectID, fp, capKey, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)

	id := reports.FindingID(projectID, fp)

	found, err := stack.svc.GetFinding(context.Background(), ownerTenant, id, "")
	require.NoError(t, err)
	require.Equal(t, capKey, found.CapabilityKey)

	_, err = stack.svc.GetFinding(context.Background(), otherTenant, id, "")
	require.ErrorIs(t, err, apperr.ErrNotFound)

	_, err = stack.svc.GetFinding(context.Background(), ownerTenant, "malformed-id-no-separator", "")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// A report that does not say which scope preset ran cannot be read correctly:
// a Quick pass over the critical capabilities and a full assessment produce
// the same shape of document, and a reader who assumes the second about the
// first overstates the coverage.
func TestBuildReport_StampsTheConfigurationTheRunEnforced(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{
		ScoringStrategy: "step@1",
		SkillBundleVer:  "bundle-fixture",
		EffectiveConfig: &db.RunEffectiveConfig{
			ScopePreset:            "quick",
			MaxBudgetUsd:           6,
			MaxTurns:               120,
			TimeboxMinutes:         20,
			CapabilitiesMapped:     67,
			CapabilitiesSelected:   4,
			CapabilitiesOutOfScope: 63,
			SelectedCriticality:    "critical",
		},
	})

	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)
	stack.putDimensionResults(t, runID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "exercised"},
	})

	report, err := stack.svc.BuildReport(context.Background(), tenantID, runID)
	require.NoError(t, err)

	cfg := report.ScoreIntegrity.EffectiveConfig
	require.NotNil(t, cfg, "the report must disclose the scope the run was executed under")
	require.Equal(t, "quick", cfg.ScopePreset)
	require.Equal(t, 120, cfg.MaxTurns)
	require.Equal(t, 20, cfg.TimeboxMinutes)
	require.Equal(t, 67, cfg.CapabilitiesMapped)
	require.Equal(t, 4, cfg.CapabilitiesSelected)
	require.Equal(t, 63, cfg.CapabilitiesOutOfScope)
	require.Equal(t, "critical", cfg.SelectedCriticality)
}

// "Not recorded" and "a run that selected nothing" are different facts. A run
// completed before the runner stamped its configuration must report the first,
// because rendering the second would put "0 of 0 capabilities" on a report
// about a run that assessed the whole product.
func TestBuildReport_OmitsTheConfigurationRatherThanInventingZeroes(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{
		ScoringStrategy: "step@1",
		SkillBundleVer:  "bundle-fixture",
	})

	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)
	stack.putDimensionResults(t, runID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "exercised"},
	})

	report, err := stack.svc.BuildReport(context.Background(), tenantID, runID)
	require.NoError(t, err)
	require.Nil(t, report.ScoreIntegrity.EffectiveConfig)

	// It must also be absent from the wire, not present as a zeroed object.
	encoded, err := json.Marshal(report.ScoreIntegrity)
	require.NoError(t, err)
	require.NotContains(t, string(encoded), "effective_config")
}

// The whole point of voiding is what a reader sees afterwards. A run that has
// been disowned must reach the report with no number and with the sentence
// explaining why — while keeping the findings, coverage and evidence that let
// someone diagnose why the apparatus failed.
func TestBuildReport_VoidedRunWithholdsTheScoreAndCarriesTheReason(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{
		ScoringStrategy: "step@1",
		SkillBundleVer:  "bundle-fixture",
	})

	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey)
	stack.putDimensionResults(t, runID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "exercised"},
	})

	scored, err := stack.svc.BuildReport(context.Background(), tenantID, runID)
	require.NoError(t, err)
	require.NotNil(t, scored.ProductScore, "the fixture has to produce a number, or voiding proves nothing")

	run, err := stack.runRepo.GetByID(context.Background(), runID)
	require.NoError(t, err)
	const reason = "the run's browser could not decrypt the identity it was handed"
	_, err = stack.runRepo.Void(context.Background(), projectID, run.EnqueuedAt, runID, reason, "2026-08-27T00:00:00Z")
	require.NoError(t, err)

	report, err := stack.svc.BuildReport(context.Background(), tenantID, runID)
	require.NoError(t, err)

	require.Nil(t, report.ProductScore, "a voided run publishes no number")
	require.Equal(t, reason, report.ScoreWithheldReason,
		"a reader must be able to see why the number was withdrawn and disagree with it")
	require.NotNil(t, report.Voided)
	require.Equal(t, "2026-08-27T00:00:00Z", report.Voided.At)
	require.Equal(t, reason, report.Voided.Reason)

	require.InDelta(t, scored.CoveragePercent, report.CoveragePercent, 1e-9,
		"voiding withdraws the claim about the product, not the record of what the run did")
	require.Len(t, report.Capabilities, len(scored.Capabilities),
		"a reader diagnosing why the apparatus failed still needs everything the run produced")
}
