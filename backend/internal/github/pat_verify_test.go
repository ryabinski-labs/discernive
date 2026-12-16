package github

import (
	"context"
	"net/http"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

const verifyTestToken = "github_pat_" + "11VERIFYTEST0aBcDeFgHi_" + "JkLmNoPqRsTuVwXyZ0123456"

// GET /user is reachable by every fine-grained token regardless of which
// repositories it was scoped to, which is what makes a failure here mean
// "this token is bad" rather than "this token does not cover that repo".
func TestVerifyPATReportsTheLoginAndExpiry(t *testing.T) {
	client := testPATClient(t, func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/user", r.URL.Path)
		require.Equal(t, "Bearer "+verifyTestToken, r.Header.Get("Authorization"))
		w.Header().Set(tokenExpiryHeader, "2026-12-01 07:00:00 UTC")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"login":"octocat","id":583231}`))
	})

	identity, err := client.VerifyPAT(context.Background(), verifyTestToken)
	require.NoError(t, err)
	require.Equal(t, "octocat", identity.Login)
	require.Equal(t, "2026-12-01 07:00:00 UTC", identity.ExpiresAt)
}

// A non-expiring token simply has no header. That is a fact worth reporting
// as "does not expire", not an error and not a missing value.
func TestVerifyPATReportsNoExpiryWhenGitHubSetsNoHeader(t *testing.T) {
	client := testPATClient(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"login":"octocat"}`))
	})

	identity, err := client.VerifyPAT(context.Background(), verifyTestToken)
	require.NoError(t, err)
	require.Equal(t, "octocat", identity.Login)
	require.Empty(t, identity.ExpiresAt)
}

// The token is the tenant's, so GitHub's 401 is about what they typed, not
// about this platform's own credentials — it classifies as invalid input
// (see requireSuccessFor's callerCredential). Returning 401 here would make
// the settings screen look as though the operator's own session had expired,
// which is the one thing that is definitely not wrong.
//
// The message has to say the token was rejected, and the upstream body must
// not travel with it.
func TestVerifyPATBlamesTheTokenNotTheSessionAndDoesNotLeakIt(t *testing.T) {
	client := testPATClient(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"message":"Bad credentials","documentation_url":"https://docs.github.com"}`))
	})

	_, err := client.VerifyPAT(context.Background(), verifyTestToken)
	require.Error(t, err)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.NotErrorIs(t, err, apperr.ErrUnauthorized)

	message, ok := apperr.Message(err)
	require.True(t, ok)
	require.Contains(t, message, "personal access token")

	require.NotContains(t, err.Error(), verifyTestToken)
	require.NotContains(t, err.Error(), "documentation_url")
}

// A token that is live but cannot see the resource is a different problem
// with a different fix, and must not be reported as a bad token.
func TestVerifyPATDistinguishesAScopeProblemFromABadToken(t *testing.T) {
	client := testPATClient(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	})

	_, err := client.VerifyPAT(context.Background(), verifyTestToken)
	require.Error(t, err)
	message, ok := apperr.Message(err)
	require.True(t, ok)
	require.Contains(t, message, "scopes")
}

// A 2xx whose body is not a user is a broken upstream, not a valid token.
// Accepting it would store a token verified as belonging to nobody.
func TestVerifyPATRejectsASuccessfulResponseWithNoLogin(t *testing.T) {
	for _, body := range []string{`{}`, `{"login":""}`, `not json`} {
		client := testPATClient(t, func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(body))
		})
		_, err := client.VerifyPAT(context.Background(), verifyTestToken)
		require.Errorf(t, err, "expected %q to be refused", body)
		require.NotContains(t, err.Error(), verifyTestToken)
	}
}
