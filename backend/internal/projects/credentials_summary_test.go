package projects_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/projects"
)

// Scenarios from tdd/project-edit-prefill.tdd.yaml: the non-secret half of
// a sealed credential bundle that the edit form prefills from.

// summaryOf seals creds under the test master key and returns the summary a
// GET /projects/{id} response would carry.
func summaryOf(t *testing.T, creds map[string]string) *projects.CredentialSummary {
	t.Helper()
	plaintext, err := json.Marshal(creds)
	require.NoError(t, err)
	svc := projects.NewService(nil, nil, testSecretsManager(t))
	return svc.CredentialsSummary(context.Background(), db.Project{
		Credentials: sealWith(t, "projects-svc-test-master-key-32b", plaintext),
	})
}

// SC-001-a: summary carries allowlisted keys and has_password, never the password.
func TestSC001A_SummaryCarriesAllowlistedKeysNeverThePassword(t *testing.T) {
	summary := summaryOf(t, map[string]string{"username": "qa@example.com", "password": "s3cret"})

	require.NotNil(t, summary)
	require.Equal(t, "qa@example.com", summary.Username)
	require.True(t, summary.HasPassword)
	raw, err := json.Marshal(summary)
	require.NoError(t, err)
	require.NotContains(t, string(raw), "s3cret")
}

// SC-001-b: magic-link method is inferred from login_* keys (A-005).
func TestSC001B_MagicLinkMethodInferredFromLoginKeys(t *testing.T) {
	summary := summaryOf(t, map[string]string{"login_request_path": "/auth/request-link"})

	require.NotNil(t, summary)
	require.Equal(t, projects.LoginMethodMagicLink, summary.LoginMethod)
	require.Equal(t, "/auth/request-link", summary.LoginRequestPath)
}

// A magic-link bundle whose optional paths were all left blank carries only
// its explicit login_method, and must still be reported as magic link.
func TestExplicitMagicLinkMethodWithNoPaths(t *testing.T) {
	summary := summaryOf(t, map[string]string{"login_method": projects.LoginMethodMagicLink})

	require.NotNil(t, summary)
	require.Equal(t, projects.LoginMethodMagicLink, summary.LoginMethod)
}

// SC-001-c: a bundle with no known keys is reported as password and leaks nothing (A-003).
func TestSC001C_UnknownKeysReportPasswordAndLeakNothing(t *testing.T) {
	summary := summaryOf(t, map[string]string{"api_key": "abc"})

	require.NotNil(t, summary)
	require.Equal(t, projects.LoginMethodPassword, summary.LoginMethod)
	require.False(t, summary.HasPassword)
	raw, err := json.Marshal(summary)
	require.NoError(t, err)
	require.NotContains(t, string(raw), "abc")
	require.NotContains(t, string(raw), "api_key")
}

// SC-008-a: an unseal failure yields no summary instead of an error.
func TestSC008A_UnsealFailureYieldsNoSummary(t *testing.T) {
	p := db.Project{Credentials: []byte("not a sealed envelope")}
	svc := projects.NewService(nil, nil, testSecretsManager(t))

	require.True(t, projects.HasCredentials(p))
	require.Nil(t, svc.CredentialsSummary(context.Background(), p))
}

// updateCredentials creates a project sealed with stored, patches it with
// patch, and returns the bundle the dispatcher would now receive.
func updateCredentials(t *testing.T, stored, patch map[string]string) map[string]string {
	t.Helper()
	svc, tenantID := newTestService(t)
	ctx := context.Background()

	in := validInput()
	in.Credentials = stored
	created, err := svc.CreateProject(ctx, tenantID, in)
	require.NoError(t, err)

	_, err = svc.UpdateProject(ctx, tenantID, created.ProjectID, projects.UpdateInput{Credentials: &patch})
	require.NoError(t, err)

	after, err := svc.GetProject(ctx, tenantID, created.ProjectID)
	require.NoError(t, err)
	opened, err := projects.OpenCredentialsForRunDispatch(ctx, testSecretsManager(t), after)
	require.NoError(t, err)
	return opened
}

// SC-003-a (DL-002): a username-only PATCH keeps the stored password and any
// non-allowlisted key, because the edit form never sends a password it cannot read.
func TestSC003A_UsernameOnlyPatchKeepsStoredPassword(t *testing.T) {
	opened := updateCredentials(t,
		map[string]string{"username": "a@x.com", "password": "s3cret", "api_key": "k1"},
		map[string]string{"username": "b@x.com"},
	)
	require.Equal(t, map[string]string{"username": "b@x.com", "password": "s3cret", "api_key": "k1"}, opened)
}

// SC-004-a: a typed password replaces the stored one.
func TestSC004A_PatchWithPasswordReplacesIt(t *testing.T) {
	opened := updateCredentials(t,
		map[string]string{"username": "a@x.com", "password": "old"},
		map[string]string{"username": "a@x.com", "password": "new"},
	)
	require.Equal(t, "new", opened["password"])
}

// SC-005-a (A-001): switching login method replaces the whole bundle, so a
// password never follows a project onto a method that has no use for it.
func TestSC005A_SwitchingMethodDropsThePassword(t *testing.T) {
	opened := updateCredentials(t,
		map[string]string{"username": "a@x.com", "password": "s3cret"},
		map[string]string{"login_request_path": "/auth/request-link"},
	)
	require.Equal(t, map[string]string{"login_request_path": "/auth/request-link"}, opened)
}
