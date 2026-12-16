package routes_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/integrations"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// fakeAgentDraftRepo keeps the HTTP seam testable without a second DynamoDB
// round trip; the storage layer has its own tests.
type fakeAgentDraftRepo struct {
	items map[string]db.AgentDraftIntegration
}

func (f *fakeAgentDraftRepo) Put(_ context.Context, integration db.AgentDraftIntegration) error {
	f.items[integration.TenantID] = integration
	return nil
}

func (f *fakeAgentDraftRepo) Get(_ context.Context, tenantID string) (db.AgentDraftIntegration, error) {
	integration, ok := f.items[tenantID]
	if !ok {
		return db.AgentDraftIntegration{}, apperr.ErrNotFound
	}
	return integration, nil
}

func (f *fakeAgentDraftRepo) Delete(_ context.Context, tenantID string) error {
	delete(f.items, tenantID)
	return nil
}

type fixedVerifier struct{ account integrations.MailboxAccount }

func (f fixedVerifier) VerifyKey(context.Context, string, string) (integrations.MailboxAccount, error) {
	return f.account, nil
}

// configureAgentDraftFor wires an AgentDraft service over a fake repo onto
// the package-level route registry, and unwires it afterwards.
func configureAgentDraftFor(t *testing.T) {
	t.Helper()
	provider, err := secrets.NewLocalKeyProvider([]byte("routes-agentdraft-master-key32b!"))
	require.NoError(t, err)
	mgr, err := secrets.NewManager(provider)
	require.NoError(t, err)

	routes.ConfigureAgentDraft(integrations.NewAgentDraftService(
		&fakeAgentDraftRepo{items: map[string]db.AgentDraftIntegration{}},
		mgr,
		fixedVerifier{account: integrations.MailboxAccount{AgentID: "agt_01ROUTESTEST", InboundEnabled: true}},
	))
	t.Cleanup(func() { routes.ConfigureAgentDraft(nil) })
}

func decodeAgentDraftBody(t *testing.T, resp *http.Response) (map[string]any, string) {
	t.Helper()
	raw, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	var body map[string]any
	require.NoError(t, json.Unmarshal(raw, &body))
	return body, string(raw)
}

// A tenant that has not set this up yet still needs a screen to render, so
// "not configured" is a state of the tenant, not a missing resource.
func TestAgentDraftHTTP_UnconfiguredTenantGets200AndConfiguredFalse(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	configureAgentDraftFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	resp := doProjectRequest(t, srv.Client(), http.MethodGet, srv.URL+"/integrations/agentdraft", sessionToken, nil)
	defer func() { _ = resp.Body.Close() }()

	require.Equal(t, http.StatusOK, resp.StatusCode)
	body, _ := decodeAgentDraftBody(t, resp)
	require.Equal(t, false, body["configured"])
}

// The whole reason this is tenant-scoped, asserted at the wire: save once,
// and it is readable back without the key ever coming with it.
func TestAgentDraftHTTP_SaveThenReadNeverReturnsTheKey(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	configureAgentDraftFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	const secretKey = "avs_live_never_echoed_back"
	save := doProjectRequest(t, client, http.MethodPut, srv.URL+"/integrations/agentdraft", sessionToken, map[string]any{
		"inbox_address": "agt_example@inbox.agentdraft.io",
		"api_key":       secretKey,
	})
	defer func() { _ = save.Body.Close() }()
	require.Equal(t, http.StatusOK, save.StatusCode)

	saved, savedRaw := decodeAgentDraftBody(t, save)
	require.Equal(t, true, saved["configured"])
	require.Equal(t, true, saved["has_api_key"])
	require.Equal(t, "agt_example@inbox.agentdraft.io", saved["inbox_address"])
	require.Equal(t, integrations.DefaultAgentDraftBaseURL, saved["base_url"])
	require.Equal(t, "agt_01ROUTESTEST", saved["verified_identity"])
	require.Equal(t, true, saved["inbound_enabled"])
	require.NotContains(t, savedRaw, secretKey, "the API key must never appear in a response body")

	read := doProjectRequest(t, client, http.MethodGet, srv.URL+"/integrations/agentdraft", sessionToken, nil)
	defer func() { _ = read.Body.Close() }()
	require.Equal(t, http.StatusOK, read.StatusCode)
	readBody, readRaw := decodeAgentDraftBody(t, read)
	require.Equal(t, true, readBody["has_api_key"])
	require.NotContains(t, readRaw, secretKey)
}

func TestAgentDraftHTTP_RejectsAMalformedInboxAddress(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	configureAgentDraftFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	resp := doProjectRequest(t, srv.Client(), http.MethodPut, srv.URL+"/integrations/agentdraft", sessionToken, map[string]any{
		"inbox_address": "not-an-address",
		"api_key":       "avs_live_x",
	})
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusBadRequest, resp.StatusCode)
}

func TestAgentDraftHTTP_DeleteLeavesTheTenantUnconfigured(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	configureAgentDraftFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	save := doProjectRequest(t, client, http.MethodPut, srv.URL+"/integrations/agentdraft", sessionToken, map[string]any{
		"inbox_address": "agt_example@inbox.agentdraft.io",
		"api_key":       "avs_live_x",
	})
	defer func() { _ = save.Body.Close() }()
	require.Equal(t, http.StatusOK, save.StatusCode)

	del := doProjectRequest(t, client, http.MethodDelete, srv.URL+"/integrations/agentdraft", sessionToken, nil)
	defer func() { _ = del.Body.Close() }()
	require.Equal(t, http.StatusOK, del.StatusCode)

	read := doProjectRequest(t, client, http.MethodGet, srv.URL+"/integrations/agentdraft", sessionToken, nil)
	defer func() { _ = read.Body.Close() }()
	body, _ := decodeAgentDraftBody(t, read)
	require.Equal(t, false, body["configured"])
}

// Tenant scoping is the security property: this is a secret, and it must be
// unreachable without a session.
func TestAgentDraftHTTP_RequiresASession(t *testing.T) {
	_, _ = newProjectsTestStack(t)
	configureAgentDraftFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		resp := doProjectRequest(t, srv.Client(), method, srv.URL+"/integrations/agentdraft", "", map[string]any{
			"inbox_address": "agt_example@inbox.agentdraft.io", "api_key": "avs_live_x",
		})
		require.Equal(t, http.StatusUnauthorized, resp.StatusCode, method)
		_ = resp.Body.Close()
	}
}

// The tenant AgentDraft account is a credential: a run holding a tenant
// session may read whether one is configured, and must not be able to
// rewrite or disconnect it.
func TestAgentDraftHTTP_AnAgentSessionMayNotChangeTheIntegration(t *testing.T) {
	_, sessionToken := newProjectsTestStackAs(t, "agentdraft-agent@example.test")
	configureAgentDraftFor(t)
	routes.ConfigureAgentEmails([]string{"AGENTDRAFT-AGENT@EXAMPLE.TEST"})
	t.Cleanup(func() { routes.ConfigureAgentEmails(nil) })

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	for _, method := range []string{http.MethodPut, http.MethodDelete} {
		resp := doProjectRequest(t, srv.Client(), method, srv.URL+"/integrations/agentdraft", sessionToken, map[string]any{
			"inbox_address": "agt_example@inbox.agentdraft.io", "api_key": "avs_live_x",
		})
		require.Equal(t, http.StatusForbidden, resp.StatusCode, method)
		_ = resp.Body.Close()
	}

	read := doProjectRequest(t, srv.Client(), http.MethodGet, srv.URL+"/integrations/agentdraft", sessionToken, nil)
	defer func() { _ = read.Body.Close() }()
	require.Equal(t, http.StatusOK, read.StatusCode, "reads stay open to a run")
}

// A body that is not JSON is the caller's mistake, and must not read as a
// server fault — the settings screen shows a different thing for each.
func TestAgentDraftHTTP_RejectsAnUnreadableBody(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	configureAgentDraftFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	req, err := http.NewRequest(http.MethodPut, srv.URL+"/integrations/agentdraft", strings.NewReader("{not json"))
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+sessionToken)
	req.Header.Set("Content-Type", "application/json")

	resp, err := srv.Client().Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusBadRequest, resp.StatusCode)
}

// cmd/api wires this unconditionally, so a nil service is a wiring bug rather
// than a tenant state — the same treatment errAuthNotConfigured gets. 500 is
// therefore correct; what must not happen is a panic, or an error body that
// tells the caller which constructor was missed.
//
// Note this is a different thing from a tenant that has simply not connected
// AgentDraft yet: that answers 200 with configured=false, which the test
// above pins, because a screen still has to render for them.
func TestAgentDraftHTTP_UnwiredServiceFailsClosedWithoutLeaking(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	routes.ConfigureAgentDraft(nil)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		resp := doProjectRequest(t, srv.Client(), method, srv.URL+"/integrations/agentdraft", sessionToken, map[string]any{
			"inbox_address": "agt_example@inbox.agentdraft.io", "api_key": "avs_live_x",
		})
		require.Equal(t, http.StatusInternalServerError, resp.StatusCode, method)

		raw, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		_ = resp.Body.Close()
		require.NotContains(t, string(raw), "ConfigureAgentDraft",
			"%s leaked the internal wiring reason", method)
	}
}
