package routes_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/routes"
)

// A run pointed at this platform signs in to the same single tenant that owns
// every other project (docs/adr/0004), so its session can write to all of them:
// rewrite example-math's credentials, flip its production authorization, strike
// out its capability map. There is no DELETE /projects and no undo for a PATCH,
// so none of that is recoverable through the API that did it, and in a report
// it would read as ordinary product testing.
//
// The withholding is therefore scoped to writes, not to runs. Each case below
// creates its subject *before* naming the session an agent, so the 403 that
// follows is the withholding and not some unrelated refusal — the same session,
// the same object, allowed a moment earlier.
func TestAgentSessionMayNotWriteToProjects(t *testing.T) {
	email := uniqueTestEmail(t)
	_, sessionToken := newProjectsTestStackAs(t, email)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	// Allowed a moment earlier, by this exact session.
	resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, validCreateProjectBody())
	body, _ := io.ReadAll(resp.Body)
	require.NoError(t, resp.Body.Close())
	require.Equal(t, http.StatusCreated, resp.StatusCode, "%s", body)

	var created struct {
		ProjectID string `json:"project_id"`
	}
	require.NoError(t, json.Unmarshal(body, &created))
	require.NotEmpty(t, created.ProjectID)

	// Upper-cased on the way in: an operator types the address by hand into a
	// manifest, and a casing difference must not silently disarm the guard.
	routes.ConfigureAgentEmails([]string{strings.ToUpper(email)})
	t.Cleanup(func() { routes.ConfigureAgentEmails(nil) })

	t.Run("may not create another project", func(t *testing.T) {
		resp := doProjectRequest(t, client, http.MethodPost, srv.URL+"/projects", sessionToken, validCreateProjectBody())
		body, _ := io.ReadAll(resp.Body)
		require.NoError(t, resp.Body.Close())
		require.Equal(t, http.StatusForbidden, resp.StatusCode, "%s", body)
		require.Contains(t, string(body), "A run may not create projects",
			"the reason has to name the policy, or the run files a finding that the endpoint is broken")
	})

	// The one that matters most: base_url, credentials and
	// production_authorization all live behind this single endpoint, on every
	// project in the tenant rather than only the one under test.
	t.Run("may not change a project's configuration", func(t *testing.T) {
		resp := doProjectRequest(t, client, http.MethodPatch, srv.URL+"/projects/"+created.ProjectID, sessionToken,
			map[string]any{"base_url": "http://somewhere-else:7101"})
		body, _ := io.ReadAll(resp.Body)
		require.NoError(t, resp.Body.Close())
		require.Equal(t, http.StatusForbidden, resp.StatusCode, "%s", body)
		require.Contains(t, string(body), "A run may not change a project's configuration")
	})

	// Reads stay open, and this is the point of the whole design rather than an
	// oversight in it: a run that cannot read the product it was pointed at
	// measures nothing, and reads are what its findings are made of.
	t.Run("still reads every project it could before", func(t *testing.T) {
		for _, path := range []string{"/projects", "/projects/" + created.ProjectID} {
			resp := doProjectRequest(t, client, http.MethodGet, srv.URL+path, sessionToken, nil)
			body, _ := io.ReadAll(resp.Body)
			require.NoError(t, resp.Body.Close())
			require.Equal(t, http.StatusOK, resp.StatusCode, "GET %s: %s", path, body)
		}
	})
}

// The capability map is the other side of the control plane a self-test can
// reach: an agent that removed capabilities would be editing the very
// denominator its own coverage is scored against.
func TestAgentSessionMayNotWriteToCapabilities(t *testing.T) {
	stack := newCapabilitiesTestStack(t)
	tenantID := "agent-cap-tenant-" + randHex(t)
	email := uniqueTestEmail(t)
	session := stack.sessionTokenAs(t, tenantID, email)
	projectID := createTestProject(t, stack.dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	capID := seedCapability(t, client, srv.URL, session, projectID, "api:/checkout:pay")

	routes.ConfigureAgentEmails([]string{strings.ToUpper(email)})
	t.Cleanup(func() { routes.ConfigureAgentEmails(nil) })

	cases := []struct {
		name, method, path, want string
		body                     any
	}{
		{"accept a map", http.MethodPost, "/projects/" + projectID + "/capabilities",
			"A run may not accept a capability map", validCapabilityMapBody("api:/checkout:refund")},
		{"change one", http.MethodPatch, "/capabilities/" + capID,
			"A run may not change a capability", map[string]any{"priority": "P1"}},
		{"remove one", http.MethodDelete, "/capabilities/" + capID,
			"A run may not remove a capability", nil},
		{"restore one", http.MethodPost, "/capabilities/" + capID + "/restore",
			"A run may not restore a capability", nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := doProjectRequest(t, client, tc.method, srv.URL+tc.path, session, tc.body)
			body, _ := io.ReadAll(resp.Body)
			require.NoError(t, resp.Body.Close())
			require.Equal(t, http.StatusForbidden, resp.StatusCode, "%s", body)
			require.Contains(t, string(body), tc.want)
		})
	}

	// Same control as the projects case: the map is still fully readable.
	resp := doProjectRequest(t, client, http.MethodGet, srv.URL+"/projects/"+projectID+"/capabilities", session, nil)
	body, _ := io.ReadAll(resp.Body)
	require.NoError(t, resp.Body.Close())
	require.Equal(t, http.StatusOK, resp.StatusCode, "%s", body)
}

// An address nobody named must keep writing, or the guard would take the
// platform down for every ordinary operator rather than only refusing runs.
func TestOrdinarySessionStillWritesWhileAnAgentIsConfigured(t *testing.T) {
	_, sessionToken := newProjectsTestStack(t)

	routes.ConfigureAgentEmails([]string{"someone-else@example.com"})
	t.Cleanup(func() { routes.ConfigureAgentEmails(nil) })

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	resp := doProjectRequest(t, srv.Client(), http.MethodPost, srv.URL+"/projects", sessionToken, validCreateProjectBody())
	body, _ := io.ReadAll(resp.Body)
	require.NoError(t, resp.Body.Close())
	require.Equal(t, http.StatusCreated, resp.StatusCode, "%s", body)
}
