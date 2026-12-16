package routes_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/routes"
)

// Scenarios from tdd/project-edit-prefill.tdd.yaml: GET /projects/{id} returns
// the non-secret half of the sealed credential bundle so the edit form can
// prefill it, and nothing else ever leaves the API.

// createAndGetRaw creates a project with credentials (nil for none) and
// returns the project ID and the raw GET /projects/{id} body.
func createAndGetRaw(t *testing.T, srv *httptest.Server, sessionToken string, creds map[string]string) (string, []byte) {
	t.Helper()
	body := validCreateProjectBody()
	if creds != nil {
		body["credentials"] = creds
	}
	createResp := doProjectRequest(t, srv.Client(), http.MethodPost, srv.URL+"/projects", sessionToken, body)
	defer func() { _ = createResp.Body.Close() }()
	created := decodeProjectResponse(t, createResp)

	getResp := doProjectRequest(t, srv.Client(), http.MethodGet, srv.URL+"/projects/"+created.ProjectID, sessionToken, nil)
	defer func() { _ = getResp.Body.Close() }()
	raw, err := io.ReadAll(getResp.Body)
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, getResp.StatusCode, "body: %s", raw)
	return created.ProjectID, raw
}

// SC-001-d
func TestSC001D_GetProjectReturnsSelfProvisionedSummary(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	_, raw := createAndGetRaw(t, srv, sessionToken, map[string]string{
		"login_method":    "self_provisioned",
		"identity_keys":   "app.identity.*",
		"onboarding_path": "/start",
	})

	var got struct {
		CredentialsSummary map[string]any `json:"credentials_summary"`
	}
	require.NoError(t, json.Unmarshal(raw, &got))
	require.Equal(t, map[string]any{
		"login_method":    "self_provisioned",
		"identity_keys":   "app.identity.*",
		"onboarding_path": "/start",
		"has_password":    false,
	}, got.CredentialsSummary, "body: %s", raw)
}

// SC-001-e
func TestSC001E_ProjectWithoutCredentialsHasNoSummary(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	_, raw := createAndGetRaw(t, srv, sessionToken, nil)

	var got map[string]any
	require.NoError(t, json.Unmarshal(raw, &got))
	require.Equal(t, false, got["has_credentials"])
	require.NotContains(t, got, "credentials_summary")
}

// SC-007-a — the guard R-001 depends on once the response starts unsealing.
func TestSC007A_SecretsNeverAppearInGetOrList(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	_, getRaw := createAndGetRaw(t, srv, sessionToken, map[string]string{
		"username": "qa@example.com",
		"password": "s3cret-PW",
		"api_key":  "s3cret-KEY",
	})
	for _, forbidden := range []string{"s3cret-PW", "s3cret-KEY", "api_key", `"password":`} {
		require.NotContains(t, string(getRaw), forbidden)
	}

	listResp := doProjectRequest(t, srv.Client(), http.MethodGet, srv.URL+"/projects", sessionToken, nil)
	defer func() { _ = listResp.Body.Close() }()
	listRaw, err := io.ReadAll(listResp.Body)
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, listResp.StatusCode)
	for _, forbidden := range []string{"s3cret-PW", "s3cret-KEY", "api_key", `"password":`, "credentials_summary"} {
		require.NotContains(t, string(listRaw), forbidden)
	}
}
