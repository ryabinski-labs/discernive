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

// ADR 0051 at the HTTP seam. Every layer beneath this one can carry
// allowed_origins perfectly and the feature is still unusable if the field is
// not on the wire — there would be no way for an operator to attest a third
// origin, and a capability that named one would be demoted for the rest of
// time by a list nobody could ever fill in.
func TestProjectsHTTP_AllowedOriginsRoundTripsThroughCreateAndRead(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	body := validCreateProjectBody()
	body["name"] = "Several Services"
	body["allowed_origins"] = []string{"http://target-api:7102", "http://target-cli:7103"}

	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, body)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusCreated, resp.StatusCode)
	created := decodeAllowedOriginsResponse(t, resp)
	require.Equal(t, []string{"http://target-api:7102", "http://target-cli:7103"}, created.AllowedOrigins)

	read := doProjectRequest(t, client, http.MethodGet, srv.URL+"/projects/"+created.ProjectID, sessionToken, nil)
	defer func() { _ = read.Body.Close() }()
	require.Equal(t, http.StatusOK, read.StatusCode)
	require.Equal(t, created.AllowedOrigins, decodeAllowedOriginsResponse(t, read).AllowedOrigins)
}

func TestProjectsHTTP_AllowedOriginsCanBePatched(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, validCreateProjectBody())
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusCreated, resp.StatusCode)
	created := decodeAllowedOriginsResponse(t, resp)
	require.Empty(t, created.AllowedOrigins, "a single-origin project must not be handed an allowlist it never asked for")

	patched := doProjectRequest(t, client, http.MethodPatch, srv.URL+"/projects/"+created.ProjectID, sessionToken,
		map[string]any{"allowed_origins": []string{"http://target-api:7102"}})
	defer func() { _ = patched.Body.Close() }()
	require.Equal(t, http.StatusOK, patched.StatusCode)
	require.Equal(t, []string{"http://target-api:7102"}, decodeAllowedOriginsResponse(t, patched).AllowedOrigins)
}

// The gate has to be enforced at the boundary a caller actually reaches, not
// only in the service. A 400 here is what stops allowed_origins becoming a way
// to aim a run at a host base_url would have been refused for.
func TestProjectsHTTP_AProductionLookingAllowedOriginReturns400(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	body := validCreateProjectBody()
	body["allowed_origins"] = []string{"http://target-api:7102", "https://acme.com"}

	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, body)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusBadRequest, resp.StatusCode,
		"an accepted first entry must not carry a refused second one past the gate")
}

type allowedOriginsResponseBody struct {
	ProjectID      string   `json:"project_id"`
	AllowedOrigins []string `json:"allowed_origins"`
}

// The caller closes the body: bodyclose reads the call site, not this helper,
// and a close it cannot see is a close it reports as missing.
func decodeAllowedOriginsResponse(t *testing.T, resp *http.Response) allowedOriginsResponseBody {
	t.Helper()
	raw, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	var p allowedOriginsResponseBody
	require.NoError(t, json.Unmarshal(raw, &p), "body: %s", raw)
	return p
}
