package projects

import (
	"context"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/integrations"
)

// Login methods a credential bundle can describe. The edit form stores
// self_provisioned and magic_link as a login_method value; a magic-link bundle
// saved before that is recognised by its login_* keys, and a password bundle
// is the default (see loginMethodOf).
const (
	LoginMethodPassword        = "password"
	LoginMethodMagicLink       = "magic_link"
	LoginMethodSelfProvisioned = "self_provisioned"
)

// CredentialSummary is the non-secret half of a project's sealed credential
// bundle: what the edit form prefills so an operator can change one field
// without retyping the rest (docs/prd/project-edit-prefill.md).
//
// It is built from an allowlist, never by removing known secrets from the
// bundle: any name not listed here — the password, an API key an API caller
// stored, anything added to the runner later — stays sealed (A-003). The
// password itself is reduced to HasPassword.
type CredentialSummary struct {
	LoginMethod      string `json:"login_method"`
	Username         string `json:"username,omitempty"`
	LoginRequestPath string `json:"login_request_path,omitempty"`
	LoginVerifyPath  string `json:"login_verify_path,omitempty"`
	LoginTokenParam  string `json:"login_token_param,omitempty"`
	IdentityKeys     string `json:"identity_keys,omitempty"`
	OnboardingPath   string `json:"onboarding_path,omitempty"`
	HasPassword      bool   `json:"has_password"`
}

// summaryFields maps every allowlisted credential name to the summary field
// it fills. login_method is handled by loginMethodOf, not copied, so an
// absent key still yields a method.
func summaryFields(s *CredentialSummary) map[string]*string {
	return map[string]*string{
		"username":           &s.Username,
		"login_request_path": &s.LoginRequestPath,
		"login_verify_path":  &s.LoginVerifyPath,
		"login_token_param":  &s.LoginTokenParam,
		"identity_keys":      &s.IdentityKeys,
		"onboarding_path":    &s.OnboardingPath,
	}
}

// isSummarized reports whether name is one the summary exposes.
func isSummarized(name string) bool {
	if name == "login_method" {
		return true
	}
	_, ok := summaryFields(&CredentialSummary{})[name]
	return ok
}

// loginMethodOf resolves which login a bundle describes (A-005): an explicit
// login_method wins, then any magic-link key, then password. It mirrors how
// the edit form's buildCredentials writes each method.
func loginMethodOf(creds map[string]string) string {
	if m := creds["login_method"]; m != "" {
		return m
	}
	for _, name := range []string{"login_request_path", "login_verify_path", "login_token_param"} {
		if creds[name] != "" {
			return LoginMethodMagicLink
		}
	}
	return LoginMethodPassword
}

// SummarizeCredentials builds the CredentialSummary for a plaintext bundle.
// A nil or empty bundle has no summary.
func SummarizeCredentials(creds map[string]string) *CredentialSummary {
	if len(creds) == 0 {
		return nil
	}
	s := &CredentialSummary{LoginMethod: loginMethodOf(creds), HasPassword: creds["password"] != ""}
	for name, field := range summaryFields(s) {
		*field = creds[name]
	}
	return s
}

// CredentialsSummary returns the summary of p's stored credentials for the
// project read model, or nil when p has none.
//
// This relaxes the rule that a read model learns only whether a credential
// exists (secrets.Describe): the edit form needs the saved login settings to
// prefill them. The relaxation is bounded by the allowlist above, and the
// plaintext never leaves this package — route handlers receive only the
// summary, and TestNoRouteHandlerCallsDecryptForRunDispatch still holds.
//
// A bundle that cannot be opened yields nil rather than an error: the project
// is still readable and editable, and the form tells the operator to re-enter
// the credentials instead (SC-008).
func (s *Service) CredentialsSummary(ctx context.Context, p db.Project) *CredentialSummary {
	creds, err := OpenCredentialsForRunDispatch(ctx, s.secrets, p)
	if err != nil {
		return nil
	}
	return SummarizeCredentials(creds)
}

// mergeCredentials decides what an update's credential map becomes once the
// stored bundle is taken into account (DL-002).
//
// The edit form cannot read the stored password, so it sends the bundle
// without one when the operator leaves the password blank. When the method
// is unchanged, the stored password and every name the summary never showed
// the form are carried over; otherwise the incoming map replaces the bundle,
// so a password never follows a project onto a method with no use for it
// (A-001). An empty incoming map still clears the credentials, and a stored
// bundle that cannot be opened is simply replaced — the form has already
// told the operator to re-enter it.
func (s *Service) mergeCredentials(ctx context.Context, stored db.Project, incoming map[string]string) map[string]string {
	if len(incoming) == 0 {
		return incoming
	}
	if incoming["password"] != "" {
		return incoming
	}
	old, err := OpenCredentialsForRunDispatch(ctx, s.secrets, stored)
	if err != nil || len(old) == 0 || loginMethodOf(old) != loginMethodOf(incoming) {
		return incoming
	}

	tenantOwned := map[string]bool{}
	for _, name := range integrations.TenantOwnedCredentialNames() {
		tenantOwned[name] = true
	}
	merged := make(map[string]string, len(incoming)+len(old))
	for name, value := range old {
		// Names the form displays are the operator's to change or remove;
		// names this package now refuses on write are not carried forward.
		if isSummarized(name) || tenantOwned[name] {
			continue
		}
		merged[name] = value
	}
	for name, value := range incoming {
		if name == "password" && value == "" {
			continue // blank means "keep the stored one", not "clear it"
		}
		merged[name] = value
	}
	return merged
}
