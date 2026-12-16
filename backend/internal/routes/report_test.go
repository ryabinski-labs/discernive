package routes_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/artifacts"
	"github.com/ryabinski-labs/discernive/backend/internal/auth"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/reports"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
	"github.com/ryabinski-labs/discernive/backend/internal/runs"
	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// reportTestStack is everything a report/findings HTTP test needs: a real
// DynamoDB-Local-backed stack (auth, runs, reports), wired into
// internal/routes exactly as cmd/api's run() does, plus the repositories a
// test seeds fixture data through directly (there is no HTTP ingest path
// for capability/dimension-result/finding data yet — see
// internal/db/run_capability_result.go's doc comment — so tests seed the
// same way internal/db and internal/repository's own tests do).
type reportTestStack struct {
	dbClient *db.Client
	tenantID string

	runRepo     *repository.RunRepository
	capRepo     *repository.CapabilityRepository
	dimRepo     *repository.RunCapabilityResultRepository
	findingRep  *repository.FindingRepository
	projectRep  *repository.ProjectRepository
	evidenceRep *repository.EvidenceRepository
}

// newReportTestStack skips (not fails) if DynamoDB Local isn't reachable,
// per docs/CONVENTIONS.md's testing section — mirrors newRunsTestStack in
// runs_test.go.
func newReportTestStack(t *testing.T) *reportTestStack {
	t.Helper()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = defaultAuthTestEndpoint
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

	dbClient, err := db.NewClient(ctx, db.Config{
		TableName: dbtest.TableName(), Region: "us-east-1", Endpoint: endpoint,
		AccessKeyID: "local", SecretAccessKey: "local",
	})
	require.NoError(t, err)
	if err := dbClient.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, err)
	}

	tenantID := "report-test-tenant-" + randHex(t)

	mailer := &capturingMailer{}
	authSvc := auth.NewService(dbClient, mailer, tenantID, "http://localhost:21587")
	routes.Configure(authSvc)

	hmacSecret := []byte("report-test-hmac-secret-" + randHex(t))
	tp := transport.NewHMACHTTP(hmacSecret)
	runRepo := repository.NewRunRepository(dbClient)
	projectRepo := repository.NewProjectRepository(dbClient)
	capRepo := repository.NewCapabilityRepository(dbClient)
	dimRepo := repository.NewRunCapabilityResultRepository(dbClient)
	findingRepo := repository.NewFindingRepository(dbClient)
	evidenceRepo := repository.NewEvidenceRepository(dbClient)
	runSvc := runs.NewService(runRepo, repository.NewEventRepository(dbClient), projectRepo, capRepo, dimRepo, findingRepo, tp,
		runs.WithEvidence(artifacts.NewMemoryStore(), evidenceRepo))
	routes.ConfigureRuns(runSvc)

	reportsSvc := reports.NewService(runSvc, runRepo, capRepo, dimRepo, findingRepo, projectRepo, "bundle-2026.08.0")
	routes.ConfigureReports(reportsSvc)

	t.Cleanup(func() {
		routes.Configure(nil)
		routes.ConfigureRuns(nil)
		routes.ConfigureReports(nil)
	})

	return &reportTestStack{
		dbClient:    dbClient,
		tenantID:    tenantID,
		runRepo:     runRepo,
		capRepo:     capRepo,
		dimRepo:     dimRepo,
		findingRep:  findingRepo,
		projectRep:  projectRepo,
		evidenceRep: evidenceRepo,
	}
}

// putEvidence records the pointer internal/runs.persistEvidence writes once
// an artifact's bytes are safely stored — the thing the read path treats as
// proof that GET /runs/{id}/evidence/{ref} will serve something.
func (s *reportTestStack) putEvidence(t *testing.T, runID, evidenceID string) {
	t.Helper()
	require.NoError(t, s.evidenceRep.Record(context.Background(), db.Evidence{
		RunID:       runID,
		EvidenceID:  evidenceID,
		Kind:        string(models.EvidenceKindAPIResponse),
		S3Key:       "tenants/t/runs/" + runID + "/evidence/" + evidenceID,
		ContentType: "application/json",
		CapturedAt:  time.Now().UTC().Format(time.RFC3339Nano),
		SHA256:      "0000000000000000000000000000000000000000000000000000000000000000",
		SizeBytes:   2,
	}))
}

// sessionToken mints a fresh, real session token for a brand-new user under
// tenantID, via the auth service directly — same pattern newRunsTestStack
// uses (the magic-link HTTP flow itself is covered by auth_test.go).
func (s *reportTestStack) sessionToken(t *testing.T, tenantID string) string {
	t.Helper()
	mailer := &capturingMailer{}
	authSvc := auth.NewService(s.dbClient, mailer, tenantID, "http://localhost:21587")

	email := uniqueTestEmail(t)
	require.NoError(t, authSvc.RequestMagicLink(context.Background(), email))
	token := mailer.lastToken(t)
	_, sessionToken, err := authSvc.VerifyMagicLink(context.Background(), token)
	require.NoError(t, err)
	return sessionToken
}

// seedCompletedRun creates a project, enqueues a run carrying meta (score
// integrity fields), claims and completes it with the given
// score/coverage, and returns the run and project ids. meta.TenantID and
// meta.ProjectID are ignored (set by this method); meta.RunID likewise
// (generated). enqueuedAt lets a test control chronological order for
// TestPreviousProductScore-style assertions.
func (s *reportTestStack) seedCompletedRun(t *testing.T, tenantID string, enqueuedAt time.Time, meta db.Run, score, coverage float64) (runID, projectID string) {
	t.Helper()
	ctx := context.Background()

	projectID = "proj-" + randHex(t)
	require.NoError(t, s.dbClient.PutProject(ctx, db.Project{TenantID: tenantID, ProjectID: projectID, Repo: "https://example.test/repo"}))

	runID = "run-" + randHex(t) + randHex(t)
	meta.TenantID = tenantID
	meta.ProjectID = projectID
	meta.RunID = runID
	meta.EnqueuedAt = enqueuedAt.UTC().Format(time.RFC3339Nano)
	if meta.RunMode == "" {
		// A report can never be JSON-marshalled with an empty run_mode
		// (internal/scoring.ScoreIntegrity.MarshalJSON) — default it here
		// so every report/findings fixture in this file gets a real,
		// exportable report without every call site needing to know that.
		meta.RunMode = string(models.RunModeReplay)
	}
	require.NoError(t, s.runRepo.Enqueue(ctx, meta))

	_, err := s.runRepo.Claim(ctx, projectID, meta.EnqueuedAt, runID)
	require.NoError(t, err)
	_, err = s.runRepo.Complete(ctx, projectID, meta.EnqueuedAt, runID, score, coverage)
	require.NoError(t, err)

	return runID, projectID
}

// putCapability seeds one capability under projectID.
func (s *reportTestStack) putCapability(t *testing.T, projectID, key string, criticality models.Criticality) {
	t.Helper()
	require.NoError(t, s.capRepo.Put(context.Background(), projectID, models.Capability{
		CapabilityKey:      key,
		Name:               key,
		Surface:            models.SurfaceAPI,
		Criticality:        criticality,
		IntendedBehavior:   "does the thing",
		AcceptanceCriteria: []string{"it works"},
		Provenance:         models.ProvenanceAuto,
		ProvenanceActor:    "system",
	}))
}

// putDimensionResults seeds runID's dimension results for one capability.
func (s *reportTestStack) putDimensionResults(t *testing.T, runID, projectID, capKey string, dims []models.DimensionResult) {
	t.Helper()
	require.NoError(t, s.dimRepo.PutCapabilityDimensions(context.Background(), runID, projectID, capKey, time.Now().UTC().Format(time.RFC3339Nano), dims))
}

// putFinding seeds a well-formed finding — non-empty evidence and a
// non-empty recommendation.location, same invariant internal/db.PutFinding
// enforces (AC3) — under projectID with the given fingerprint.
func (s *reportTestStack) putFinding(t *testing.T, projectID, fingerprint, capKey string, dim models.Dimension, severity models.Severity, source models.FindingSource) {
	t.Helper()
	require.NoError(t, s.findingRep.Put(context.Background(), repository.StoredFinding{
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
			Recommendation: models.Recommendation{
				Summary:  "fix the handler",
				Location: "internal/api/widgets.go:42",
			},
			Source: source,
		},
		ProjectID:   projectID,
		Fingerprint: fingerprint,
		State:       "open",
		FirstSeenAt: time.Now().UTC().Format(time.RFC3339Nano),
		LastSeenAt:  time.Now().UTC().Format(time.RFC3339Nano),
	}))
}

// --- small HTTP helpers ---

func getJSON(t *testing.T, client *http.Client, method, url, sessionToken string) (status int, body []byte) {
	t.Helper()
	req, err := http.NewRequest(method, url, nil)
	require.NoError(t, err)
	if sessionToken != "" {
		req.Header.Set("Authorization", "Bearer "+sessionToken)
	}
	resp, err := client.Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	body, err = io.ReadAll(resp.Body)
	require.NoError(t, err)
	return resp.StatusCode, body
}

// requireContainsKeys asserts every one of keys is present at the top
// level of the JSON object in body.
func requireContainsKeys(t *testing.T, body []byte, keys ...string) {
	t.Helper()
	var m map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(body, &m))
	for _, k := range keys {
		_, ok := m[k]
		require.Truef(t, ok, "expected top-level key %q in body: %s", k, body)
	}
}

// --- fixture: one capability scored on functional (one high finding, one
// unconfirmed finding) and reliability (clean), for a single project/run.

type reportFixture struct {
	stack       *reportTestStack
	tenantID    string
	sessionTok  string
	projectID   string
	runID       string
	capKey      string
	highFP      string // scored, functional, severity high
	unconfirmed string // unconfirmed, functional
}

func newReportFixture(t *testing.T) reportFixture {
	t.Helper()
	stack := newReportTestStack(t)
	tenantID := "tenant-a-" + randHex(t)
	session := stack.sessionToken(t, tenantID)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{
		ScoringStrategy:     "step@1",
		SkillBundleVer:      "bundle-fixture",
		ComprehensionMisses: []string{},
	}, 0, 0)

	capKey := "cap-" + randHex(t)
	stack.putCapability(t, projectID, capKey, models.CriticalityHigh)

	highFP := "fp-high-" + randHex(t)
	unconfirmedFP := "fp-unconfirmed-" + randHex(t)
	stack.putFinding(t, projectID, highFP, capKey, models.DimensionFunctional, models.SeverityHigh, models.FindingSourceReproduced)
	stack.putFinding(t, projectID, unconfirmedFP, capKey, models.DimensionFunctional, models.SeverityMedium, models.FindingSourceUnconfirmed)

	stack.putDimensionResults(t, runID, projectID, capKey, []models.DimensionResult{
		{
			CapabilityKey:       capKey,
			Dimension:           models.DimensionFunctional,
			Confidence:          models.ConfidenceTested,
			Rationale:           "exercised the happy and unhappy paths",
			FindingFingerprints: []string{highFP, unconfirmedFP},
		},
		{
			CapabilityKey: capKey,
			Dimension:     models.DimensionReliability,
			Confidence:    models.ConfidenceTested,
			Rationale:     "no errors observed",
		},
	})

	return reportFixture{
		stack: stack, tenantID: tenantID, sessionTok: session,
		projectID: projectID, runID: runID, capKey: capKey,
		highFP: highFP, unconfirmed: unconfirmedFP,
	}
}

// --- AC1 ---

// TestReportAlwaysCarriesCoverageAndRecall enumerates every route whose
// response can contain "product_score" — today, GET /runs/{id}/report and
// GET /runs/{id}/report.json — and asserts each response body also
// contains coverage_percent, recall_estimate_percent and score_integrity
// (docs/CONVENTIONS.md hard invariant 7: "A Product Score is never
// rendered, logged, exported or serialised without Coverage % and the
// recall estimate attached").
func TestReportAlwaysCarriesCoverageAndRecall(t *testing.T) {
	fx := newReportFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	productScoreRoutes := []string{
		srv.URL + "/runs/" + fx.runID + "/report",
		srv.URL + "/runs/" + fx.runID + "/report.json",
	}

	for _, url := range productScoreRoutes {
		status, body := getJSON(t, client, http.MethodGet, url, fx.sessionTok)
		require.Equal(t, http.StatusOK, status, "GET %s: %s", url, body)
		require.Contains(t, string(body), `"product_score"`, "GET %s missing product_score: %s", url, body)
		requireContainsKeys(t, body, "coverage_percent", "recall_estimate_percent", "score_integrity")

		var integrity struct {
			ScoreIntegrity struct {
				CoveragePercent       float64 `json:"coverage_percent"`
				RecallEstimatePercent float64 `json:"recall_estimate_percent"`
			} `json:"score_integrity"`
		}
		require.NoError(t, json.Unmarshal(body, &integrity))
	}
}

// TestReportJSONExport_CarriesRunMode is this task's AC4: the JSON export
// (GET /runs/{id}/report.json) includes run_mode inside the Score Integrity
// block, and it's the actual value persisted on the run — not just present,
// but correct.
func TestReportJSONExport_CarriesRunMode(t *testing.T) {
	stack := newReportTestStack(t)
	tenantID := "tenant-run-mode-" + randHex(t)
	session := stack.sessionToken(t, tenantID)

	runID, projectID := stack.seedCompletedRun(t, tenantID, time.Now(), db.Run{
		ScoringStrategy: "step@1",
		SkillBundleVer:  "bundle-fixture",
		RunMode:         "live",
	}, 0, 0)
	capKey := "cap-run-mode-" + randHex(t)
	stack.putCapability(t, projectID, capKey, models.CriticalityHigh)
	stack.putDimensionResults(t, runID, projectID, capKey, []models.DimensionResult{
		{CapabilityKey: capKey, Dimension: models.DimensionFunctional, Confidence: models.ConfidenceTested, Rationale: "exercised"},
	})

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	for _, url := range []string{srv.URL + "/runs/" + runID + "/report", srv.URL + "/runs/" + runID + "/report.json"} {
		status, body := getJSON(t, client, http.MethodGet, url, session)
		require.Equal(t, http.StatusOK, status, "GET %s: %s", url, body)

		var decoded struct {
			ScoreIntegrity struct {
				RunMode string `json:"run_mode"`
			} `json:"score_integrity"`
		}
		require.NoError(t, json.Unmarshal(body, &decoded))
		require.Equal(t, "live", decoded.ScoreIntegrity.RunMode, "GET %s: score_integrity.run_mode must reflect the run's actual RunMode, not be missing or empty", url)
	}
}

// --- AC2 ---

func TestReportJSONExport_ByteIdenticalPlusExportedAt(t *testing.T) {
	fx := newReportFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	reportStatus, reportBody := getJSON(t, client, http.MethodGet, srv.URL+"/runs/"+fx.runID+"/report", fx.sessionTok)
	require.Equal(t, http.StatusOK, reportStatus)

	exportStatus, exportBody := getJSON(t, client, http.MethodGet, srv.URL+"/runs/"+fx.runID+"/report.json", fx.sessionTok)
	require.Equal(t, http.StatusOK, exportStatus)

	require.True(t, bytes.HasPrefix(exportBody, []byte(`{"exported_at":"`)), "export body should start with exported_at: %s", exportBody)
	require.True(t, len(reportBody) > 0 && reportBody[0] == '{')

	// The export body must be byte-identical to the report body once the
	// spliced-in exported_at field is removed — see
	// routes.writeJSONWithExportedAt's doc comment for how that's
	// guaranteed by construction.
	idx := bytes.IndexByte(exportBody, ',')
	require.Greater(t, idx, 0)
	reconstructed := append([]byte{'{'}, exportBody[idx+1:]...)
	require.Equal(t, string(reportBody), string(reconstructed))

	requireContainsKeys(t, exportBody, "exported_at", "scoring_strategy", "score_integrity")
	var parsed struct {
		ScoringStrategy string `json:"scoring_strategy"`
		ScoreIntegrity  struct {
			SkillsBundleVersion string `json:"skills_bundle_version"`
		} `json:"score_integrity"`
	}
	require.NoError(t, json.Unmarshal(exportBody, &parsed))
	require.Equal(t, "step@1", parsed.ScoringStrategy)
	require.Equal(t, "bundle-fixture", parsed.ScoreIntegrity.SkillsBundleVersion)
}

// --- AC5 ---

func TestReportAndFindings_OtherTenantRunReturns404(t *testing.T) {
	fx := newReportFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	otherTenant := "tenant-b-" + randHex(t)
	otherSession := fx.stack.sessionToken(t, otherTenant)

	for _, url := range []string{
		srv.URL + "/runs/" + fx.runID + "/report",
		srv.URL + "/runs/" + fx.runID + "/report.json",
		srv.URL + "/runs/" + fx.runID + "/findings",
	} {
		status, body := getJSON(t, client, http.MethodGet, url, otherSession)
		require.Equal(t, http.StatusNotFound, status, "GET %s from another tenant should 404: %s", url, body)
	}
}

// --- AC6 ---

// TestReport_OnlyFunctionalAndReliabilityDimensions asserts a report never
// carries a dimension this run never produced — today only functional and
// reliability are exercised (backend/internal/routes/report_test.go /
// api-report-findings scope).
func TestReport_OnlyFunctionalAndReliabilityDimensions(t *testing.T) {
	fx := newReportFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	status, body := getJSON(t, client, http.MethodGet, srv.URL+"/runs/"+fx.runID+"/report", fx.sessionTok)
	require.Equal(t, http.StatusOK, status, "%s", body)

	var report struct {
		DimensionRollups []struct {
			Dimension string `json:"dimension"`
		} `json:"dimension_rollups"`
		Capabilities []struct {
			Dimensions []struct {
				Dimension string `json:"dimension"`
			} `json:"dimensions"`
		} `json:"capabilities"`
	}
	require.NoError(t, json.Unmarshal(body, &report))
	require.NotEmpty(t, report.DimensionRollups)

	allowed := map[string]bool{"functional": true, "reliability": true}
	for _, rollup := range report.DimensionRollups {
		require.Truef(t, allowed[rollup.Dimension], "unexpected dimension %q in dimension_rollups", rollup.Dimension)
	}
	for _, cap := range report.Capabilities {
		for _, d := range cap.Dimensions {
			require.Truef(t, allowed[d.Dimension], "unexpected dimension %q on a capability", d.Dimension)
		}
	}
}
