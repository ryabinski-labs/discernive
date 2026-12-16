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
	"github.com/ryabinski-labs/discernive/backend/internal/github"
	"github.com/ryabinski-labs/discernive/backend/internal/integrations"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// A syntactically valid fine-grained token that is obviously not a real one.
// Split so that a secret scanner reading this file finds a concatenation
// rather than something shaped exactly like a live credential.
const routesTestFineGrainedPAT = "github_pat_" + "11ROUTESTEST0aBcDeFgHi_" + "JkLmNoPqRsTuVwXyZ01234567"

// fakeGitHubPATRepo keeps the HTTP seam testable without a second DynamoDB
// round trip; the storage layer has its own tests.
type fakeGitHubPATRepo struct {
	items map[string]db.GitHubPATIntegration
}

func (f *fakeGitHubPATRepo) Put(_ context.Context, integration db.GitHubPATIntegration) error {
	f.items[integration.TenantID] = integration
	return nil
}

func (f *fakeGitHubPATRepo) Get(_ context.Context, tenantID string) (db.GitHubPATIntegration, error) {
	integration, ok := f.items[tenantID]
	if !ok {
		return db.GitHubPATIntegration{}, apperr.ErrNotFound
	}
	return integration, nil
}

func (f *fakeGitHubPATRepo) Delete(_ context.Context, tenantID string) error {
	delete(f.items, tenantID)
	return nil
}

type fixedPATVerifier struct{ identity github.PATIdentity }

func (f fixedPATVerifier) VerifyPAT(context.Context, string) (github.PATIdentity, error) {
	return f.identity, nil
}

// configureGitHubPATFor wires a GitHub token service over a fake repo onto
// the package-level route registry, and unwires it afterwards.
func configureGitHubPATFor(t *testing.T) {
	t.Helper()
	provider, err := secrets.NewLocalKeyProvider([]byte("routes-github-pat-master-key32b!"))
	require.NoError(t, err)
	mgr, err := secrets.NewManager(provider)
	require.NoError(t, err)

	routes.ConfigureGitHubPAT(integrations.NewGitHubPATService(
		&fakeGitHubPATRepo{items: map[string]db.GitHubPATIntegration{}},
		mgr,
		fixedPATVerifier{identity: github.PATIdentity{Login: "routes-test-octocat", ExpiresAt: "2026-12-01 00:00:00 UTC"}},
	))
	t.Cleanup(func() { routes.ConfigureGitHubPAT(nil) })
}

func decodeGitHubPATBody(t *testing.T, resp *http.Response) (map[string]any, string) {
	t.Helper()
	raw, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	var body map[string]any
	require.NoError(t, json.Unmarshal(raw, &body))
	return body, string(raw)
}

// A tenant that has not connected GitHub still needs a screen to render —
// and the New project form asks this same endpoint whether it must demand a
// per-project token, so "not configured" has to be an answer, not a 404.
func TestGitHubPATHTTP_UnconfiguredTenantGets200AndConfiguredFalse(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	configureGitHubPATFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	resp := doProjectRequest(t, srv.Client(), http.MethodGet, srv.URL+"/integrations/github-pat", sessionToken, nil)
	defer func() { _ = resp.Body.Close() }()

	require.Equal(t, http.StatusOK, resp.StatusCode)
	body, _ := decodeGitHubPATBody(t, resp)
	require.Equal(t, false, body["configured"])
	require.Equal(t, false, body["has_token"])
}

// The whole reason this is tenant-scoped, asserted at the wire: save once,
// and it reads back without the token ever coming with it.
func TestGitHubPATHTTP_SaveThenReadNeverReturnsTheToken(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	configureGitHubPATFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	save := doProjectRequest(t, client, http.MethodPut, srv.URL+"/integrations/github-pat", sessionToken, map[string]any{
		"token": routesTestFineGrainedPAT,
	})
	defer func() { _ = save.Body.Close() }()
	require.Equal(t, http.StatusOK, save.StatusCode)

	saved, savedRaw := decodeGitHubPATBody(t, save)
	require.Equal(t, true, saved["configured"])
	require.Equal(t, true, saved["has_token"])
	require.Equal(t, "routes-test-octocat", saved["verified_login"])
	require.Equal(t, "2026-12-01 00:00:00 UTC", saved["expires_at"])
	require.NotContains(t, savedRaw, routesTestFineGrainedPAT, "the token must never appear in a response body")

	read := doProjectRequest(t, client, http.MethodGet, srv.URL+"/integrations/github-pat", sessionToken, nil)
	defer func() { _ = read.Body.Close() }()
	require.Equal(t, http.StatusOK, read.StatusCode)
	readBody, readRaw := decodeGitHubPATBody(t, read)
	require.Equal(t, true, readBody["has_token"])
	require.NotContains(t, readRaw, routesTestFineGrainedPAT)
}

// A classic token is refused at the wire, and the refusal says which shape
// is wanted — the operator has both kinds available on the same GitHub page.
func TestGitHubPATHTTP_RejectsAClassicToken(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	configureGitHubPATFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	resp := doProjectRequest(t, srv.Client(), http.MethodPut, srv.URL+"/integrations/github-pat", sessionToken, map[string]any{
		"token": "ghp_0123456789012345678901234567890123456",
	})
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusBadRequest, resp.StatusCode)

	_, raw := decodeGitHubPATBody(t, resp)
	require.Contains(t, raw, "github_pat_", "the refusal must say which token shape is wanted")
}

func TestGitHubPATHTTP_DeleteLeavesTheTenantUnconfigured(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	configureGitHubPATFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	save := doProjectRequest(t, client, http.MethodPut, srv.URL+"/integrations/github-pat", sessionToken, map[string]any{
		"token": routesTestFineGrainedPAT,
	})
	defer func() { _ = save.Body.Close() }()
	require.Equal(t, http.StatusOK, save.StatusCode)

	del := doProjectRequest(t, client, http.MethodDelete, srv.URL+"/integrations/github-pat", sessionToken, nil)
	defer func() { _ = del.Body.Close() }()
	require.Equal(t, http.StatusOK, del.StatusCode)

	read := doProjectRequest(t, client, http.MethodGet, srv.URL+"/integrations/github-pat", sessionToken, nil)
	defer func() { _ = read.Body.Close() }()
	body, _ := decodeGitHubPATBody(t, read)
	require.Equal(t, false, body["configured"])
}

// Tenant scoping is the security property: this is a credential that can
// read the tenant's source, and it must be unreachable without a session.
func TestGitHubPATHTTP_RequiresASession(t *testing.T) {
	_, _ = newProjectsTestStack(t)
	configureGitHubPATFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		resp := doProjectRequest(t, srv.Client(), method, srv.URL+"/integrations/github-pat", "", map[string]any{
			"token": routesTestFineGrainedPAT,
		})
		require.Equal(t, http.StatusUnauthorized, resp.StatusCode, method)
		_ = resp.Body.Close()
	}
}

// The account-wide GitHub token is a credential with read access to the
// tenant's source: a run holding a tenant session may read whether one is
// configured, and must not be able to rotate or remove it.
func TestGitHubPATHTTP_AnAgentSessionMayNotChangeTheToken(t *testing.T) {
	_, sessionToken := newProjectsTestStackAs(t, "githubpat-agent@example.test")
	configureGitHubPATFor(t)
	routes.ConfigureAgentEmails([]string{"GITHUBPAT-AGENT@EXAMPLE.TEST"})
	t.Cleanup(func() { routes.ConfigureAgentEmails(nil) })

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	for _, method := range []string{http.MethodPut, http.MethodDelete} {
		resp := doProjectRequest(t, srv.Client(), method, srv.URL+"/integrations/github-pat", sessionToken, map[string]any{
			"token": routesTestFineGrainedPAT,
		})
		require.Equal(t, http.StatusForbidden, resp.StatusCode, method)
		_ = resp.Body.Close()
	}

	read := doProjectRequest(t, srv.Client(), http.MethodGet, srv.URL+"/integrations/github-pat", sessionToken, nil)
	defer func() { _ = read.Body.Close() }()
	require.Equal(t, http.StatusOK, read.StatusCode, "reads stay open to a run")
}

// A body that is not JSON is the caller's mistake, and must not read as a
// server fault — the settings screen shows a different thing for each.
func TestGitHubPATHTTP_RejectsAnUnreadableBody(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	configureGitHubPATFor(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	req, err := http.NewRequest(http.MethodPut, srv.URL+"/integrations/github-pat", strings.NewReader("{not json"))
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+sessionToken)
	req.Header.Set("Content-Type", "application/json")

	resp, err := srv.Client().Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusBadRequest, resp.StatusCode)
}

// cmd/api wires this unconditionally, so a nil service is a wiring bug
// rather than a tenant state. 500 is correct; what must not happen is a
// panic, or an error body naming the constructor that was missed.
func TestGitHubPATHTTP_UnwiredServiceFailsClosedWithoutLeaking(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	routes.ConfigureGitHubPAT(nil)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		resp := doProjectRequest(t, srv.Client(), method, srv.URL+"/integrations/github-pat", sessionToken, map[string]any{
			"token": routesTestFineGrainedPAT,
		})
		require.Equal(t, http.StatusInternalServerError, resp.StatusCode, method)
		raw, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		require.NotContains(t, string(raw), "ConfigureGitHubPAT")
		_ = resp.Body.Close()
	}
}
