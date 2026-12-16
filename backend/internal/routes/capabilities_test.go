package routes_test

import (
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

	"github.com/ryabinski-labs/discernive/backend/internal/auth"
	"github.com/ryabinski-labs/discernive/backend/internal/capabilities"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
)

// capabilitiesTestStack is a real, DynamoDB-Local-backed auth.Service +
// capabilities.Service stack, wired into internal/routes exactly as
// cmd/api's run() does. Skips (not fails) if DynamoDB Local isn't
// reachable, per docs/CONVENTIONS.md. Mirrors newRunsTestStack/
// newReportTestStack's established pattern in this package.
type capabilitiesTestStack struct {
	dbClient *db.Client
	capRepo  *repository.CapabilityRepository
}

func newCapabilitiesTestStack(t *testing.T) *capabilitiesTestStack {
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

	mailer := &capturingMailer{}
	authSvc := auth.NewService(dbClient, mailer, "capabilities-test-tenant-"+randHex(t), "http://localhost:21587")
	routes.Configure(authSvc)

	capRepo := repository.NewCapabilityRepository(dbClient)
	svc, err := capabilities.NewService(capRepo, repository.NewProjectRepository(dbClient))
	require.NoError(t, err)
	routes.ConfigureCapabilities(svc)

	t.Cleanup(func() {
		routes.Configure(nil)
		routes.ConfigureCapabilities(nil)
	})

	return &capabilitiesTestStack{dbClient: dbClient, capRepo: capRepo}
}

// sessionToken mints a fresh, real session token for a brand-new user under
// tenantID — same pattern as newReportTestStack.sessionToken.
func (s *capabilitiesTestStack) sessionToken(t *testing.T, tenantID string) string {
	t.Helper()
	return s.sessionTokenAs(t, tenantID, uniqueTestEmail(t))
}

// sessionTokenAs is sessionToken for a test that has to know which address the
// session belongs to — the agent-session withholding is keyed on exactly that.
// Mirrors newRunsTestStackAs.
func (s *capabilitiesTestStack) sessionTokenAs(t *testing.T, tenantID, email string) string {
	t.Helper()
	mailer := &capturingMailer{}
	authSvc := auth.NewService(s.dbClient, mailer, tenantID, "http://localhost:21587")

	require.NoError(t, authSvc.RequestMagicLink(context.Background(), email))
	token := mailer.lastToken(t)
	_, sessionToken, err := authSvc.VerifyMagicLink(context.Background(), token)
	require.NoError(t, err)
	return sessionToken
}

func readBody(t *testing.T, resp *http.Response) []byte {
	t.Helper()
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	return raw
}

// --- wire shapes this test file decodes responses into ---

type capabilityWire struct {
	ID                  string `json:"id"`
	CapabilityKey       string `json:"capability_key"`
	Name                string `json:"name"`
	Description         string `json:"description"`
	Criticality         string `json:"criticality"`
	Provenance          string `json:"provenance"`
	ProvenanceActor     string `json:"provenance_actor"`
	ExclusionReason     string `json:"exclusion_reason"`
	Removed             bool   `json:"removed"`
	ExcludedFromScoring bool   `json:"excluded_from_scoring"`
}

type capabilityMapWire struct {
	Capabilities []capabilityWire `json:"capabilities"`
	EditCounts   struct {
		Added   int `json:"added"`
		Removed int `json:"removed"`
		Edited  int `json:"edited"`
	} `json:"edit_counts"`
}

type capabilityHistoryEntryWire struct {
	Provenance          string `json:"provenance"`
	Actor               string `json:"actor"`
	Timestamp           string `json:"timestamp"`
	Removed             bool   `json:"removed"`
	ExcludedFromScoring bool   `json:"excluded_from_scoring"`
	Reason              string `json:"reason"`
}

type errorEnvelopeWithDetails struct {
	Error struct {
		Code    string         `json:"code"`
		Message string         `json:"message"`
		Details map[string]any `json:"details"`
	} `json:"error"`
}

// validCapabilityMapBody builds a request body that validates against
// runner/src/schemas/capability_map.schema.json: one auto-provenance
// capability, addressable by capKey.
func validCapabilityMapBody(capKey string) map[string]any {
	return map[string]any{
		"product_summary": "A task-tracking SaaS.",
		"detected_stack":  map[string]any{},
		"capabilities": []map[string]any{
			{
				"capability_key":      capKey,
				"name":                "Create task",
				"surface":             "api",
				"entry_points":        []string{"POST /api/tasks"},
				"criticality":         "high",
				"intended_behavior":   "POST /api/tasks creates a task.",
				"acceptance_criteria": []string{"A valid POST returns 201."},
				"provenance":          "auto",
				"provenance_actor":    "system",
				"provenance_at":       "2026-08-01T09:00:00Z",
			},
		},
	}
}

// seedCapability POSTs a valid single-capability map and returns its id.
func seedCapability(t *testing.T, client *http.Client, srv, sessionToken, projectID, capKey string) string {
	t.Helper()
	resp := doProjectRequest(t, client, http.MethodPost, srv+"/projects/"+projectID+"/capabilities", sessionToken, validCapabilityMapBody(capKey))
	defer func() { _ = resp.Body.Close() }() // readBody also closes it; a second Close() is a harmless no-op, and this satisfies bodyclose's same-function-closes-it check
	raw := readBody(t, resp)
	require.Equal(t, http.StatusCreated, resp.StatusCode, "body: %s", raw)

	var m capabilityMapWire
	require.NoError(t, json.Unmarshal(raw, &m))
	for _, c := range m.Capabilities {
		if c.CapabilityKey == capKey {
			return c.ID
		}
	}
	t.Fatalf("seeded capability %q not found in response: %s", capKey, raw)
	return ""
}

// --- AC1: DELETE without a non-empty reason is 400; with one it soft-
// removes and the capability stays visible, marked removed, with reason
// and actor. ---

func TestCapabilitiesHTTP_DeleteRequiresReason(t *testing.T) {
	stack := newCapabilitiesTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	tenantID := "tenant-" + randHex(t)
	session := stack.sessionToken(t, tenantID)
	projectID := createTestProject(t, stack.dbClient, tenantID)
	capID := seedCapability(t, client, srv.URL, session, projectID, "api:/x:cap-"+randHex(t))

	// No body at all.
	resp := doProjectRequest(t, client, http.MethodDelete, srv.URL+"/capabilities/"+capID, session, nil)
	defer func() { _ = resp.Body.Close() }() // readBody also closes it; a second Close() is a harmless no-op, and this satisfies bodyclose's same-function-closes-it check
	raw := readBody(t, resp)
	require.Equal(t, http.StatusBadRequest, resp.StatusCode, "body: %s", raw)

	// Explicit empty reason.
	resp = doProjectRequest(t, client, http.MethodDelete, srv.URL+"/capabilities/"+capID, session, map[string]any{"reason": ""})
	defer func() { _ = resp.Body.Close() }()
	raw = readBody(t, resp)
	require.Equal(t, http.StatusBadRequest, resp.StatusCode, "body: %s", raw)
}

func TestCapabilitiesHTTP_DeleteWithReasonSoftRemovesAndStaysVisible(t *testing.T) {
	stack := newCapabilitiesTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	tenantID := "tenant-" + randHex(t)
	session := stack.sessionToken(t, tenantID)
	projectID := createTestProject(t, stack.dbClient, tenantID)
	capKey := "api:/x:cap-" + randHex(t)
	capID := seedCapability(t, client, srv.URL, session, projectID, capKey)

	resp := doProjectRequest(t, client, http.MethodDelete, srv.URL+"/capabilities/"+capID, session, map[string]any{"reason": "duplicate of another capability"})
	defer func() { _ = resp.Body.Close() }()
	raw := readBody(t, resp)
	require.Equal(t, http.StatusOK, resp.StatusCode, "body: %s", raw)

	var deleted capabilityWire
	require.NoError(t, json.Unmarshal(raw, &deleted))
	require.True(t, deleted.Removed)
	require.True(t, deleted.ExcludedFromScoring)
	require.Equal(t, "duplicate of another capability", deleted.ExclusionReason)

	// Still present in GET /projects/{id}/capabilities, marked removed with
	// its reason and actor.
	status, body := getJSON(t, client, http.MethodGet, srv.URL+"/projects/"+projectID+"/capabilities", session)
	require.Equal(t, http.StatusOK, status, "%s", body)
	var m capabilityMapWire
	require.NoError(t, json.Unmarshal(body, &m))
	require.Len(t, m.Capabilities, 1)
	require.Equal(t, capKey, m.Capabilities[0].CapabilityKey)
	require.True(t, m.Capabilities[0].Removed)
	require.True(t, m.Capabilities[0].ExcludedFromScoring)
	require.Equal(t, "duplicate of another capability", m.Capabilities[0].ExclusionReason)
	require.NotEmpty(t, m.Capabilities[0].ProvenanceActor)
}

// --- AC2: GET returns edit_counts with added, removed and edited totals. ---

func TestCapabilitiesHTTP_EditCounts(t *testing.T) {
	stack := newCapabilitiesTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	tenantID := "tenant-" + randHex(t)
	session := stack.sessionToken(t, tenantID)
	projectID := createTestProject(t, stack.dbClient, tenantID)

	// One auto capability (not counted in any bucket).
	autoKey := "api:/x:cap-auto-" + randHex(t)
	seedCapability(t, client, srv.URL, session, projectID, autoKey)

	// One user_added capability, via the same accept-a-map endpoint.
	addedKey := "api:/x:cap-added-" + randHex(t)
	addedBody := validCapabilityMapBody(addedKey)
	addedBody["capabilities"].([]map[string]any)[0]["provenance"] = "user_added"
	addedBody["capabilities"].([]map[string]any)[0]["provenance_actor"] = "user_1"
	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects/"+projectID+"/capabilities", session, addedBody)
	defer func() { _ = resp.Body.Close() }()
	raw := readBody(t, resp)
	require.Equal(t, http.StatusCreated, resp.StatusCode, "body: %s", raw)

	// One capability that gets edited (PATCH).
	editedKey := "api:/x:cap-edited-" + randHex(t)
	editedID := seedCapability(t, client, srv.URL, session, projectID, editedKey)
	resp = doProjectRequest(t, client, http.MethodPatch, srv.URL+"/capabilities/"+editedID, session, map[string]any{"description": "now with a description"})
	defer func() { _ = resp.Body.Close() }()
	raw = readBody(t, resp)
	require.Equal(t, http.StatusOK, resp.StatusCode, "body: %s", raw)

	// One capability that gets removed (DELETE).
	removedKey := "api:/x:cap-removed-" + randHex(t)
	removedID := seedCapability(t, client, srv.URL, session, projectID, removedKey)
	resp = doProjectRequest(t, client, http.MethodDelete, srv.URL+"/capabilities/"+removedID, session, map[string]any{"reason": "no longer needed"})
	defer func() { _ = resp.Body.Close() }()
	raw = readBody(t, resp)
	require.Equal(t, http.StatusOK, resp.StatusCode, "body: %s", raw)

	status, body := getJSON(t, client, http.MethodGet, srv.URL+"/projects/"+projectID+"/capabilities", session)
	require.Equal(t, http.StatusOK, status, "%s", body)
	var m capabilityMapWire
	require.NoError(t, json.Unmarshal(body, &m))
	require.Len(t, m.Capabilities, 4)
	require.Equal(t, 1, m.EditCounts.Added)
	require.Equal(t, 1, m.EditCounts.Removed)
	require.Equal(t, 1, m.EditCounts.Edited)
}

// --- AC3: history returns versions newest-first, each with actor,
// timestamp and the changed fields. ---

func TestCapabilitiesHTTP_HistoryNewestFirstWithActorAndTimestamp(t *testing.T) {
	stack := newCapabilitiesTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	tenantID := "tenant-" + randHex(t)
	session := stack.sessionToken(t, tenantID)
	projectID := createTestProject(t, stack.dbClient, tenantID)
	capKey := "api:/x:cap-" + randHex(t)
	capID := seedCapability(t, client, srv.URL, session, projectID, capKey)

	resp := doProjectRequest(t, client, http.MethodPatch, srv.URL+"/capabilities/"+capID, session, map[string]any{"criticality": "low"})
	defer func() { _ = resp.Body.Close() }()
	raw := readBody(t, resp)
	require.Equal(t, http.StatusOK, resp.StatusCode, "body: %s", raw)

	resp = doProjectRequest(t, client, http.MethodDelete, srv.URL+"/capabilities/"+capID, session, map[string]any{"reason": "superseded"})
	defer func() { _ = resp.Body.Close() }()
	raw = readBody(t, resp)
	require.Equal(t, http.StatusOK, resp.StatusCode, "body: %s", raw)

	status, body := getJSON(t, client, http.MethodGet, srv.URL+"/capabilities/"+capID+"/history", session)
	require.Equal(t, http.StatusOK, status, "%s", body)

	var history []capabilityHistoryEntryWire
	require.NoError(t, json.Unmarshal(body, &history))
	require.Len(t, history, 3) // seed (POST), PATCH, DELETE

	// Newest first: the DELETE, then the PATCH, then the original seed.
	require.Equal(t, "user_removed", history[0].Provenance)
	require.True(t, history[0].Removed)
	require.Equal(t, "superseded", history[0].Reason)
	require.NotEmpty(t, history[0].Actor)
	require.NotEmpty(t, history[0].Timestamp)

	require.Equal(t, "user_edited", history[1].Provenance)
	require.False(t, history[1].Removed)
	require.NotEmpty(t, history[1].Actor)

	require.Equal(t, "auto", history[2].Provenance)
}

// --- AC4: a removed capability is never returned with a passing status by
// any endpoint. ---

func TestCapabilitiesHTTP_RemovedNeverReportedAsPassing(t *testing.T) {
	stack := newCapabilitiesTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	tenantID := "tenant-" + randHex(t)
	session := stack.sessionToken(t, tenantID)
	projectID := createTestProject(t, stack.dbClient, tenantID)
	capKey := "api:/x:cap-" + randHex(t)
	capID := seedCapability(t, client, srv.URL, session, projectID, capKey)

	resp := doProjectRequest(t, client, http.MethodDelete, srv.URL+"/capabilities/"+capID, session, map[string]any{"reason": "not user-facing"})
	defer func() { _ = resp.Body.Close() }()
	deleteRaw := readBody(t, resp)
	require.Equal(t, http.StatusOK, resp.StatusCode, "body: %s", deleteRaw)
	var deleteResp capabilityWire
	require.NoError(t, json.Unmarshal(deleteRaw, &deleteResp))
	require.True(t, deleteResp.Removed)
	require.True(t, deleteResp.ExcludedFromScoring)

	// GET /projects/{id}/capabilities: still removed/excluded.
	status, body := getJSON(t, client, http.MethodGet, srv.URL+"/projects/"+projectID+"/capabilities", session)
	require.Equal(t, http.StatusOK, status, "%s", body)
	var m capabilityMapWire
	require.NoError(t, json.Unmarshal(body, &m))
	require.Len(t, m.Capabilities, 1)
	require.True(t, m.Capabilities[0].Removed)
	require.True(t, m.Capabilities[0].ExcludedFromScoring)

	// GET /capabilities/{capId}/history: latest entry still shows removed.
	status, body = getJSON(t, client, http.MethodGet, srv.URL+"/capabilities/"+capID+"/history", session)
	require.Equal(t, http.StatusOK, status, "%s", body)
	var history []capabilityHistoryEntryWire
	require.NoError(t, json.Unmarshal(body, &history))
	require.True(t, history[0].Removed)
	require.True(t, history[0].ExcludedFromScoring)

	// PATCH refuses to edit a removed capability (would otherwise let it
	// slip back to an implicit non-removed provenance without going
	// through restore).
	resp = doProjectRequest(t, client, http.MethodPatch, srv.URL+"/capabilities/"+capID, session, map[string]any{"description": "sneaking an edit in"})
	defer func() { _ = resp.Body.Close() }()
	patchRaw := readBody(t, resp)
	require.Equal(t, http.StatusConflict, resp.StatusCode, "body: %s", patchRaw)

	// Only an explicit restore clears removed/excluded_from_scoring.
	resp = doProjectRequest(t, client, http.MethodPost, srv.URL+"/capabilities/"+capID+"/restore", session, nil)
	defer func() { _ = resp.Body.Close() }()
	restoreRaw := readBody(t, resp)
	require.Equal(t, http.StatusOK, resp.StatusCode, "body: %s", restoreRaw)
	var restored capabilityWire
	require.NoError(t, json.Unmarshal(restoreRaw, &restored))
	require.False(t, restored.Removed)
	require.False(t, restored.ExcludedFromScoring)
}

// --- AC5: accepting a run-produced map validates it against
// capability_map.schema.json and returns 400 listing violations on
// failure. ---

func TestCapabilitiesHTTP_AcceptMapValidatesAgainstSchema(t *testing.T) {
	stack := newCapabilitiesTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	tenantID := "tenant-" + randHex(t)
	session := stack.sessionToken(t, tenantID)
	projectID := createTestProject(t, stack.dbClient, tenantID)

	// Missing required top-level fields, and a capability missing several
	// required properties.
	invalid := map[string]any{
		"capabilities": []map[string]any{
			{"capability_key": "api:/x:y", "name": "X"},
		},
	}
	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects/"+projectID+"/capabilities", session, invalid)
	defer func() { _ = resp.Body.Close() }()
	raw := readBody(t, resp)
	require.Equal(t, http.StatusBadRequest, resp.StatusCode, "body: %s", raw)

	var envelope errorEnvelopeWithDetails
	require.NoError(t, json.Unmarshal(raw, &envelope))
	require.Equal(t, "invalid_input", envelope.Error.Code)
	violations, ok := envelope.Error.Details["violations"].([]any)
	require.True(t, ok, "expected error.details.violations to be a list: %s", raw)
	require.NotEmpty(t, violations)

	// A valid map is accepted (201) and nothing was persisted by the
	// invalid attempt above.
	capKey := "api:/x:cap-" + randHex(t)
	resp = doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects/"+projectID+"/capabilities", session, validCapabilityMapBody(capKey))
	defer func() { _ = resp.Body.Close() }()
	raw = readBody(t, resp)
	require.Equal(t, http.StatusCreated, resp.StatusCode, "body: %s", raw)

	var m capabilityMapWire
	require.NoError(t, json.Unmarshal(raw, &m))
	require.Len(t, m.Capabilities, 1)
}

// --- AC6: requesting another tenant's project returns 404, not 403. ---

func TestCapabilitiesHTTP_CrossTenantIsNotFoundNeverForbidden(t *testing.T) {
	stack := newCapabilitiesTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	ownerTenant := "tenant-owner-" + randHex(t)
	ownerSession := stack.sessionToken(t, ownerTenant)
	projectID := createTestProject(t, stack.dbClient, ownerTenant)
	capKey := "api:/x:cap-" + randHex(t)
	capID := seedCapability(t, client, srv.URL, ownerSession, projectID, capKey)

	otherTenant := "tenant-other-" + randHex(t)
	otherSession := stack.sessionToken(t, otherTenant)

	// GET/POST /projects/{id}/capabilities under the other tenant's session.
	status, body := getJSON(t, client, http.MethodGet, srv.URL+"/projects/"+projectID+"/capabilities", otherSession)
	require.Equal(t, http.StatusNotFound, status, "%s", body)
	code, _ := decodeErrorEnvelope(t, body)
	require.Equal(t, "not_found", code)

	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects/"+projectID+"/capabilities", otherSession, validCapabilityMapBody("api:/x:cap-x-"+randHex(t)))
	defer func() { _ = resp.Body.Close() }()
	raw := readBody(t, resp)
	require.Equal(t, http.StatusNotFound, resp.StatusCode, "%s", raw)

	// PATCH/DELETE/restore/history on the owner's capability, under the
	// other tenant's session.
	resp = doProjectRequest(t, client, http.MethodPatch, srv.URL+"/capabilities/"+capID, otherSession, map[string]any{"description": "hijack attempt"})
	defer func() { _ = resp.Body.Close() }()
	raw = readBody(t, resp)
	require.Equal(t, http.StatusNotFound, resp.StatusCode, "%s", raw)

	resp = doProjectRequest(t, client, http.MethodDelete, srv.URL+"/capabilities/"+capID, otherSession, map[string]any{"reason": "hijack attempt"})
	defer func() { _ = resp.Body.Close() }()
	raw = readBody(t, resp)
	require.Equal(t, http.StatusNotFound, resp.StatusCode, "%s", raw)

	resp = doProjectRequest(t, client, http.MethodPost, srv.URL+"/capabilities/"+capID+"/restore", otherSession, nil)
	defer func() { _ = resp.Body.Close() }()
	raw = readBody(t, resp)
	require.Equal(t, http.StatusNotFound, resp.StatusCode, "%s", raw)

	status, body = getJSON(t, client, http.MethodGet, srv.URL+"/capabilities/"+capID+"/history", otherSession)
	require.Equal(t, http.StatusNotFound, status, "%s", body)
}
