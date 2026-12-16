package runs

// The rule at the hand-off boundary, end to end: a Critical finding whose
// whole case is a 429 must move no score, and the dimension it was filed
// against must come out of the run as a coverage gap rather than as a clean 5.
//
// The two halves are asserted together on purpose. Each one alone is a
// different way of publishing something the run never observed.

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// turnedAwayFinding is a Critical exactly like the one Example disproved:
// severe, confidently written, and resting entirely on a response that says
// nothing about the product.
func turnedAwayFinding(capKey, evidenceID string) models.Finding {
	f := resultsTestFinding(capKey)
	f.Severity = models.SeverityCritical
	f.FindingType = "turned-away"
	f.Title = "the capability cannot be exercised at all"
	f.Evidence = []models.EvidenceItem{{Kind: models.EvidenceKindAPIResponse, Ref: evidenceID}}
	return f
}

func handoffEvidenceMap(id string, status int, authenticated *bool) map[string]any {
	call := map[string]any{"method": "GET", "path": "/v1/params", "status": status}
	if authenticated != nil {
		call["authenticated"] = *authenticated
	}
	return map[string]any{
		"evidence_id":  id,
		"kind":         "api_response",
		"sha256":       "0000000000000000000000000000000000000000000000000000000000000000",
		"content_type": "text/plain",
		"size_bytes":   12,
		"captured_at":  "2026-08-29T00:00:00Z",
		"summary":      "GET /v1/params → " + string(rune('0'+status/100)) + "xx",
		"body":         "HTTP " + itoa(status),
		"call":         call,
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	digits := ""
	for n > 0 {
		digits = string(rune('0'+n%10)) + digits
		n /= 10
	}
	return digits
}

func ingestTurnedAwayRun(t *testing.T, evidence []map[string]any, findings []models.Finding) []models.DimensionResult {
	t.Helper()
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.NoError(t, err)

	capKey := findings[0].CapabilityKey
	payload := map[string]any{
		"run_id":                   run.RunID,
		"status":                   "completed",
		"capability_map":           map[string]any{"capabilities": []models.Capability{resultsTestCapability(capKey)}},
		"dimension_results":        []models.DimensionResult{resultsTestDimension(capKey, 0)},
		"findings":                 findings,
		"unconfirmed_observations": []models.Finding{},
		"run_mode":                 "replay",
		"evidence":                 evidence,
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

	stored, err := svc.dimensions.ListDimensionResults(ctx, run.RunID)
	require.NoError(t, err)
	require.Len(t, stored, 1)
	return stored
}

func TestIngestResults_ACriticalRestingOnA429IsNeitherScoredNorPassed(t *testing.T) {
	capKey := "api:params:read"
	stored := ingestTurnedAwayRun(t,
		[]map[string]any{handoffEvidenceMap("ev-429", 429, nil)},
		[]models.Finding{turnedAwayFinding(capKey, "ev-429")},
	)

	require.Equal(t, models.ConfidenceBlocked, stored[0].Confidence,
		"a dimension whose only finding was the run being throttled measured nothing")
	require.Contains(t, stored[0].BlockedReason, blockedReasonRateLimited+":")
	require.Empty(t, stored[0].FindingFingerprints,
		"the demoted finding must not be attached to the dimension it can no longer anchor")
}

func TestIngestResults_ACriticalRestingOnAnAnonymous403IsNeitherScoredNorPassed(t *testing.T) {
	anonymous := false
	capKey := "api:invites:send"
	stored := ingestTurnedAwayRun(t,
		[]map[string]any{handoffEvidenceMap("ev-403", 403, &anonymous)},
		[]models.Finding{turnedAwayFinding(capKey, "ev-403")},
	)

	require.Equal(t, models.ConfidenceBlocked, stored[0].Confidence)
	require.Contains(t, stored[0].BlockedReason, blockedReasonIdentityNotSent+":")
}

// The other side of the rule, and the one a regression would break silently:
// a 500 the run reached the product to get is a defect, and nothing here may
// quietly unscore it.
func TestIngestResults_AFindingBackedByARealFailureIsUntouched(t *testing.T) {
	authenticated := true
	capKey := "api:notes:list"
	stored := ingestTurnedAwayRun(t,
		[]map[string]any{handoffEvidenceMap("ev-500", 500, &authenticated)},
		[]models.Finding{turnedAwayFinding(capKey, "ev-500")},
	)

	require.Equal(t, models.ConfidenceTested, stored[0].Confidence)
	require.Len(t, stored[0].FindingFingerprints, 1, "a real defect still anchors its dimension")
}
