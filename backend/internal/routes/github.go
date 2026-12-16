package routes

import (
	"fmt"
	"net/http"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/github"
)

var githubService *github.Service

func ConfigureGitHub(svc *github.Service) { githubService = svc }

// errGitHubNotConfigured is what both handlers return when this deployment was
// started without the GitHub App — GITHUB_APP_ENABLED unset or false, which is
// the default, so cmd/api never calls ConfigureGitHub with a service.
//
// It wraps apperr.ErrFeatureNotConfigured, and that wrapping is the whole
// point. As a bare errors.New it fell through classify's switch to the default
// arm: HTTP 500, body "internal server error", logged at Error. Every
// unconfigured deployment answered its own GitHub endpoints by claiming the
// control plane had broken.
//
// This platform found it by testing itself and filed two Criticals — correctly
// reproduced, and then explained wrong, because a 500 with a generic body
// gives a reader nothing true to reason from. See
// apperr.ErrFeatureNotConfigured for the rest of that story.
//
// The message names the setting rather than the Go symbol: whoever reads this
// response is an operator who needs to know which environment variable turns
// the feature on, and the old text told them a function had not been called.
var errGitHubNotConfigured = fmt.Errorf(
	"routes: github.ConfigureGitHub was never called: %w",
	apperr.WithMessage(
		apperr.ErrFeatureNotConfigured,
		"The GitHub App is not configured on this deployment, so there are no installations to list or sync. An operator enables it by setting GITHUB_APP_ENABLED, GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_BASE64.",
	),
)

func init() {
	Register(http.MethodGet, "/github/installations", func(w http.ResponseWriter, r *http.Request) { requireSession(handleListGitHubInstallations)(w, r) })
	Register(http.MethodPost, "/github/installations/{id}/sync", func(w http.ResponseWriter, r *http.Request) { requireSession(handleSyncGitHubInstallation)(w, r) })
}

func handleListGitHubInstallations(w http.ResponseWriter, r *http.Request) {
	if githubService == nil {
		WriteError(w, errGitHubNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}
	integrations, err := githubService.List(r.Context(), tenantID)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, integrations)
}

func handleSyncGitHubInstallation(w http.ResponseWriter, r *http.Request) {
	if githubService == nil {
		WriteError(w, errGitHubNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "sync a GitHub installation") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}
	integration, err := githubService.Sync(r.Context(), tenantID, r.PathValue("id"))
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, integration)
}
