package projects_test

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/projects"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

func testSecretsManager(t *testing.T) *secrets.Manager {
	t.Helper()
	keyProvider, err := secrets.NewLocalKeyProvider([]byte("projects-svc-test-master-key-32b"))
	require.NoError(t, err)
	mgr, err := secrets.NewManager(keyProvider)
	require.NoError(t, err)
	return mgr
}

// FR-2.1's missing half. Credentials were sealed correctly on the write path
// and nothing ever recovered them, so a project whose capabilities sit behind
// a login was tested as an anonymous visitor. This is the round trip the
// dispatcher performs immediately before it spawns a runner.
func TestOpenCredentialsForRunDispatch_RoundTripsWhatCreateSealed(t *testing.T) {
	svc, tenantID := newTestService(t)
	ctx := context.Background()

	in := validInput()
	in.Credentials = map[string]string{"username": "qa@example.test", "password": "hunter2"}
	created, err := svc.CreateProject(ctx, tenantID, in)
	require.NoError(t, err)

	stored, err := svc.GetProject(ctx, tenantID, created.ProjectID)
	require.NoError(t, err)
	require.True(t, projects.HasCredentials(stored))

	opened, err := projects.OpenCredentialsForRunDispatch(ctx, testSecretsManager(t), stored)
	require.NoError(t, err)
	require.Equal(t, map[string]string{"username": "qa@example.test", "password": "hunter2"}, opened)
}

// "No credential configured" is an ordinary project, not an error — the
// dispatcher must run it with nothing injected rather than failing it.
func TestOpenCredentialsForRunDispatch_ReturnsNilForAProjectWithNoCredentials(t *testing.T) {
	opened, err := projects.OpenCredentialsForRunDispatch(context.Background(), testSecretsManager(t), db.Project{})

	require.NoError(t, err)
	require.Nil(t, opened)
}

// sealWith produces the stored form a project row carries, under an
// arbitrary master key, so the tests below can construct the two shapes
// that reach this function in production but never in a happy path: a
// project sealed under a key this process no longer holds, and ciphertext
// that decrypts cleanly into something that is not a credential map.
func sealWith(t *testing.T, masterKey string, plaintext []byte) []byte {
	t.Helper()
	provider, err := secrets.NewLocalKeyProvider([]byte(masterKey))
	require.NoError(t, err)
	mgr, err := secrets.NewManager(provider)
	require.NoError(t, err)
	sealed, err := mgr.Seal(context.Background(), plaintext)
	require.NoError(t, err)
	stored, err := sealed.MarshalBinary()
	require.NoError(t, err)
	return stored
}

// A master key rotated without re-sealing is the realistic way this breaks.
// It must surface as an error the dispatcher fails the run on, never as an
// empty credential set that quietly downgrades the run to anonymous.
func TestOpenCredentialsForRunDispatch_FailsWhenSealedUnderADifferentMasterKey(t *testing.T) {
	stored := sealWith(t, "some-other-projects-master-key-3", []byte(`{"password":"hunter2"}`))

	_, err := projects.OpenCredentialsForRunDispatch(context.Background(), testSecretsManager(t), db.Project{Credentials: stored})

	require.Error(t, err)
}

// Authentic ciphertext whose plaintext is not a JSON object is corruption,
// not "no credentials configured" — the two must not collapse into the same
// outcome.
func TestOpenCredentialsForRunDispatch_FailsWhenPlaintextIsNotACredentialMap(t *testing.T) {
	stored := sealWith(t, "projects-svc-test-master-key-32b", []byte("not json at all"))

	_, err := projects.OpenCredentialsForRunDispatch(context.Background(), testSecretsManager(t), db.Project{Credentials: stored})

	require.Error(t, err)
}

func TestOpenCredentialsForRunDispatch_FailsOnCorruptSealedBytes(t *testing.T) {
	_, err := projects.OpenCredentialsForRunDispatch(context.Background(), testSecretsManager(t), db.Project{Credentials: []byte("not a sealed envelope")})

	require.Error(t, err)
}
