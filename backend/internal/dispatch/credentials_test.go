package dispatch_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dispatch"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

const testMasterKey = "dispatch-resolver-test-master-k1" // exactly 32 bytes

// sealCredentials produces the stored form a project row carries, using the
// same master key NewSecretsCredentialResolver is given below.
func sealCredentials(t *testing.T, masterKey string, creds map[string]string) []byte {
	t.Helper()
	provider, err := secrets.NewLocalKeyProvider([]byte(masterKey))
	require.NoError(t, err)
	manager, err := secrets.NewManager(provider)
	require.NoError(t, err)

	plaintext, err := json.Marshal(creds)
	require.NoError(t, err)
	sealed, err := manager.Seal(context.Background(), plaintext)
	require.NoError(t, err)
	stored, err := sealed.MarshalBinary()
	require.NoError(t, err)
	return stored
}

// The dispatcher's whole credential path in one assertion: config names a
// key provider, and a project sealed under that provider comes back as
// plaintext at dispatch time. This lives here rather than in cmd/dispatcher
// so the wiring is exercised by a test instead of only by production.
func TestNewSecretsCredentialResolver_UnsealsAProjectSealedUnderTheSameKey(t *testing.T) {
	resolve, err := dispatch.NewSecretsCredentialResolver("local", []byte(testMasterKey), "", nil)
	require.NoError(t, err)

	project := db.Project{Credentials: sealCredentials(t, testMasterKey, map[string]string{"username": "qa@example.test", "password": "hunter2"})}

	got, err := resolve(context.Background(), project)

	require.NoError(t, err)
	require.Equal(t, map[string]string{"username": "qa@example.test", "password": "hunter2"}, got)
}

// A project sealed under a different master key must fail loudly. Silently
// returning no credentials would run the project's login-gated capabilities
// as an anonymous visitor and report the result as a clean pass.
func TestNewSecretsCredentialResolver_FailsWhenTheProjectWasSealedUnderAnotherKey(t *testing.T) {
	resolve, err := dispatch.NewSecretsCredentialResolver("local", []byte(testMasterKey), "", nil)
	require.NoError(t, err)

	project := db.Project{Credentials: sealCredentials(t, "dispatch-resolver-test-master-k2", map[string]string{"password": "hunter2"})}

	_, err = resolve(context.Background(), project)

	require.Error(t, err)
}

// Plaintext that is not a JSON object of string->string is corruption, not
// an empty credential set.
func TestNewSecretsCredentialResolver_FailsOnPlaintextThatIsNotACredentialMap(t *testing.T) {
	provider, err := secrets.NewLocalKeyProvider([]byte(testMasterKey))
	require.NoError(t, err)
	manager, err := secrets.NewManager(provider)
	require.NoError(t, err)
	sealed, err := manager.Seal(context.Background(), []byte("not json at all"))
	require.NoError(t, err)
	stored, err := sealed.MarshalBinary()
	require.NoError(t, err)

	resolve, err := dispatch.NewSecretsCredentialResolver("local", []byte(testMasterKey), "", nil)
	require.NoError(t, err)

	_, err = resolve(context.Background(), db.Project{Credentials: stored})

	require.Error(t, err)
}

// Misconfiguration must fail at startup, where it is one unmistakable
// message in the dispatcher's first log lines, rather than at the first run
// dispatch — by which point a customer is already waiting on a result.
func TestNewSecretsCredentialResolver_RejectsMisconfiguration(t *testing.T) {
	t.Run("unknown provider name", func(t *testing.T) {
		_, err := dispatch.NewSecretsCredentialResolver("vault", []byte(testMasterKey), "", nil)
		require.Error(t, err)
	})

	t.Run("local provider with a master key of the wrong length", func(t *testing.T) {
		_, err := dispatch.NewSecretsCredentialResolver("local", []byte("too short"), "", nil)
		require.Error(t, err)
	})
}
