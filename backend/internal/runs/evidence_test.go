package runs

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/artifacts"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// capturedArtifact builds one hand-off evidence item the way the runner
// does: the digest is over the body, and the id is the digest's first 32
// hex characters (runner/src/evidence/recorder.ts). Tests that want a
// *mismatched* artifact tamper with the result rather than hand-rolling a
// second, subtly different construction.
func capturedArtifact(body string) map[string]any {
	digest := sha256.Sum256([]byte(body))
	hexDigest := hex.EncodeToString(digest[:])
	return map[string]any{
		"evidence_id":  hexDigest[:32],
		"kind":         "api_response",
		"sha256":       hexDigest,
		"content_type": "application/json",
		"size_bytes":   len(body),
		"captured_at":  "2026-08-11T00:00:00.000Z",
		"summary":      "GET /v1/orders → 200",
		"body":         body,
	}
}

// ingestWithEvidence drives a run from enqueue to a completed hand-off
// carrying evidence, through the real IngestResults path, and returns the
// run plus the store the artifacts landed in.
func ingestWithEvidence(t *testing.T, evidence []map[string]any) (*Service, *artifacts.MemoryStore, string) {
	t.Helper()
	store := artifacts.NewMemoryStore()
	c := newTestClient(t)
	tp := transport.NewHMACHTTP([]byte("test-shared-hmac-secret-do-not-use-in-prod"))
	// Built here rather than through newTestService because the evidence
	// repository must share the *same* client the service writes through —
	// otherwise the test would be reading a different table than the one
	// under test.
	svc := NewService(
		repository.NewRunRepository(c),
		repository.NewEventRepository(c),
		repository.NewProjectRepository(c),
		repository.NewCapabilityRepository(c),
		repository.NewRunCapabilityResultRepository(c),
		repository.NewFindingRepository(c),
		tp,
		WithEvidence(store, repository.NewEvidenceRepository(c)),
	)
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
		[]models.DimensionResult{resultsTestDimension(capKey, 3)},
		nil,
		map[string]any{"evidence": evidence},
	)
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)

	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	_, err = svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)

	return svc, store, run.RunID
}

// The artifact must survive the round trip byte-for-byte. Anything less and
// the digest shown next to it in the report is decoration.
func TestIngestResults_StoresCapturedEvidenceRetrievably(t *testing.T) {
	const body = `GET /v1/orders

HTTP 200 OK
content-type: application/json

{"orders":[]}`

	svc, store, runID := ingestWithEvidence(t, []map[string]any{capturedArtifact(body)})
	ctx := testCtx(t)

	item, stored, err := svc.GetEvidence(ctx, testTenantID, runID, capturedArtifact(body)["evidence_id"].(string))
	require.NoError(t, err)
	require.Equal(t, body, string(stored), "the served bytes must be the captured bytes")

	// The digest is the control plane's own, computed over what it stored —
	// not the number the hand-off claimed. Recomputing it here is the only
	// assertion that distinguishes the two.
	digest := sha256.Sum256(stored)
	require.Equal(t, hex.EncodeToString(digest[:]), item.SHA256)
	require.Equal(t, len(body), item.SizeBytes)
	require.Equal(t, "api_response", item.Kind)

	// The object landed under the run's tenant, from a key the control
	// plane derived — nothing in the hand-off names a location.
	require.Equal(t, []string{artifacts.ObjectKey(testTenantID, runID, item.EvidenceID)}, store.Keys())
}

// A body that does not hash to its own id is either corrupt or not what it
// claims to be. Either way it must not become an artifact a finding can
// cite, because the report would present it as captured evidence.
func TestIngestResults_RefusesEvidenceWhoseBodyDoesNotMatchItsDigest(t *testing.T) {
	tampered := capturedArtifact(`{"orders":[]}`)
	tampered["body"] = `{"orders":[{"id":"injected"}]}`

	svc, store, runID := ingestWithEvidence(t, []map[string]any{tampered})
	ctx := testCtx(t)

	require.Empty(t, store.Keys(), "a mismatched artifact must not be stored")

	listed, err := svc.ListEvidence(ctx, testTenantID, runID)
	require.NoError(t, err)
	require.Empty(t, listed, "a mismatched artifact must not be listed")

	_, _, err = svc.GetEvidence(ctx, testTenantID, runID, tampered["evidence_id"].(string))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// The digest is recomputed rather than copied. An artifact whose body and
// id agree but whose claimed sha256 is a lie is still refused — otherwise
// the field the report shows as proof would be caller-authored.
func TestIngestResults_RefusesEvidenceWithAForgedDigestField(t *testing.T) {
	forged := capturedArtifact(`{"orders":[]}`)
	forged["sha256"] = strings.Repeat("a", 64)

	svc, store, runID := ingestWithEvidence(t, []map[string]any{forged})
	require.Empty(t, store.Keys(), "an artifact whose claimed digest is wrong must not be stored")

	listed, err := svc.ListEvidence(testCtx(t), testTenantID, runID)
	require.NoError(t, err)
	require.Empty(t, listed)
}

// Evidence is scoped to its run's tenant, never to the id. An evidence id
// is a content hash — guessable by construction — so it must not be the
// thing standing between a caller and another tenant's artifact.
func TestGetEvidence_IsScopedToTheOwningRunsTenant(t *testing.T) {
	body := `{"orders":[]}`
	svc, _, runID := ingestWithEvidence(t, []map[string]any{capturedArtifact(body)})
	ctx := testCtx(t)
	evidenceID := capturedArtifact(body)["evidence_id"].(string)

	// Same run, same (correct) evidence id, different tenant.
	_, _, err := svc.GetEvidence(ctx, "tenant-b", runID, evidenceID)
	require.ErrorIs(t, err, apperr.ErrNotFound)

	listErr := func() error {
		_, err := svc.ListEvidence(ctx, "tenant-b", runID)
		return err
	}()
	require.ErrorIs(t, listErr, apperr.ErrNotFound,
		"another tenant must get 404, not an empty list, which would confirm the run exists")
}

// A run with no configured store must report no artifacts rather than
// failing — and must still complete. Losing an assessment because a bucket
// is unset would be a far worse outcome than losing its attachments.
func TestIngestResults_WithoutAnEvidenceStoreStillCompletesAndReportsNoArtifacts(t *testing.T) {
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
		[]models.DimensionResult{resultsTestDimension(capKey, 3)},
		nil,
		map[string]any{"evidence": []map[string]any{capturedArtifact(`{"orders":[]}`)}},
	)
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)
	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	completed, err := svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)
	require.Equal(t, "completed", completed.Status)

	listed, err := svc.ListEvidence(ctx, testTenantID, run.RunID)
	require.NoError(t, err)
	require.Empty(t, listed)
}

// Two findings citing the same exchange must resolve to one artifact —
// the recorder is content-addressed, and a duplicate id arriving twice
// must not produce two divergent objects.
func TestIngestResults_CollapsesADuplicateArtifact(t *testing.T) {
	item := capturedArtifact(`{"orders":[]}`)
	svc, store, runID := ingestWithEvidence(t, []map[string]any{item, item})
	ctx := testCtx(t)

	require.Len(t, store.Keys(), 1)
	listed, err := svc.ListEvidence(ctx, testTenantID, runID)
	require.NoError(t, err)
	require.Len(t, listed, 1)
}

// The recorded call has to survive the hand-off, because it is the thing a
// reader checks a finding's model-authored reproduction_steps against. A
// runner that recorded what it sent and a control plane that dropped it on
// the way to storage is the same as never having recorded it.
func TestIngestResults_PersistsTheCallTheRunnerRecorded(t *testing.T) {
	const body = `POST /api/auth/logout

HTTP 204 No Content`
	artifact := capturedArtifact(body)
	artifact["call"] = map[string]any{
		"method":        "POST",
		"path":          "/api/auth/logout",
		"status":        204,
		"authenticated": true,
	}

	svc, _, runID := ingestWithEvidence(t, []map[string]any{artifact})

	list, err := svc.ListEvidence(testCtx(t), testTenantID, runID)
	require.NoError(t, err)
	require.Len(t, list, 1)

	call := list[0].Call
	require.NotNil(t, call, "the hand-off recorded a call, so storage must keep it")
	require.Equal(t, "POST", call.Method)
	require.Equal(t, "/api/auth/logout", call.Path)
	require.Equal(t, 204, call.Status)
	require.NotNil(t, call.Authenticated)
	require.True(t, *call.Authenticated)
}

// Every run captured before the runner recorded calls. Nothing is stored and
// nothing is claimed — an absent call must not arrive as a zero-valued one,
// which would read as a call to "" that returned 0.
func TestIngestResults_StoresNoCallWhenTheHandoffCarriedNone(t *testing.T) {
	svc, _, runID := ingestWithEvidence(t, []map[string]any{capturedArtifact(`{"orders":[]}`)})

	list, err := svc.ListEvidence(testCtx(t), testTenantID, runID)
	require.NoError(t, err)
	require.Len(t, list, 1)
	require.Nil(t, list[0].Call)
}

// An anonymous call is a recorded fact, and the distinction it carries is the
// whole point of the field: a 401 an unauthenticated caller saw is a different
// claim about the product than a session that failed. false must not collapse
// into absent through DynamoDB's omitempty.
func TestIngestResults_KeepsAnAnonymousCallDistinctFromAnUnrecordedOne(t *testing.T) {
	artifact := capturedArtifact(`{"error":"unauthorized"}`)
	artifact["call"] = map[string]any{
		"method":        "GET",
		"path":          "/api/profile",
		"status":        401,
		"authenticated": false,
	}

	svc, _, runID := ingestWithEvidence(t, []map[string]any{artifact})

	list, err := svc.ListEvidence(testCtx(t), testTenantID, runID)
	require.NoError(t, err)
	require.NotNil(t, list[0].Call)
	require.NotNil(t, list[0].Call.Authenticated)
	require.False(t, *list[0].Call.Authenticated)
}

// #340. A screenshot that lost its call read exactly like one that never had
// one, and the difference is the whole reason the withdrawal is safe: the
// recorder refuses to attribute bytes two actions both produced. Storage has
// to carry that, or a reader is left with a weaker artifact and no reason.
func TestIngestResults_KeepsAWithdrawnCallDistinctFromAnUnrecordedOne(t *testing.T) {
	withdrawn := capturedArtifact(`{"screen":"community-standards"}`)
	withdrawn["call_withdrawn"] = true
	never := capturedArtifact(`{"screen":"home"}`)

	svc, _, runID := ingestWithEvidence(t, []map[string]any{withdrawn, never})

	list, err := svc.ListEvidence(testCtx(t), testTenantID, runID)
	require.NoError(t, err)
	require.Len(t, list, 2)

	byID := map[string]db.Evidence{}
	for _, e := range list {
		byID[e.EvidenceID] = e
	}

	got := byID[withdrawn["evidence_id"].(string)]
	require.Nil(t, got.Call, "a withdrawn call is still no call")
	require.True(t, got.CallWithdrawn, "and the record has to say it was withdrawn")

	other := byID[never["evidence_id"].(string)]
	require.Nil(t, other.Call)
	require.False(t, other.CallWithdrawn, "an artifact that never named a call has withdrawn nothing")
}

// ---------------------------------------------------------------------------
// The dropped-artifact count, on the run rather than one dead exhibit at a
// time.
//
// internal/reports already stamps `retrievable: false` on a finding that cites
// an artifact this run failed to store, so no badge promises bytes nobody has.
// That is the right rendering and the wrong place to learn the total: it is
// discovered by whoever happens to open the finding, and a run that lost every
// artifact it captured looks exactly like a run that captured none until
// someone clicks through. These tests hold the count on the run itself.
// ---------------------------------------------------------------------------

// ingestWithEvidenceReturningRun is ingestWithEvidence's sibling for tests
// that assert on the completed run rather than on the artifact store.
func ingestWithEvidenceReturningRun(t *testing.T, evidence []map[string]any) db.Run {
	t.Helper()
	store := artifacts.NewMemoryStore()
	c := newTestClient(t)
	tp := transport.NewHMACHTTP([]byte("test-shared-hmac-secret-do-not-use-in-prod"))
	svc := NewService(
		repository.NewRunRepository(c),
		repository.NewEventRepository(c),
		repository.NewProjectRepository(c),
		repository.NewCapabilityRepository(c),
		repository.NewRunCapabilityResultRepository(c),
		repository.NewFindingRepository(c),
		tp,
		WithEvidence(store, repository.NewEvidenceRepository(c)),
	)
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
		[]models.DimensionResult{resultsTestDimension(capKey, 3)},
		nil,
		map[string]any{"evidence": evidence},
	)
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)
	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	completed, err := svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)
	return completed
}

// The issue's own failure scenario: a captured artifact exceeds
// MaxArtifactBytes, Put refuses it, and the run completes and reports
// normally. Before this, the only trace was a slog.Warn.
func TestIngestResults_ReportsArtifactsItCouldNotStore(t *testing.T) {
	oversized := capturedArtifact(strings.Repeat("x", artifacts.MaxArtifactBytes+1))
	stored := capturedArtifact(`{"orders":[]}`)

	run := ingestWithEvidenceReturningRun(t, []map[string]any{oversized, stored})

	require.Equal(t, "completed", run.Status, "a storage failure must not lose the assessment")
	notes := strings.Join(run.TestingNotes, " ")
	require.Contains(t, notes, "1 of 2 captured artifact(s) could not be stored",
		"the count and its denominator both belong on the run")
	require.Contains(t, notes, "not an observation about the product",
		"a platform storage gap must not be readable as a defect in what was assessed")
	require.NotContains(t, notes, "does not hash to its own evidence id",
		"a size failure is not a digest mismatch")
}

// A digest mismatch is a different animal from a store that refused bytes:
// it means the runner sent content that does not hash to the name it was sent
// under. It is counted as a drop and called out separately.
func TestIngestResults_CallsOutADigestMismatchSeparately(t *testing.T) {
	tampered := capturedArtifact(`{"orders":[]}`)
	tampered["body"] = `{"orders":[{"id":"injected"}]}`

	run := ingestWithEvidenceReturningRun(t, []map[string]any{tampered})

	notes := strings.Join(run.TestingNotes, " ")
	require.Contains(t, notes, "1 of 1 captured artifact(s) could not be stored")
	require.Contains(t, notes, "1 of them arrived with content that does not hash to its own evidence id")
}

// Silence when there is nothing to report. A note on every run would train a
// reader to skip the one run where it matters.
func TestIngestResults_SaysNothingWhenEveryArtifactWasStored(t *testing.T) {
	run := ingestWithEvidenceReturningRun(t, []map[string]any{capturedArtifact(`{"orders":[]}`)})

	require.NotContains(t, strings.Join(run.TestingNotes, " "), "could not be stored")
}

// A deployment with no bucket configured has no artifacts to lose. Reporting
// every such run as having dropped all of its evidence would make the number
// meaningless in exactly the deployments where it is supposed to read zero.
func TestIngestResults_WithoutAnEvidenceStoreReportsNoDroppedArtifacts(t *testing.T) {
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
		[]models.DimensionResult{resultsTestDimension(capKey, 3)},
		nil,
		map[string]any{"evidence": []map[string]any{capturedArtifact(`{"orders":[]}`)}},
	)
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)
	env := envelope(t, run.RunID, payloadJSON)
	sig2, ts2, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	completed, err := svc.IngestResults(ctx, run.RunID, envJSON, sig2, ts2)
	require.NoError(t, err)
	require.NotContains(t, strings.Join(completed.TestingNotes, " "), "could not be stored")
}

// The runner's own notes are kept, not replaced. The tally is appended to
// whatever the run already said about itself.
func TestIngestResults_KeepsTheRunnersOwnTestingNotes(t *testing.T) {
	oversized := capturedArtifact(strings.Repeat("x", artifacts.MaxArtifactBytes+1))
	run := ingestWithEvidenceReturningRun(t, []map[string]any{oversized})

	require.GreaterOrEqual(t, len(run.TestingNotes), 1)
	require.Contains(t, strings.Join(run.TestingNotes, " "), "could not be stored")
}
