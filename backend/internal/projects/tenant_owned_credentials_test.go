package projects

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// The refusal that makes "configure AgentDraft once per tenant" true rather
// than merely available: if a project could still set these, the duplication
// the tenant integration removes would quietly come back, and a rotated key
// would leave two places to edit.
func TestValidateCredentialNames_RefusesTenantOwnedNames(t *testing.T) {
	for _, name := range []string{"mailbox_api_key", "mailbox_base_url", "login_email"} {
		t.Run(name, func(t *testing.T) {
			err := validateCredentialNames(map[string]string{name: "x"})
			require.ErrorIs(t, err, apperr.ErrInvalidInput)

			msg, ok := apperr.Message(err)
			require.True(t, ok)
			require.Contains(t, msg, name)
			// The message has to say where to go instead, or the operator is
			// left with a refusal and no next step.
			require.Contains(t, msg, "Settings")
		})
	}
}

// An empty value is still the name being set: accepting it would let a
// project blank out the tenant's address for itself, which is exactly the
// per-project override this model does not have.
func TestValidateCredentialNames_RefusesEvenAnEmptyValue(t *testing.T) {
	require.ErrorIs(t, validateCredentialNames(map[string]string{"mailbox_api_key": ""}), apperr.ErrInvalidInput)
}

func TestValidateCredentialNames_ListsEveryOffenderAtOnce(t *testing.T) {
	err := validateCredentialNames(map[string]string{
		"mailbox_api_key":  "k",
		"login_email":      "a@b.io",
		"mailbox_base_url": "https://api.agentdraft.io",
	})
	require.Error(t, err)
	msg, ok := apperr.Message(err)
	require.True(t, ok)
	for _, name := range []string{"mailbox_api_key", "login_email", "mailbox_base_url"} {
		require.Contains(t, msg, name)
	}
	require.Contains(t, msg, "are configured once", "plural phrasing when several are named")
}

func TestValidateCredentialNames_SingularPhrasingForOneOffender(t *testing.T) {
	err := validateCredentialNames(map[string]string{"mailbox_api_key": "k"})
	msg, ok := apperr.Message(err)
	require.True(t, ok)
	require.Contains(t, msg, "is configured once")
	require.Contains(t, msg, "Remove it from")
}

// The other half of the seam. These describe the target product's login
// route, not the AgentDraft account, so two products under one tenant must
// still be able to set them independently.
func TestValidateCredentialNames_AllowsProductLoginShapeAndOrdinaryEnvVars(t *testing.T) {
	require.NoError(t, validateCredentialNames(map[string]string{
		"login_request_path": "/auth/request-link",
		"login_verify_path":  "/auth/verify",
		"login_refresh_path": "/auth/refresh",
		"login_token_param":  "token",
		"username":           "qa@example.test",
		"password":           "hunter2",
		"STRIPE_KEY":         "sk_test_x",
	}))
	require.NoError(t, validateCredentialNames(nil))
	require.NoError(t, validateCredentialNames(map[string]string{}))
}
