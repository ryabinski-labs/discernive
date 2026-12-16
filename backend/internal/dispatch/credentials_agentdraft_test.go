package dispatch_test

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dispatch"
	"github.com/ryabinski-labs/discernive/backend/internal/integrations"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// sealAPIKey produces the stored form an AgentDraft integration row carries,
// under the same master key the resolver below is given.
func sealAPIKey(t *testing.T, masterKey, apiKey string) []byte {
	t.Helper()
	provider, err := secrets.NewLocalKeyProvider([]byte(masterKey))
	require.NoError(t, err)
	manager, err := secrets.NewManager(provider)
	require.NoError(t, err)
	sealed, err := manager.Seal(context.Background(), []byte(apiKey))
	require.NoError(t, err)
	stored, err := sealed.MarshalBinary()
	require.NoError(t, err)
	return stored
}

func lookupReturning(integration db.AgentDraftIntegration) dispatch.AgentDraftLookup {
	return func(context.Context, string) (db.AgentDraftIntegration, error) { return integration, nil }
}

func lookupNotFound() dispatch.AgentDraftLookup {
	return func(context.Context, string) (db.AgentDraftIntegration, error) {
		return db.AgentDraftIntegration{}, apperr.ErrNotFound
	}
}

// The point of the whole feature: a project that configures no AgentDraft
// credentials of its own still gets a working mailbox, from its tenant.
func TestResolver_TenantIntegrationSuppliesMailboxCredentialsToAProjectWithNone(t *testing.T) {
	resolve, err := dispatch.NewSecretsCredentialResolver("local", []byte(testMasterKey), "",
		lookupReturning(db.AgentDraftIntegration{
			TenantID:     "tenant-1",
			InboxAddress: "agt_example@inbox.agentdraft.io",
			APIKey:       sealAPIKey(t, testMasterKey, "avs_live_tenant"),
		}))
	require.NoError(t, err)

	project := db.Project{
		TenantID:    "tenant-1",
		Credentials: sealCredentials(t, testMasterKey, map[string]string{"login_request_path": "/auth/request-link"}),
	}

	got, err := resolve(context.Background(), project)
	require.NoError(t, err)
	require.Equal(t, map[string]string{
		// From the project: the target product's own login shape.
		"login_request_path": "/auth/request-link",
		// From the tenant: the AgentDraft account.
		"login_email":      "agt_example@inbox.agentdraft.io",
		"mailbox_api_key":  "avs_live_tenant",
		"mailbox_base_url": integrations.DefaultAgentDraftBaseURL,
	}, got)
}

// A project with no credentials at all is still reachable behind a
// passwordless login once its tenant is configured.
func TestResolver_TenantIntegrationAppliesToAProjectWithNoCredentialsAtAll(t *testing.T) {
	resolve, err := dispatch.NewSecretsCredentialResolver("local", []byte(testMasterKey), "",
		lookupReturning(db.AgentDraftIntegration{
			TenantID:     "tenant-1",
			InboxAddress: "agt_example@inbox.agentdraft.io",
			BaseURL:      "https://stub.example",
			APIKey:       sealAPIKey(t, testMasterKey, "avs_live_tenant"),
		}))
	require.NoError(t, err)

	got, err := resolve(context.Background(), db.Project{TenantID: "tenant-1"})
	require.NoError(t, err)
	require.Equal(t, map[string]string{
		"login_email":      "agt_example@inbox.agentdraft.io",
		"mailbox_api_key":  "avs_live_tenant",
		"mailbox_base_url": "https://stub.example",
	}, got)
}

// Rotation has to reach projects sealed before the tenant setting existed.
// If a stale per-project copy won, rotating the tenant key would leave old
// projects authenticating with the revoked one.
func TestResolver_TenantIntegrationOverridesStaleProjectLevelCopies(t *testing.T) {
	resolve, err := dispatch.NewSecretsCredentialResolver("local", []byte(testMasterKey), "",
		lookupReturning(db.AgentDraftIntegration{
			TenantID:     "tenant-1",
			InboxAddress: "agt_new@inbox.agentdraft.io",
			APIKey:       sealAPIKey(t, testMasterKey, "avs_live_rotated"),
		}))
	require.NoError(t, err)

	project := db.Project{
		TenantID: "tenant-1",
		Credentials: sealCredentials(t, testMasterKey, map[string]string{
			"login_email":       "agt_old@inbox.agentdraft.io",
			"mailbox_api_key":   "avs_live_revoked",
			"mailbox_base_url":  "https://old.example",
			"login_token_param": "token",
		}),
	}

	got, err := resolve(context.Background(), project)
	require.NoError(t, err)
	require.Equal(t, "agt_new@inbox.agentdraft.io", got["login_email"])
	require.Equal(t, "avs_live_rotated", got["mailbox_api_key"])
	require.Equal(t, integrations.DefaultAgentDraftBaseURL, got["mailbox_base_url"])
	// The product's own login shape is untouched by the tenant account.
	require.Equal(t, "token", got["login_token_param"])
}

// The deprecation grace path. Taking a legacy project's own values away at
// the same moment the tenant setting is introduced would break a working
// project to enforce a rule it has not yet had the chance to satisfy.
func TestResolver_LegacyProjectCredentialsSurviveWhenTheTenantHasNoIntegration(t *testing.T) {
	resolve, err := dispatch.NewSecretsCredentialResolver("local", []byte(testMasterKey), "", lookupNotFound())
	require.NoError(t, err)

	legacy := map[string]string{
		"login_email":      "agt_old@inbox.agentdraft.io",
		"mailbox_api_key":  "avs_live_legacy",
		"mailbox_base_url": "https://old.example",
	}
	project := db.Project{TenantID: "tenant-1", Credentials: sealCredentials(t, testMasterKey, legacy)}

	got, err := resolve(context.Background(), project)
	require.NoError(t, err)
	require.Equal(t, legacy, got)
}

// A project's non-AgentDraft credentials must never be disturbed by the
// merge — those are the target's own env vars and password login.
func TestResolver_NonAgentDraftCredentialsAreUntouched(t *testing.T) {
	resolve, err := dispatch.NewSecretsCredentialResolver("local", []byte(testMasterKey), "",
		lookupReturning(db.AgentDraftIntegration{
			TenantID:     "tenant-1",
			InboxAddress: "agt@inbox.agentdraft.io",
			APIKey:       sealAPIKey(t, testMasterKey, "avs_live_tenant"),
		}))
	require.NoError(t, err)

	project := db.Project{
		TenantID:    "tenant-1",
		Credentials: sealCredentials(t, testMasterKey, map[string]string{"username": "qa@example.test", "password": "hunter2", "STRIPE_KEY": "sk_test_x"}),
	}

	got, err := resolve(context.Background(), project)
	require.NoError(t, err)
	require.Equal(t, "qa@example.test", got["username"])
	require.Equal(t, "hunter2", got["password"])
	require.Equal(t, "sk_test_x", got["STRIPE_KEY"])
}

// A lookup failure that is not "not found" is infrastructure being down. It
// must fail the dispatch rather than quietly starting a run that cannot log
// in and reporting the product as broken.
func TestResolver_LookupFailureFailsTheDispatch(t *testing.T) {
	resolve, err := dispatch.NewSecretsCredentialResolver("local", []byte(testMasterKey), "",
		func(context.Context, string) (db.AgentDraftIntegration, error) {
			return db.AgentDraftIntegration{}, errors.New("dynamodb unavailable")
		})
	require.NoError(t, err)

	_, err = resolve(context.Background(), db.Project{TenantID: "tenant-1"})
	require.Error(t, err)
	require.Contains(t, err.Error(), "agentdraft")
}

// An integration saved with an address but no key yet (mid-setup) supplies
// what it has without inventing an empty key the runner would try to use.
func TestResolver_IntegrationWithoutAKeySuppliesNoKey(t *testing.T) {
	resolve, err := dispatch.NewSecretsCredentialResolver("local", []byte(testMasterKey), "",
		lookupReturning(db.AgentDraftIntegration{TenantID: "tenant-1", InboxAddress: "agt@inbox.agentdraft.io"}))
	require.NoError(t, err)

	got, err := resolve(context.Background(), db.Project{TenantID: "tenant-1"})
	require.NoError(t, err)
	require.Equal(t, "agt@inbox.agentdraft.io", got["login_email"])
	_, hasKey := got["mailbox_api_key"]
	require.False(t, hasKey)
}

// A nil lookup is how a deployment without the integration wired behaves:
// the project's own credentials, verbatim.
func TestResolver_NilLookupLeavesProjectCredentialsAlone(t *testing.T) {
	resolve, err := dispatch.NewSecretsCredentialResolver("local", []byte(testMasterKey), "", nil)
	require.NoError(t, err)

	got, err := resolve(context.Background(), db.Project{
		TenantID:    "tenant-1",
		Credentials: sealCredentials(t, testMasterKey, map[string]string{"username": "qa"}),
	})
	require.NoError(t, err)
	require.Equal(t, map[string]string{"username": "qa"}, got)
}
