package secrets_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// AC3: a stored credential surfaces in read models as has_credentials: true
// and never as plaintext or ciphertext.
func TestDescribeStoredCredentialSurfacesHasCredentialsTrue(t *testing.T) {
	mgr := newTestManager(t)
	plaintext := []byte("sk_test_do_not_leak_me")
	sealed, err := mgr.Seal(context.Background(), plaintext)
	require.NoError(t, err)

	desc := secrets.Describe(sealed)
	require.True(t, desc.HasCredentials)

	out, err := json.Marshal(desc)
	require.NoError(t, err)
	require.JSONEq(t, `{"has_credentials":true}`, string(out))

	// The read model's serialized form must not contain the plaintext, and
	// (since it has no ciphertext field at all) cannot contain ciphertext
	// bytes either — but assert the plaintext exclusion explicitly, since
	// that's the failure mode a naive "just embed the Sealed struct"
	// implementation would produce.
	require.NotContains(t, string(out), "sk_test_do_not_leak_me")
}

func TestDescribeNilAndEmptySealedSurfacesHasCredentialsFalse(t *testing.T) {
	for name, sealed := range map[string]*secrets.Sealed{
		"nil":   nil,
		"empty": {},
	} {
		t.Run(name, func(t *testing.T) {
			desc := secrets.Describe(sealed)
			require.False(t, desc.HasCredentials)

			out, err := json.Marshal(desc)
			require.NoError(t, err)
			require.JSONEq(t, `{"has_credentials":false}`, string(out))
		})
	}
}

// Descriptor's only field is a bool: reflect over the type as a second,
// independent guard (beyond the JSON-shape assertion above) against a
// future edit that adds a ciphertext/plaintext field to the read model
// struct itself.
func TestDescriptorHasExactlyOneField(t *testing.T) {
	var d secrets.Descriptor
	out, err := json.Marshal(d)
	require.NoError(t, err)

	var asMap map[string]any
	require.NoError(t, json.Unmarshal(out, &asMap))
	require.Len(t, asMap, 1)
	require.Contains(t, asMap, "has_credentials")
}
