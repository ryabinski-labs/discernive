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

	"github.com/ryabinski-labs/discernive/backend/internal/auth"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/projects"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
	"github.com/ryabinski-labs/discernive/backend/internal/safety"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// newProjectsTestStack builds a full, real stack for the 4 project routes —
// DynamoDB Local-backed auth.Service and projects.Service, both wired into
// internal/routes exactly as cmd/api's wireAuth/wireProjects do — plus a
// valid session bearer token for tenantID. Skips (not fails) if DynamoDB
// Local isn't reachable, per docs/CONVENTIONS.md.
func newProjectsTestStack(t *testing.T, opts ...projects.Option) (tenantID, sessionToken string) {
	t.Helper()
	return newProjectsTestStackAs(t, uniqueTestEmail(t), opts...)
}

// newProjectsTestStackAs is newProjectsTestStack for a test that has to know
// which address the session belongs to — the agent-session withholding is
// keyed on exactly that, so a random address would leave nothing to configure
// it with. Mirrors newRunsTestStackAs.
func newProjectsTestStackAs(t *testing.T, email string, opts ...projects.Option) (tenantID, sessionToken string) {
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

	tenantID = "projects-test-tenant-" + randHex(t)

	mailer := &capturingMailer{}
	authSvc := auth.NewService(dbClient, mailer, tenantID, "http://localhost:21587")
	routes.Configure(authSvc)

	rules, err := safety.DefaultRules()
	require.NoError(t, err)
	checker, err := safety.NewChecker(rules)
	require.NoError(t, err)

	keyProvider, err := secrets.NewLocalKeyProvider([]byte("projects-test-master-key-32-byte"))
	require.NoError(t, err)
	secretsMgr, err := secrets.NewManager(keyProvider)
	require.NoError(t, err)

	projSvc := projects.NewService(repository.NewProjectRepository(dbClient), checker, secretsMgr, opts...)
	routes.ConfigureProjects(projSvc)

	t.Cleanup(func() {
		routes.Configure(nil)
		routes.ConfigureProjects(nil)
	})

	require.NoError(t, authSvc.RequestMagicLink(context.Background(), email))
	token := mailer.lastToken(t)
	_, sessionToken, err = authSvc.VerifyMagicLink(context.Background(), token)
	require.NoError(t, err)

	return tenantID, sessionToken
}

// validCreateProjectBody returns a request body that CreateProject accepts
// as-is — every test that wants to tweak one field starts from this and
// overrides just that field, so a passing baseline is never in doubt.
func validCreateProjectBody() map[string]any {
	return map[string]any{
		"name":                       "Sample Target Web",
		"repo":                       map[string]string{"url": "https://example.test/acme/sample-target-web"},
		"base_url":                   "http://target-web:7101",
		"non_production_attestation": true,
		"scope_preset":               "quick",
	}
}

func doProjectRequest(t *testing.T, client *http.Client, method, url, sessionToken string, body any) *http.Response {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		require.NoError(t, err)
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, url, reader)
	require.NoError(t, err)
	if sessionToken != "" {
		req.Header.Set("Authorization", "Bearer "+sessionToken)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	require.NoError(t, err)
	return resp
}

type projectResponseBody struct {
	ProjectID string `json:"project_id"`
	Name      string `json:"name"`
	Repo      struct {
		Kind  string `json:"kind"`
		Value string `json:"value"`
	} `json:"repo"`
	BaseURL                  string  `json:"base_url"`
	HasCredentials           bool    `json:"has_credentials"`
	NonProductionAttestation bool    `json:"non_production_attestation"`
	ScopePreset              string  `json:"scope_preset"`
	MaxBudgetUsd             float64 `json:"max_budget_usd"`
	MaxTurns                 int     `json:"max_turns"`
	TimeboxMinutes           int     `json:"timebox_minutes"`
	CreatedAt                string  `json:"created_at"`
}

func decodeProjectResponse(t *testing.T, resp *http.Response) projectResponseBody {
	t.Helper()
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	var p projectResponseBody
	require.NoError(t, json.Unmarshal(body, &p), "body: %s", body)
	return p
}

// --- AC1: attestation is mandatory ---

func TestProjectsHTTP_CreateWithoutAttestationReturns400(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	body := validCreateProjectBody()
	body["non_production_attestation"] = false

	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, body)
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	require.Equal(t, http.StatusBadRequest, resp.StatusCode, "body: %s", raw)

	code, _ := decodeErrorEnvelope(t, raw)
	require.Equal(t, "non_production_attestation_required", code)
}

func TestProjectsHTTP_CreateWithAttestationOmittedReturns400(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	body := validCreateProjectBody()
	delete(body, "non_production_attestation")

	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, body)
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	require.Equal(t, http.StatusBadRequest, resp.StatusCode, "body: %s", raw)

	code, _ := decodeErrorEnvelope(t, raw)
	require.Equal(t, "non_production_attestation_required", code)
}

// --- AC2: production-looking base_url is refused, naming the matched rule ---

func TestProjectsHTTP_CreateWithProductionHostnameReturns400(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	body := validCreateProjectBody()
	body["base_url"] = "https://acme.com"

	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, body)
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	require.Equal(t, http.StatusBadRequest, resp.StatusCode, "body: %s", raw)

	code, message := decodeErrorEnvelope(t, raw)
	require.Equal(t, "production_hostname", code)
	require.Contains(t, message, "known_saas_production_domain", "message must name the matched rule")
}

func TestProjectsHTTP_CreateWithKnownSaaSDomainReturns400NamingRule(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	body := validCreateProjectBody()
	body["base_url"] = "https://www.production.example.com"

	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, body)
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	require.Equal(t, http.StatusBadRequest, resp.StatusCode, "body: %s", raw)

	code, message := decodeErrorEnvelope(t, raw)
	require.Equal(t, "production_hostname", code)
	require.NotEmpty(t, message)
}

// --- AC3: scope preset materializes maxBudgetUsd/maxTurns/timebox ---

func TestProjectsHTTP_ScopePresetMaterializesDocumentedValues(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	quick := validCreateProjectBody()
	quick["scope_preset"] = "quick"
	quick["name"] = "Quick Project"
	respQuick := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, quick)
	defer func() { _ = respQuick.Body.Close() }()
	require.Equal(t, http.StatusCreated, respQuick.StatusCode)
	pQuick := decodeProjectResponse(t, respQuick)
	require.Equal(t, "quick", pQuick.ScopePreset)
	require.InDelta(t, 6.00, pQuick.MaxBudgetUsd, 0.0001)
	require.Equal(t, 120, pQuick.MaxTurns)
	require.Equal(t, 20, pQuick.TimeboxMinutes)

	standard := validCreateProjectBody()
	standard["scope_preset"] = "standard"
	standard["name"] = "Standard Project"
	respStandard := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, standard)
	defer func() { _ = respStandard.Body.Close() }()
	require.Equal(t, http.StatusCreated, respStandard.StatusCode)
	pStandard := decodeProjectResponse(t, respStandard)
	require.Equal(t, "standard", pStandard.ScopePreset)
	require.InDelta(t, 8.00, pStandard.MaxBudgetUsd, 0.0001)
	require.Equal(t, 400, pStandard.MaxTurns)
	require.Equal(t, 90, pStandard.TimeboxMinutes)
}

// --- AC4: credentials never appear in a response, has_credentials does ---

func TestProjectsHTTP_ResponseNeverContainsCredentialBytes(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	secretValue := "sk_test_super_secret_value_should_never_appear_in_any_response"
	body := validCreateProjectBody()
	body["credentials"] = map[string]string{"API_TOKEN": secretValue}

	createResp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, body)
	defer func() { _ = createResp.Body.Close() }()
	raw, _ := io.ReadAll(createResp.Body)
	require.Equal(t, http.StatusCreated, createResp.StatusCode, "body: %s", raw)
	require.NotContains(t, string(raw), secretValue)
	require.NotContains(t, string(raw), "API_TOKEN")

	var p projectResponseBody
	require.NoError(t, json.Unmarshal(raw, &p))
	require.True(t, p.HasCredentials)

	// GET and LIST must independently never leak it either.
	getResp := doProjectRequest(t, client, http.MethodGet, srv.URL+"/projects/"+p.ProjectID, sessionToken, nil)
	defer func() { _ = getResp.Body.Close() }()
	getRaw, _ := io.ReadAll(getResp.Body)
	require.Equal(t, http.StatusOK, getResp.StatusCode)
	require.NotContains(t, string(getRaw), secretValue)

	listResp := doProjectRequest(t, client, http.MethodGet, srv.URL+"/projects", sessionToken, nil)
	defer func() { _ = listResp.Body.Close() }()
	listRaw, _ := io.ReadAll(listResp.Body)
	require.Equal(t, http.StatusOK, listResp.StatusCode)
	require.NotContains(t, string(listRaw), secretValue)
}

func TestProjectsHTTP_GitHubPATNeverAppearsInResponses(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	token := "github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789"
	body := validCreateProjectBody()
	body["repo"] = map[string]any{"github_pat": map[string]any{"full_name": "acme/private-repo", "ref": "main", "token": token}}

	createResp := doProjectRequest(t, srv.Client(), http.MethodPost, srv.URL+"/projects", sessionToken, body)
	raw, err := io.ReadAll(createResp.Body)
	require.NoError(t, err)
	require.NoError(t, createResp.Body.Close())
	require.Equal(t, http.StatusCreated, createResp.StatusCode, "body: %s", raw)
	require.NotContains(t, string(raw), token)
	var created projectResponseBody
	require.NoError(t, json.Unmarshal(raw, &created))

	patch := map[string]any{"repo": map[string]any{"github_pat": map[string]any{"full_name": "acme/private-repo", "ref": "release"}}}
	patchResp := doProjectRequest(t, srv.Client(), http.MethodPatch, srv.URL+"/projects/"+created.ProjectID, sessionToken, patch)
	patchRaw, err := io.ReadAll(patchResp.Body)
	require.NoError(t, err)
	require.NoError(t, patchResp.Body.Close())
	require.Equal(t, http.StatusOK, patchResp.StatusCode, "body: %s", patchRaw)
	require.NotContains(t, string(patchRaw), token)

	emptyPatch := map[string]any{"repo": map[string]any{"github_pat": map[string]any{"full_name": "acme/private-repo", "ref": "release", "token": ""}}}
	emptyResp := doProjectRequest(t, srv.Client(), http.MethodPatch, srv.URL+"/projects/"+created.ProjectID, sessionToken, emptyPatch)
	defer func() { _ = emptyResp.Body.Close() }()
	require.Equal(t, http.StatusBadRequest, emptyResp.StatusCode)
}

func TestProjectsHTTP_NoCredentialsMeansHasCredentialsFalse(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, validCreateProjectBody())
	defer func() { _ = resp.Body.Close() }()
	p := decodeProjectResponse(t, resp)
	require.False(t, p.HasCredentials)
}

// --- AC5: 401 without a session, and tenant scoping ---

func TestProjectsHTTP_401WithoutSession(t *testing.T) {
	newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	cases := []struct {
		method, path string
		body         any
	}{
		{http.MethodPost, "/projects", validCreateProjectBody()},
		{http.MethodGet, "/projects", nil},
		{http.MethodGet, "/projects/does-not-matter", nil},
		{http.MethodPatch, "/projects/does-not-matter", map[string]any{"name": "x"}},
	}
	for _, tc := range cases {
		resp := doProjectRequest(t, client, tc.method, srv.URL+tc.path, "", tc.body)
		_ = resp.Body.Close()
		require.Equal(t, http.StatusUnauthorized, resp.StatusCode, "%s %s", tc.method, tc.path)
	}
}

func TestProjectsHTTP_ScopedToCallerTenant(t *testing.T) {
	_, sessionTokenA := newProjectsTestStack(t)
	_, sessionTokenB := newProjectsTestStack(t)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	createResp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionTokenA, validCreateProjectBody())
	defer func() { _ = createResp.Body.Close() }()
	pA := decodeProjectResponse(t, createResp)

	// Tenant B must not be able to see tenant A's project by id ...
	getResp := doProjectRequest(t, client, http.MethodGet, srv.URL+"/projects/"+pA.ProjectID, sessionTokenB, nil)
	defer func() { _ = getResp.Body.Close() }()
	require.Equal(t, http.StatusNotFound, getResp.StatusCode)

	// ... nor via list.
	listResp := doProjectRequest(t, client, http.MethodGet, srv.URL+"/projects", sessionTokenB, nil)
	defer func() { _ = listResp.Body.Close() }()
	listRaw, _ := io.ReadAll(listResp.Body)
	require.Equal(t, http.StatusOK, listResp.StatusCode)
	var listA []projectResponseBody
	require.NoError(t, json.Unmarshal(listRaw, &listA))
	for _, p := range listA {
		require.NotEqual(t, pA.ProjectID, p.ProjectID)
	}

	// Tenant A can see its own project via both list and get.
	listRespA := doProjectRequest(t, client, http.MethodGet, srv.URL+"/projects", sessionTokenA, nil)
	defer func() { _ = listRespA.Body.Close() }()
	listRawA, _ := io.ReadAll(listRespA.Body)
	var ownList []projectResponseBody
	require.NoError(t, json.Unmarshal(listRawA, &ownList))
	found := false
	for _, p := range ownList {
		if p.ProjectID == pA.ProjectID {
			found = true
		}
	}
	require.True(t, found, "creator's own tenant must see the project in its list")
}

// --- Round-trip / PATCH behaviour beyond the 5 named ACs ---

func TestProjectsHTTP_PatchUpdatesNameAndKeepsAttestationTrue(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	createResp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, validCreateProjectBody())
	defer func() { _ = createResp.Body.Close() }()
	p := decodeProjectResponse(t, createResp)

	patchResp := doProjectRequest(t, client, http.MethodPatch, srv.URL+"/projects/"+p.ProjectID, sessionToken, map[string]any{
		"name": "Renamed Project",
	})
	defer func() { _ = patchResp.Body.Close() }()
	raw, _ := io.ReadAll(patchResp.Body)
	require.Equal(t, http.StatusOK, patchResp.StatusCode, "body: %s", raw)

	var updated projectResponseBody
	require.NoError(t, json.Unmarshal(raw, &updated))
	require.Equal(t, "Renamed Project", updated.Name)
	require.True(t, updated.NonProductionAttestation)
}

func TestProjectsHTTP_PatchCannotUnattest(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	createResp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, validCreateProjectBody())
	defer func() { _ = createResp.Body.Close() }()
	p := decodeProjectResponse(t, createResp)

	patchResp := doProjectRequest(t, client, http.MethodPatch, srv.URL+"/projects/"+p.ProjectID, sessionToken, map[string]any{
		"non_production_attestation": false,
	})
	defer func() { _ = patchResp.Body.Close() }()
	raw, _ := io.ReadAll(patchResp.Body)
	require.Equal(t, http.StatusBadRequest, patchResp.StatusCode, "body: %s", raw)
	code, _ := decodeErrorEnvelope(t, raw)
	require.Equal(t, "non_production_attestation_required", code)
}

func TestProjectsHTTP_PatchToProductionHostnameReturns400(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	createResp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, validCreateProjectBody())
	defer func() { _ = createResp.Body.Close() }()
	p := decodeProjectResponse(t, createResp)

	patchResp := doProjectRequest(t, client, http.MethodPatch, srv.URL+"/projects/"+p.ProjectID, sessionToken, map[string]any{
		"base_url": "https://acme.com",
	})
	defer func() { _ = patchResp.Body.Close() }()
	raw, _ := io.ReadAll(patchResp.Body)
	require.Equal(t, http.StatusBadRequest, patchResp.StatusCode, "body: %s", raw)
	code, _ := decodeErrorEnvelope(t, raw)
	require.Equal(t, "production_hostname", code)
}

func TestProjectsHTTP_GetMissingReturns404(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	resp := doProjectRequest(t, client, http.MethodGet, srv.URL+"/projects/does-not-exist", sessionToken, nil)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusNotFound, resp.StatusCode)
}

// stubTenantGitHubPAT stands in for the account-wide token cmd/api wires in
// (main.go's wireProjects). The default stack leaves it out, which is the
// pre-fallback behaviour; a test about giving up an override has to put it
// back, because there is no legal way to give one up with nothing to inherit.
type stubTenantGitHubPAT struct{ has bool }

func (s stubTenantGitHubPAT) HasGitHubPAT(context.Context, string) (bool, error) {
	return s.has, nil
}

// The wire half of the override's exit: an absent token means "leave the
// stored one alone", so the request needs a field that says the other thing.
func TestProjectsHTTP_ClearTokenSurrendersTheProjectsOwnGitHubToken(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t, projects.WithTenantGitHubPATSource(stubTenantGitHubPAT{has: true}))
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	body := validCreateProjectBody()
	body["repo"] = map[string]any{"github_pat": map[string]any{
		"full_name": "acme/private-repo", "ref": "main",
		"token": "github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789",
	}}
	createResp := doProjectRequest(t, srv.Client(), http.MethodPost, srv.URL+"/projects", sessionToken, body)
	createRaw, err := io.ReadAll(createResp.Body)
	require.NoError(t, err)
	require.NoError(t, createResp.Body.Close())
	require.Equal(t, http.StatusCreated, createResp.StatusCode, "body: %s", createRaw)
	var created struct {
		ProjectID string `json:"project_id"`
		Repo      struct {
			HasGitHubPAT bool `json:"has_github_pat"`
		} `json:"repo"`
	}
	require.NoError(t, json.Unmarshal(createRaw, &created))
	require.True(t, created.Repo.HasGitHubPAT)

	patch := map[string]any{"repo": map[string]any{"github_pat": map[string]any{
		"full_name": "acme/private-repo", "ref": "main", "clear_token": true,
	}}}
	patchResp := doProjectRequest(t, srv.Client(), http.MethodPatch, srv.URL+"/projects/"+created.ProjectID, sessionToken, patch)
	patchRaw, err := io.ReadAll(patchResp.Body)
	require.NoError(t, err)
	require.NoError(t, patchResp.Body.Close())
	require.Equal(t, http.StatusOK, patchResp.StatusCode, "body: %s", patchRaw)

	var updated struct {
		Repo struct {
			HasGitHubPAT bool `json:"has_github_pat"`
		} `json:"repo"`
	}
	require.NoError(t, json.Unmarshal(patchRaw, &updated))
	require.False(t, updated.Repo.HasGitHubPAT, "the project reports no token of its own and now inherits the account's")
}
