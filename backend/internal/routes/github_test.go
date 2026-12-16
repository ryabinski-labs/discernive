package routes_test

// The two endpoints this platform's own self-test filed as Criticals, and the
// reason it filed them: on any deployment without the GitHub App — which is
// the default, GITHUB_APP_ENABLED unset — both answered 500 "internal server
// error".
//
// There were no tests here at all before these. That is how a bare
// errors.New reached a switch whose default arm is "the control plane broke".

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/routes"
)

// sessionToken drives the real magic-link flow to get a bearer token, the same
// way a signed-in caller reaches these endpoints. Without a session the
// handlers are never entered and both endpoints answer 401, which is what
// makes an unauthenticated probe of this bug come back clean.
func sessionToken(t *testing.T, router http.Handler, mailer interface{ lastToken(*testing.T) string }) string {
	t.Helper()
	body, err := json.Marshal(map[string]string{"email": uniqueTestEmail(t)})
	require.NoError(t, err)

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/auth/magic-link", bytes.NewReader(body)))
	require.Equal(t, http.StatusOK, rec.Code)

	verifyBody, err := json.Marshal(map[string]string{"token": mailer.lastToken(t)})
	require.NoError(t, err)
	verifyRec := httptest.NewRecorder()
	router.ServeHTTP(verifyRec, httptest.NewRequest(http.MethodPost, "/auth/verify", bytes.NewReader(verifyBody)))
	require.Equal(t, http.StatusOK, verifyRec.Code)

	var resp struct {
		SessionToken string `json:"session_token"`
	}
	require.NoError(t, json.Unmarshal(verifyRec.Body.Bytes(), &resp))
	require.NotEmpty(t, resp.SessionToken)
	return resp.SessionToken
}

func TestGitHubEndpointsOnADeploymentWithoutTheApp(t *testing.T) {
	_, mailer := newAuthTestService(t)
	router := routes.NewRouter()
	token := sessionToken(t, router, mailer)

	// ConfigureGitHub is never called with a service here, which is exactly
	// what cmd/api does when GITHUB_APP_ENABLED is unset.
	cases := []struct {
		name   string
		method string
		path   string
	}{
		{"list", http.MethodGet, "/github/installations"},
		{"sync", http.MethodPost, "/github/installations/dummy/sync"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, nil)
			req.Header.Set("Authorization", "Bearer "+token)
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)

			// 501, not 500. Nothing broke; this deployment does not offer the
			// feature, and no retry changes that.
			require.Equal(t, http.StatusNotImplemented, rec.Code,
				"an unconfigured optional integration is not an internal server error")

			var body struct {
				Error struct {
					Code    string `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
			}
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
			require.Equal(t, "not_configured", body.Error.Code)

			// The message has to be actionable by the only person who can act
			// on it. "internal server error" told an operator nothing, and
			// told the platform's own tester so little that it invented a
			// panic and an id-validation bug to explain the status code.
			require.Contains(t, body.Error.Message, "GITHUB_APP_ENABLED",
				"name the setting an operator has to change")
			require.NotContains(t, body.Error.Message, "ConfigureGitHub",
				"a Go symbol is not something an operator can act on")
			require.NotContains(t, body.Error.Message, "Try again",
				"this condition is permanent until an operator changes it")
		})
	}
}

// The guard that keeps the fix honest: the endpoints must still refuse an
// anonymous caller before they say anything about configuration. A 501 handed
// to an unauthenticated request would leak this deployment's feature set to
// anyone who asked.
func TestGitHubEndpointsStillRefuseAnAnonymousCaller(t *testing.T) {
	newAuthTestService(t)
	router := routes.NewRouter()

	for _, path := range []string{"/github/installations", "/github/installations/dummy/sync"} {
		rec := httptest.NewRecorder()
		method := http.MethodGet
		if path != "/github/installations" {
			method = http.MethodPost
		}
		router.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
		require.Equal(t, http.StatusUnauthorized, rec.Code, path)
	}
}
