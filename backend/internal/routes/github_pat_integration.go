package routes

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/integrations"
)

// githubPATService is the integrations.GitHubPATService every handler in
// this file calls into. ConfigureGitHubPAT sets it once at process startup —
// see cmd/api/main.go — mirroring integrations.go's agentDraftService.
var githubPATService *integrations.GitHubPATService

// ConfigureGitHubPAT wires this file's handlers to a concrete service.
func ConfigureGitHubPAT(svc *integrations.GitHubPATService) {
	githubPATService = svc
}

var errGitHubPATNotConfigured = errors.New("routes: integrations.ConfigureGitHubPAT was never called")

// The path names the credential rather than the vendor. A tenant may have
// both a GitHub App installation (/github/installations) and an account-wide
// personal access token, and they are different things with different
// lifecycles — a path called /integrations/github would have to be read
// twice to know which.
func init() {
	Register(http.MethodGet, "/integrations/github-pat", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleGetGitHubPATIntegration)(w, r)
	})
	Register(http.MethodPut, "/integrations/github-pat", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handlePutGitHubPATIntegration)(w, r)
	})
	Register(http.MethodDelete, "/integrations/github-pat", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleDeleteGitHubPATIntegration)(w, r)
	})
}

// githubPATRequest is the wire shape of PUT /integrations/github-pat.
//
// The token is the whole integration, so unlike agentDraftRequest there is
// no "omit it to keep the stored one" case: nothing else here is editable.
type githubPATRequest struct {
	Token string `json:"token"`
}

// githubPATResponse is the wire shape of every response from this file —
// never db.GitHubPATIntegration directly. It carries has_token instead of
// the sealed bytes, exactly as agentDraftResponse carries has_api_key.
type githubPATResponse struct {
	Configured    bool   `json:"configured"`
	HasToken      bool   `json:"has_token"`
	VerifiedLogin string `json:"verified_login,omitempty"`
	VerifiedAt    string `json:"verified_at,omitempty"`
	// ExpiresAt is GitHub's own reported expiry for the stored token, or
	// empty when it does not expire. A fine-grained token expires by
	// default, and its expiry takes every project in the tenant that relies
	// on it with it — so it is shown, not merely stored.
	ExpiresAt string `json:"expires_at,omitempty"`
	CreatedAt string `json:"created_at,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`
}

// toGitHubPATResponse builds the API response. This is the only place in
// this file allowed to read db.GitHubPATIntegration.Token, and it reads only
// its length (via integrations.HasGitHubToken), never its bytes.
func toGitHubPATResponse(integration db.GitHubPATIntegration) githubPATResponse {
	return githubPATResponse{
		Configured:    true,
		HasToken:      integrations.HasGitHubToken(integration),
		VerifiedLogin: integration.VerifiedLogin,
		VerifiedAt:    integration.VerifiedAt,
		ExpiresAt:     integration.ExpiresAt,
		CreatedAt:     integration.CreatedAt,
		UpdatedAt:     integration.UpdatedAt,
	}
}

// handleGetGitHubPATIntegration implements GET /integrations/github-pat.
//
// A tenant with no token gets 200 and {"configured": false}, not 404 — for
// the same reason the AgentDraft endpoint does. The settings screen always
// has something to render, and so does the New project form, which asks this
// endpoint whether it still has to demand a per-project token.
func handleGetGitHubPATIntegration(w http.ResponseWriter, r *http.Request) {
	if githubPATService == nil {
		WriteError(w, errGitHubPATNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}
	integration, err := githubPATService.Get(r.Context(), tenantID)
	if err != nil {
		if errors.Is(err, apperr.ErrNotFound) {
			writeJSON(w, http.StatusOK, githubPATResponse{Configured: false})
			return
		}
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toGitHubPATResponse(integration))
}

// handlePutGitHubPATIntegration implements PUT /integrations/github-pat.
func handlePutGitHubPATIntegration(w http.ResponseWriter, r *http.Request) {
	if githubPATService == nil {
		WriteError(w, errGitHubPATNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "change the account-wide GitHub token") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	var body githubPATRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		WriteError(w, invalidInput("decoding request body"))
		return
	}

	integration, err := githubPATService.Put(r.Context(), tenantID, body.Token)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toGitHubPATResponse(integration))
}

// handleDeleteGitHubPATIntegration implements DELETE
// /integrations/github-pat.
func handleDeleteGitHubPATIntegration(w http.ResponseWriter, r *http.Request) {
	if githubPATService == nil {
		WriteError(w, errGitHubPATNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "remove the account-wide GitHub token") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}
	if err := githubPATService.Delete(r.Context(), tenantID); err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, githubPATResponse{Configured: false})
}
