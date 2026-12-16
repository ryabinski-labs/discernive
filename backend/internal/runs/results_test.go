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
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// --- fixture builders — minimal, valid models.Capability/DimensionResult/
// models.Finding values, mirroring internal/scoring's own test fixtures
// (internal/scoring/testhelpers_test.go), duplicated here rather than
// imported since that file lives in package scoring_test.

func resultsTestCapability(key string) models.Capability {
	return models.Capability{
		CapabilityKey:      key,
		Name:               key,
		Surface:            models.SurfaceWeb,
		Criticality:        models.CriticalityHigh,
		IntendedBehavior:   "does the thing it says on the tin",
		AcceptanceCriteria: []string{"the thing happens"},
		Provenance:         models.ProvenanceAuto,
		ProvenanceActor:    "system",
	}
}

// resultsTestDimension builds a clean (0-finding), fully-confident
// dimension result — except its Score, deliberately set to spoofedScore, a
// value only a compromised/misbehaving runner would send: real dimension
// scores are always recomputed server-side from findings via the §6.2
// anchor table (see internal/scoring's package doc and hard invariant 1),
// never trusted off the wire. Every test in this file sets spoofedScore to
// something that would change the Product Score if it were ever read.
func resultsTestDimension(capKey string, spoofedScore int) models.DimensionResult {
	return models.DimensionResult{
		CapabilityKey: capKey,
		Dimension:     models.DimensionFunctional,
		Score:         spoofedScore,
		Confidence:    models.ConfidenceTested,
		Rationale:     "evaluated against acceptance criteria",
	}
}

func resultsTestFinding(capKey string) models.Finding {
	return models.Finding{
		CapabilityKey:    capKey,
		Dimension:        models.DimensionFunctional,
		FindingType:      "test-finding",
		Severity:         models.SeverityHigh,
		Title:            "a defect",
		UserImpact:       "a real user is affected",
		Location:         models.Location{Kind: models.LocationKindRoute, Value: "/" + capKey},
		ExpectedBehavior: "expected behavior",
		ObservedBehavior: "observed behavior",
		Evidence: []models.EvidenceItem{
			{Kind: models.EvidenceKindLog, Ref: "evidence/1.log"},
		},
		Recommendation: models.Recommendation{
			Summary:  "fix the thing",
			Location: "/" + capKey,
		},
		Source:     models.FindingSourceReproduced,
		Confidence: models.ConfidenceTested,
		ReproductionSteps: []string{
			"do the thing",
		},
	}
}

// resultsPayloadMap builds the exact wire shape POST /internal/runs/{id}/results
// accepts, as a map (not the unexported resultsPayload struct) so a test
// can freely add fields resultsPayload doesn't declare — e.g. a spoofed
// top-level product_score/coverage_percent, proving IngestResults's strict
// decode target has no field for a runner to smuggle a final number
// through.
func resultsPayloadMap(runID string, caps []models.Capability, dims []models.DimensionResult, findings []models.Finding, extra map[string]any) map[string]any {
	payload := map[string]any{
		"run_id":                   runID,
		"status":                   "completed",
		"capability_map":           map[string]any{"capabilities": caps},
		"dimension_results":        dims,
		"findings":                 findings,
		"unconfirmed_observations": []models.Finding{},
		"run_mode":                 "replay",
	}
	for k, v := range extra {
		payload[k] = v
	}
	return payload
}

// --- AC3: the persisted score/coverage equal internal/scoring.Score's own
// output over the persisted capabilities/dimension-results/findings, and a
// runner cannot move that number by any means this endpoint's wire shape
// offers: neither a spoofed top-level product_score/coverage_percent field
// (resultsPayload has no such field to decode into) nor a spoofed
// DimensionResult.Score (recomputed from findings, never trusted off the
// wire — see internal/scoring's package doc, docs/CONVENTIONS.md hard
// invariant 1).

func TestIngestResults_ScoreMatchesScoringComputationAndIgnoresSpoofedNumbers(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	// queued -> running (IngestResults's own completion transition requires
	// this, exactly as a real runner-executed run would already be).
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	capKey := "cap-1"
	caps := []models.Capability{resultsTestCapability(capKey)}
	// spoofedScore=999: an obviously-wrong, out-of-range dimension score no
	// real anchor-table computation could ever produce (scores are 0-5) —
	// if this ever leaked into the Product Score, the assertion below
	// would fail loudly rather than by coincidence matching the real value.
	dims := []models.DimensionResult{resultsTestDimension(capKey, 999)}
	var findings []models.Finding // 0 findings: a clean, fully-tested dimension.

	payload := resultsPayloadMap(run.RunID, caps, dims, findings, map[string]any{
		// Spoofed top-level fields: resultsPayload (the strict decode
		// target IngestResults actually unmarshals into) has no
		// product_score/coverage_percent field at all, so these are
		// silently dropped by json.Unmarshal — never read, never
		// persisted. Set to something wildly different from the real
		// computed value so a regression that ever wired this field up
		// would be caught immediately.
		"product_score":      1.0,
		"coverage_percent":   1.0,
		"termination_reason": "completed",
		"target_env_status":  "ready",
		"recall":             map[string]any{"misses": []map[string]any{{"identifier": "GET /unmapped"}}},
		"budget":             map[string]any{"max_budget_usd": 8.0, "spent_usd": 3.25},
		"degraded_phases":    []map[string]any{{"phase": "recall", "reason": "crawl unavailable"}},
		"testing_notes":      []string{"Non-destructive scope applied."},
	})
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)

	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	completed, err := svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusCompleted, completed.Status)

	// Independently compute the expected score/coverage via
	// internal/scoring.Score over the SAME semantic content that was
	// submitted — this is a value this test built itself, not read back
	// from what the service just persisted, so it cannot pass by
	// tautology. The spoofed DimensionResult.Score (999) is included
	// verbatim: scoring.Score is documented to ignore it and recompute
	// from findings/confidence, so passing it through unmodified here
	// only strengthens the assertion — if scoring.Score ever started
	// trusting it, this expected value would also come out wrong (999 is
	// far outside any valid 0-100 product score), not accidentally right.
	expected, err := scoring.Score(scoring.Input{
		Capabilities:     caps,
		DimensionResults: dims,
		Findings:         findings,
	})
	require.NoError(t, err)

	require.NotNil(t, expected.ProductScore, "this fixture scores; a withheld score would make the spoof check vacuous")
	require.Equal(t, *expected.ProductScore, completed.Score,
		"persisted run.Score must equal internal/scoring.Score's own computation, not the spoofed top-level product_score field")
	require.Equal(t, expected.CoveragePercent, completed.Coverage,
		"persisted run.Coverage must equal internal/scoring.Score's own computation, not the spoofed top-level coverage_percent field")

	// Belt and suspenders: the persisted values must NOT equal either
	// spoofed number (guards against a future scoring.Score change that
	// coincidentally also produces 1.0, which would otherwise mask a
	// reintroduced spoofing vulnerability).
	require.NotEqual(t, 1.0, completed.Score)
	require.NotEqual(t, 1.0, completed.Coverage)
	require.Greater(t, *expected.ProductScore, 1.0, "sanity: the real computed score must differ from the spoofed value for this assertion to mean anything")
	require.Equal(t, []string{"GET /unmapped"}, completed.ComprehensionMisses)
	require.Equal(t, 8.0, completed.BudgetMaxUsd)
	require.Equal(t, 3.25, completed.BudgetSpentUsd)
	require.Equal(t, "completed", completed.TerminationReason)
	require.Equal(t, "ready", completed.TargetEnvStatus)
	require.Len(t, completed.DegradedPhases, 1)
	require.NotEmpty(t, completed.ResultsDigest)

	// A retry uses a fresh signed envelope/nonce but the same result payload.
	// It converges to the original completion instead of conflicting or
	// applying the result twice.
	retryEnv := envelope(t, run.RunID, payloadJSON)
	retrySig, retryTS, err := tp.Sign(context.Background(), retryEnv)
	require.NoError(t, err)
	retryJSON, err := json.Marshal(retryEnv)
	require.NoError(t, err)
	retried, err := svc.IngestResults(ctx, run.RunID, retryJSON, retrySig, retryTS)
	require.NoError(t, err)
	require.Equal(t, completed.RunID, retried.RunID)
	require.Equal(t, completed.ResultsDigest, retried.ResultsDigest)
}

// TestIngestResults_PersistsEveryFindingAndDimensionResult covers the
// "persist through the existing repositories" half of AC2/AC3: a valid
// envelope's capabilities, dimension results and findings (scored and
// unconfirmed alike) are all readable back through the same repositories
// internal/reports.Service reads from.
func TestIngestResults_PersistsEveryFindingAndDimensionResult(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	capKey := "cap-2"
	caps := []models.Capability{resultsTestCapability(capKey)}
	dims := []models.DimensionResult{resultsTestDimension(capKey, 0)}
	findings := []models.Finding{resultsTestFinding(capKey)}
	unconfirmed := []models.Finding{}
	f2 := resultsTestFinding(capKey)
	// A distinct FindingType (repository.Fingerprint's identity is
	// CapabilityKey+Dimension+FindingType+Location) so this doesn't
	// collide with the scored finding above and silently overwrite it —
	// they must persist as two separate rows.
	f2.FindingType = "test-finding-unconfirmed"
	f2.Source = models.FindingSourceUnconfirmed
	f2.ReproductionSteps = nil
	unconfirmed = append(unconfirmed, f2)

	payload := map[string]any{
		"run_id":                   run.RunID,
		"status":                   "completed",
		"capability_map":           map[string]any{"capabilities": caps},
		"dimension_results":        dims,
		"findings":                 findings,
		"unconfirmed_observations": unconfirmed,
		"run_mode":                 "live",
	}
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)
	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	completed, err := svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusCompleted, completed.Status)

	storedCaps, err := svc.capabilities.List(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, storedCaps, 1)
	require.Equal(t, capKey, storedCaps[0].CapabilityKey)

	storedDims, err := svc.dimensions.ListDimensionResults(ctx, run.RunID)
	require.NoError(t, err)
	require.Len(t, storedDims, 1)
	require.Equal(t, capKey, storedDims[0].CapabilityKey)
	require.Len(t, storedDims[0].FindingFingerprints, 1, "the scored finding's fingerprint must be attached to its dimension result")

	allFindings, err := svc.findings.List(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, allFindings, 2, "both the scored finding and the unconfirmed observation must be persisted")

	snapshotCaps, err := svc.dimensions.ListCapabilitySnapshots(ctx, run.RunID)
	require.NoError(t, err)
	require.Len(t, snapshotCaps, 1)
	require.Equal(t, caps[0].Name, snapshotCaps[0].Name)
	snapshotFindings, err := svc.dimensions.ListFindingSnapshots(ctx, run.RunID)
	require.NoError(t, err)
	require.Len(t, snapshotFindings, 2)

	// Current project projections may evolve, but the completed run snapshot
	// remains unchanged.
	changedCap := caps[0]
	changedCap.Name = "renamed after the run"
	require.NoError(t, svc.capabilities.Put(ctx, projectID, changedCap))
	snapshotCaps, err = svc.dimensions.ListCapabilitySnapshots(ctx, run.RunID)
	require.NoError(t, err)
	require.Equal(t, caps[0].Name, snapshotCaps[0].Name)
}

func TestIngestResults_RejectsEmptyAssessmentBeforePersistence(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	payload := resultsPayloadMap(run.RunID, nil, nil, nil, nil)
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)
	env := envelope(t, run.RunID, payloadJSON)
	sig, ts, err = tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	_, err = svc.IngestResults(ctx, run.RunID, envJSON, sig, ts)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	assertNothingPersistedForResults(t, ctx, svc, projectID, run.RunID, db.RunStatusRunning)
}

func TestIngestResults_RejectsInconsistentAssessmentReferences(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(map[string]any, string)
	}{
		{
			name: "payload run id mismatch",
			mutate: func(payload map[string]any, _ string) {
				payload["run_id"] = "different-run"
			},
		},
		{
			name: "non-completed status",
			mutate: func(payload map[string]any, _ string) {
				payload["status"] = "failed"
			},
		},
		{
			name: "no dimension results",
			mutate: func(payload map[string]any, _ string) {
				payload["dimension_results"] = []models.DimensionResult{}
			},
		},
		{
			name: "duplicate capability",
			mutate: func(payload map[string]any, capKey string) {
				capability := resultsTestCapability(capKey)
				payload["capability_map"] = map[string]any{"capabilities": []models.Capability{capability, capability}}
			},
		},
		{
			name: "dimension references unknown capability",
			mutate: func(payload map[string]any, _ string) {
				payload["dimension_results"] = []models.DimensionResult{resultsTestDimension("unknown-capability", 0)}
			},
		},
		{
			name: "capability has no dimension result",
			mutate: func(payload map[string]any, capKey string) {
				payload["capability_map"] = map[string]any{"capabilities": []models.Capability{
					resultsTestCapability(capKey), resultsTestCapability("cap-without-dimension"),
				}}
			},
		},
		{
			name: "finding references unknown capability",
			mutate: func(payload map[string]any, _ string) {
				payload["findings"] = []models.Finding{resultsTestFinding("unknown-capability")}
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			svc, c, tp := newTestService(t)
			ctx := testCtx(t)
			projectID := uniqueID(t, "project")
			mustCreateProject(t, ctx, c, testTenantID, projectID)
			run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
			require.NoError(t, err)
			body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
			_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
			require.NoError(t, err)

			capKey := "cap-validated"
			payload := resultsPayloadMap(
				run.RunID,
				[]models.Capability{resultsTestCapability(capKey)},
				[]models.DimensionResult{resultsTestDimension(capKey, 0)},
				nil,
				nil,
			)
			tc.mutate(payload, capKey)
			payloadJSON, err := json.Marshal(payload)
			require.NoError(t, err)
			env := envelope(t, run.RunID, payloadJSON)
			sig, ts, err = tp.Sign(context.Background(), env)
			require.NoError(t, err)
			envJSON, err := json.Marshal(env)
			require.NoError(t, err)

			_, err = svc.IngestResults(ctx, run.RunID, envJSON, sig, ts)
			require.ErrorIs(t, err, apperr.ErrInvalidInput)
			assertNothingPersistedForResults(t, ctx, svc, projectID, run.RunID, db.RunStatusRunning)
		})
	}
}

// --- AC2: unauthorized /results requests persist nothing ---

func TestIngestResults_UnsignedRequestIsUnauthorizedAndPersistsNothing(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	capKey := "cap-3"
	payload := resultsPayloadMap(
		run.RunID,
		[]models.Capability{resultsTestCapability(capKey)},
		[]models.DimensionResult{resultsTestDimension(capKey, 0)},
		[]models.Finding{resultsTestFinding(capKey)},
		nil,
	)
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)
	env := envelope(t, run.RunID, payloadJSON)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	_, err = svc.IngestResults(ctx, run.RunID, envJSON, "", "")
	require.ErrorIs(t, err, apperr.ErrUnauthorized)

	assertNothingPersistedForResults(t, ctx, svc, projectID, run.RunID, db.RunStatusQueued)
}

func TestIngestResults_MalformedEnvelopeIsUnauthorizedAndPersistsNothing(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	// Not even valid JSON — env unmarshal itself must fail before any
	// signature is checked.
	_, err = svc.IngestResults(ctx, run.RunID, []byte("{not json"), "some-signature", "1700000000")
	require.ErrorIs(t, err, apperr.ErrUnauthorized)

	assertNothingPersistedForResults(t, ctx, svc, projectID, run.RunID, db.RunStatusQueued)
}

func TestIngestResults_MutatedSignatureIsUnauthorizedAndPersistsNothing(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	capKey := "cap-4"
	payload := resultsPayloadMap(
		run.RunID,
		[]models.Capability{resultsTestCapability(capKey)},
		[]models.DimensionResult{resultsTestDimension(capKey, 0)},
		[]models.Finding{resultsTestFinding(capKey)},
		nil,
	)
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)
	env := envelope(t, run.RunID, payloadJSON)
	realSig, realTS, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	mutated := []byte(realSig)
	mutated[0] ^= 1
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	_, err = svc.IngestResults(ctx, run.RunID, envJSON, string(mutated), realTS)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)

	// This run was already driven to "running" above (unlike the other two
	// persists-nothing tests, which use a freshly-"queued" run) — proving
	// a rejected /results call doesn't even flip status forward to
	// "completed", not just that it doesn't move backward.
	assertNothingPersistedForResults(t, ctx, svc, projectID, run.RunID, db.RunStatusRunning)
}

// assertNothingPersistedForResults confirms a rejected /results call left
// no capability, dimension-result or finding row behind, and the run's
// status is exactly wantStatus (unchanged by the attempt).
func assertNothingPersistedForResults(t *testing.T, ctx context.Context, svc *Service, projectID, runID, wantStatus string) {
	t.Helper()

	caps, err := svc.capabilities.List(ctx, projectID)
	require.NoError(t, err)
	require.Empty(t, caps)

	dims, err := svc.dimensions.ListDimensionResults(ctx, runID)
	require.NoError(t, err)
	require.Empty(t, dims)

	findingsList, err := svc.findings.List(ctx, projectID)
	require.NoError(t, err)
	require.Empty(t, findingsList)

	run, err := svc.runs.GetByID(ctx, runID)
	require.NoError(t, err)
	require.Equal(t, wantStatus, run.Status)
}

// envelope builds an unsigned transport.Envelope for runID/payloadJSON —
// the caller signs it (or deliberately doesn't, for an unauthorized test).
func envelope(t *testing.T, runID string, payloadJSON []byte) transport.Envelope {
	t.Helper()
	return transport.Envelope{
		Version:  transport.Version,
		RunID:    envelopeRunID(runID),
		IssuedAt: time.Now().Unix(),
		Nonce:    uniqueID(t, "nonce"),
		Payload:  payloadJSON,
	}
}

// The scope preset, ceilings and selection counts have to survive the hand-off
// and land on the run, because the report reads them from there. Re-deriving
// them from the project at report time would let a later project edit rewrite
// what a finished run says it did.
func TestIngestResults_PersistsTheEffectiveConfigTheRunnerEnforced(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	capKey := "cap-1"
	payload := resultsPayloadMap(run.RunID,
		[]models.Capability{resultsTestCapability(capKey)},
		[]models.DimensionResult{resultsTestDimension(capKey, 4)},
		nil,
		map[string]any{
			"termination_reason": "completed",
			"target_env_status":  "ready",
			"budget":             map[string]any{"max_budget_usd": 6.0, "spent_usd": 2.1},
			"effective_config": map[string]any{
				"scope_preset":              "quick",
				"max_budget_usd":            6.0,
				"max_turns":                 120,
				"timebox_minutes":           20,
				"capabilities_mapped":       67,
				"capabilities_selected":     4,
				"capabilities_out_of_scope": 63,
				"selected_criticality":      "critical",
			},
		})
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)

	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	completed, err := svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)

	require.NotNil(t, completed.EffectiveConfig)
	require.Equal(t, "quick", completed.EffectiveConfig.ScopePreset)
	require.Equal(t, 120, completed.EffectiveConfig.MaxTurns)
	require.Equal(t, 20, completed.EffectiveConfig.TimeboxMinutes)
	require.Equal(t, 67, completed.EffectiveConfig.CapabilitiesMapped)
	require.Equal(t, 4, completed.EffectiveConfig.CapabilitiesSelected)
	require.Equal(t, 63, completed.EffectiveConfig.CapabilitiesOutOfScope)
	require.Equal(t, "critical", completed.EffectiveConfig.SelectedCriticality)
}

// A runner that predates the field posts a hand-off without it. That must
// leave the run saying "not recorded", not "selected 0 of 0 capabilities".
func TestIngestResults_LeavesTheEffectiveConfigUnsetWhenTheHandoffOmitsIt(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	capKey := "cap-1"
	payload := resultsPayloadMap(run.RunID,
		[]models.Capability{resultsTestCapability(capKey)},
		[]models.DimensionResult{resultsTestDimension(capKey, 4)},
		nil,
		map[string]any{"termination_reason": "completed", "target_env_status": "ready"})
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)

	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	completed, err := svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)
	require.Nil(t, completed.EffectiveConfig)
}

// The runner has always sent budget.enforcement in the hand-off — which of
// its two contracts the ceiling was held under — and the backend read past
// it, storing the two numbers alone. That left monitor.BudgetBreachCheck
// unable to tell an intentional overrun under `continue` from a hard limit
// that leaked under `stop`, so it alerted on both. This is the field that
// separates them arriving.
func TestIngestResults_PersistsWhichContractTheCeilingWasHeldUnder(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	capKey := "cap-1"
	payload := resultsPayloadMap(run.RunID,
		[]models.Capability{resultsTestCapability(capKey)},
		[]models.DimensionResult{resultsTestDimension(capKey, 4)},
		nil,
		map[string]any{
			"termination_reason": "completed",
			"target_env_status":  "ready",
			// The shape and the numbers of run
			// e315b7bb1f650ee2c2fd38acd5013d6b: past its ceiling, on
			// purpose, under the runner's default mode.
			"budget": map[string]any{"max_budget_usd": 8.0, "spent_usd": 8.54, "enforcement": "continue"},
		})
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)

	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	completed, err := svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)

	require.Equal(t, "continue", completed.BudgetEnforcement)
	require.Equal(t, 8.0, completed.BudgetMaxUsd)
	require.Equal(t, 8.54, completed.BudgetSpentUsd)

	// Read back rather than only off the returned struct: the alert reads
	// the stored item, so a field set in memory and never written would
	// leave the check exactly as blind as before.
	stored, err := c.GetRunByID(ctx, run.RunID)
	require.NoError(t, err)
	require.Equal(t, "continue", stored.BudgetEnforcement)
}

// A hand-off predating the field must read back empty rather than as either
// mode — see db.Run.BudgetEnforcement. The alert's own tests pin what empty
// then means to it.
func TestIngestResults_LeavesTheEnforcementUnsetWhenTheHandoffOmitsIt(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	capKey := "cap-1"
	payload := resultsPayloadMap(run.RunID,
		[]models.Capability{resultsTestCapability(capKey)},
		[]models.DimensionResult{resultsTestDimension(capKey, 4)},
		nil,
		map[string]any{
			"termination_reason": "completed",
			"target_env_status":  "ready",
			"budget":             map[string]any{"max_budget_usd": 8.0, "spent_usd": 3.25},
		})
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)

	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	completed, err := svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)
	require.Empty(t, completed.BudgetEnforcement)
}

// The runner has emitted `mobile_bringup` on every mobile hand-off since the
// bring-up clock landed, and this side read past it. So the only wall-clock
// terms NFR-M3 has ever been quoted against are ADR 0042's hand-taken spike
// measurements, while every production mobile run measured the same thing and
// threw it away at this boundary. A field produced and never read is not a
// measurement — this is the read arriving.
func TestIngestResults_PersistsWhatReachingTheAppOnADeviceCost(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	capKey := "cap-1"
	payload := resultsPayloadMap(run.RunID,
		[]models.Capability{resultsTestCapability(capKey)},
		[]models.DimensionResult{resultsTestDimension(capKey, 4)},
		nil,
		map[string]any{
			"termination_reason": "completed",
			"target_env_status":  "ready",
			// ADR 0042 measurement 9's shape, in the units the runner sends:
			// one bring-up, an emulator that took 102.6 s to boot, a 40.2 s
			// install and a 12.2 s launch.
			"mobile_bringup": map[string]any{
				"ceiling_ms":      900000,
				"bring_ups":       1,
				"elapsed_ms":      673866,
				"overrun_ms":      0,
				"ceiling_reached": false,
				"enforcement":     "continue",
				"stages": map[string]any{
					"device.acquire": 102604,
					"app.install":    40223,
					"app.launch":     12178,
				},
			},
		})
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)

	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	completed, err := svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)
	require.NotNil(t, completed.MobileBringUp)
	require.Equal(t, 1, completed.MobileBringUp.BringUps)
	require.Equal(t, int64(673866), completed.MobileBringUp.ElapsedMs)

	// Read back, not just off the returned struct: a field set in memory and
	// never written leaves the report exactly as blind as before.
	stored, err := c.GetRunByID(ctx, run.RunID)
	require.NoError(t, err)
	require.NotNil(t, stored.MobileBringUp)
	require.False(t, stored.MobileBringUp.CeilingReached)
	require.Equal(t, "continue", stored.MobileBringUp.Enforcement)
	// The per-stage split is the part a budget is actually planned against —
	// ADR 0042's finding was that install at 40 s is an order of magnitude
	// larger than the uninstall beside it, which only a stage breakdown shows.
	require.Equal(t, int64(102604), stored.MobileBringUp.Stages["device.acquire"])
	require.Equal(t, int64(40223), stored.MobileBringUp.Stages["app.install"])
	// A stage no bring-up ran is absent, not zero: this run supplied a binary,
	// so it never built one, and a 0 would read as a build that took no time.
	_, built := stored.MobileBringUp.Stages["build"]
	require.False(t, built)
}

// A web run brings no device up, and must not read back as one that brought a
// device up and measured zero.
//
// This pins the round trip and deliberately does not claim more: a nil pointer
// written unconditionally would also read back nil, so removing
// SetRunResultMetadata's guard leaves this test passing. The guard is about
// what lands on the item, not about what a reader sees, and saying otherwise
// here would be a test comment asserting coverage the test does not have.
func TestIngestResults_LeavesTheBringUpUnsetWhenNoDeviceWasEverBroughtUp(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	capKey := "cap-1"
	payload := resultsPayloadMap(run.RunID,
		[]models.Capability{resultsTestCapability(capKey)},
		[]models.DimensionResult{resultsTestDimension(capKey, 4)},
		nil,
		map[string]any{"termination_reason": "completed", "target_env_status": "ready"})
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)

	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	completed, err := svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)
	require.Nil(t, completed.MobileBringUp)

	stored, err := c.GetRunByID(ctx, run.RunID)
	require.NoError(t, err)
	require.Nil(t, stored.MobileBringUp)
}
