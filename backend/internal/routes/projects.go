package routes

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/projects"
)

// projectsService is the projects.Service every handler in this file calls
// into. ConfigureProjects sets it once at process startup — see
// cmd/api/main.go — mirroring auth.go's authService and runs.go's
// runsService.
var projectsService *projects.Service

// ConfigureProjects wires this file's handlers to a concrete projects.Service.
func ConfigureProjects(svc *projects.Service) {
	projectsService = svc
}

var errProjectsNotConfigured = errors.New("routes: projects.ConfigureProjects was never called")

func init() {
	Register(http.MethodPost, "/projects", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleCreateProject)(w, r)
	})
	Register(http.MethodGet, "/projects", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleListProjects)(w, r)
	})
	Register(http.MethodGet, "/projects/{id}", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleGetProject)(w, r)
	})
	Register(http.MethodPatch, "/projects/{id}", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleUpdateProject)(w, r)
	})
}

// repoSourceRequest is the wire shape of a project's repo source. Exactly one
// source form is expected; projects.Service validates the selected form.
type repoSourceRequest struct {
	URL       string `json:"url,omitempty"`
	LocalPath string `json:"local_path,omitempty"`
	GitHubApp *struct {
		InstallationID string `json:"installation_id"`
		RepositoryID   int64  `json:"repository_id"`
		FullName       string `json:"full_name"`
		Ref            string `json:"ref,omitempty"`
	} `json:"github_app,omitempty"`
	GitHubPAT *struct {
		FullName string  `json:"full_name"`
		Ref      string  `json:"ref"`
		Token    *string `json:"token"`
		// ClearToken drops the project's own token so its runs fall back to
		// the tenant's. An absent token already means "leave the stored one
		// alone", so giving this up requires saying so — see
		// projects.RepoSource.ClearGitHubPATToken.
		ClearToken bool `json:"clear_token,omitempty"`
	} `json:"github_pat,omitempty"`
}

// toRepoSource converts the wire shape to projects.RepoSource. A request
// with neither (or both) set is left for projects.Service to reject with a
// client-safe message, rather than guessing here.
func (r repoSourceRequest) toRepoSource() projects.RepoSource {
	choices := 0
	if r.URL != "" {
		choices++
	}
	if r.LocalPath != "" {
		choices++
	}
	if r.GitHubApp != nil {
		choices++
	}
	if r.GitHubPAT != nil {
		choices++
	}
	if choices != 1 {
		return projects.RepoSource{}
	}
	if r.URL != "" {
		return projects.RepoSource{Kind: projects.RepoKindURL, Value: r.URL}
	}
	if r.LocalPath != "" {
		return projects.RepoSource{Kind: projects.RepoKindLocalPath, Value: r.LocalPath}
	}
	if r.GitHubApp != nil {
		return projects.RepoSource{Kind: projects.RepoKindGitHubApp, Value: r.GitHubApp.FullName, GitHubInstallationID: r.GitHubApp.InstallationID, GitHubRepositoryID: r.GitHubApp.RepositoryID, GitHubRef: r.GitHubApp.Ref}
	}
	if r.GitHubPAT != nil {
		return projects.RepoSource{Kind: projects.RepoKindGitHubPAT, Value: r.GitHubPAT.FullName, GitHubRef: r.GitHubPAT.Ref, GitHubPATToken: r.GitHubPAT.Token, ClearGitHubPATToken: r.GitHubPAT.ClearToken}
	}
	return projects.RepoSource{}
}

// createProjectRequest is the wire shape of POST /projects.
type createProjectRequest struct {
	Name             string            `json:"name"`
	Repo             repoSourceRequest `json:"repo"`
	WeightingProfile string            `json:"weighting_profile,omitempty"`
	BaseURL          string            `json:"base_url"`
	APIBaseURL       string            `json:"api_base_url,omitempty"`
	// AllowedOrigins is every other origin this project's capabilities may be
	// probed at (ADR 0051). Optional and empty for a single-origin product;
	// every entry clears the same target gate base_url clears.
	AllowedOrigins           []string          `json:"allowed_origins,omitempty"`
	Credentials              map[string]string `json:"credentials,omitempty"`
	NonProductionAttestation bool              `json:"non_production_attestation"`
	TargetEnvironment        string            `json:"target_environment,omitempty"`
	ProductionAuthorization  bool              `json:"production_authorization,omitempty"`
	ScopePreset              string            `json:"scope_preset,omitempty"`
}

// updateProjectRequest is the wire shape of PATCH /projects/{id}. Every
// field is a pointer (or, for repo/credentials, effectively optional) so
// "omitted" and "set to the zero value" are distinguishable —
// projects.UpdateInput needs exactly that distinction to know which fields
// to touch.
type updateProjectRequest struct {
	Name                     *string            `json:"name,omitempty"`
	Repo                     *repoSourceRequest `json:"repo,omitempty"`
	WeightingProfile         *string            `json:"weighting_profile,omitempty"`
	BaseURL                  *string            `json:"base_url,omitempty"`
	APIBaseURL               *string            `json:"api_base_url,omitempty"`
	AllowedOrigins           *[]string          `json:"allowed_origins,omitempty"`
	Credentials              *map[string]string `json:"credentials,omitempty"`
	NonProductionAttestation *bool              `json:"non_production_attestation,omitempty"`
	TargetEnvironment        *string            `json:"target_environment,omitempty"`
	ProductionAuthorization  *bool              `json:"production_authorization,omitempty"`
	ScopePreset              *string            `json:"scope_preset,omitempty"`
}

// projectResponse is the wire shape of every project API response — never
// db.Project directly. In particular it carries has_credentials (AC4)
// instead of db.Project.Credentials, which never leaves this package.
type projectResponse struct {
	ProjectID string `json:"project_id"`
	Name      string `json:"name"`
	Repo      struct {
		Kind                 string `json:"kind"`
		Value                string `json:"value"`
		GitHubInstallationID string `json:"github_installation_id,omitempty"`
		GitHubRepositoryID   int64  `json:"github_repository_id,omitempty"`
		GitHubRef            string `json:"github_ref,omitempty"`
		// HasGitHubPAT distinguishes a project that carries its own GitHub
		// token from one that inherits the tenant's account-wide one. Both
		// are github_pat projects and neither exposes a token, so without
		// this the edit form cannot tell "a token is stored, leave blank to
		// keep it" from "this project is using your account token" — and it
		// used to state the first for both.
		//
		// Like has_credentials, it is derived from the sealed value's
		// length and never from its bytes.
		HasGitHubPAT bool `json:"has_github_pat"`
	} `json:"repo"`
	WeightingProfile string   `json:"weighting_profile,omitempty"`
	BaseURL          string   `json:"base_url"`
	APIBaseURL       string   `json:"api_base_url,omitempty"`
	AllowedOrigins   []string `json:"allowed_origins,omitempty"`
	HasCredentials   bool     `json:"has_credentials"`
	// CredentialsSummary is the non-secret half of the credential bundle,
	// returned only by GET /projects/{id} for the edit form to prefill
	// (docs/prd/project-edit-prefill.md). It is absent when the project has
	// no credentials or its bundle cannot be opened; the password and every
	// name outside projects.CredentialSummary never appear.
	CredentialsSummary       *projects.CredentialSummary `json:"credentials_summary,omitempty"`
	NonProductionAttestation bool                        `json:"non_production_attestation"`
	TargetEnvironment        string                      `json:"target_environment"`
	ProductionAuthorization  bool                        `json:"production_authorization"`
	AttestedAt               string                      `json:"attested_at,omitempty"`
	ScopePreset              string                      `json:"scope_preset"`
	MaxBudgetUsd             float64                     `json:"max_budget_usd"`
	MaxTurns                 int                         `json:"max_turns"`
	TimeboxMinutes           int                         `json:"timebox_minutes"`
	CreatedAt                string                      `json:"created_at"`
	UpdatedAt                string                      `json:"updated_at,omitempty"`
}

// toProjectResponse builds the API response for p. This is the only place
// in this file allowed to read db.Project.Credentials, and it reads only
// its length (via projects.HasCredentials), never its bytes (AC4).
func toProjectResponse(p db.Project) projectResponse {
	resp := projectResponse{
		ProjectID:                p.ProjectID,
		Name:                     p.Name,
		WeightingProfile:         p.WeightingProfile,
		BaseURL:                  p.BaseURL,
		APIBaseURL:               p.APIBaseURL,
		AllowedOrigins:           p.AllowedOrigins,
		HasCredentials:           projects.HasCredentials(p),
		NonProductionAttestation: p.NonProductionAttestation,
		TargetEnvironment:        p.TargetEnvironment,
		ProductionAuthorization:  p.ProductionAuthorization,
		AttestedAt:               p.AttestedAt,
		ScopePreset:              p.ScopePreset,
		MaxBudgetUsd:             p.MaxBudgetUsd,
		MaxTurns:                 p.MaxTurns,
		TimeboxMinutes:           p.TimeboxMinutes,
		CreatedAt:                p.CreatedAt,
		UpdatedAt:                p.UpdatedAt,
	}
	resp.Repo.Kind = p.RepoKind
	resp.Repo.Value = p.Repo
	resp.Repo.HasGitHubPAT = projects.HasGitHubPAT(p)
	resp.Repo.GitHubInstallationID = p.GitHubInstallationID
	resp.Repo.GitHubRepositoryID = p.GitHubRepositoryID
	resp.Repo.GitHubRef = p.GitHubRef
	return resp
}

// handleCreateProject implements POST /projects (AC1, AC2, AC3, AC4, AC5).
func handleCreateProject(w http.ResponseWriter, r *http.Request) {
	if projectsService == nil {
		WriteError(w, errProjectsNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "create projects") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	var body createProjectRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		WriteError(w, invalidInput("decoding request body"))
		return
	}

	p, err := projectsService.CreateProject(r.Context(), tenantID, projects.CreateInput{
		Name:                     body.Name,
		Repo:                     body.Repo.toRepoSource(),
		WeightingProfile:         body.WeightingProfile,
		BaseURL:                  body.BaseURL,
		APIBaseURL:               body.APIBaseURL,
		AllowedOrigins:           body.AllowedOrigins,
		Credentials:              body.Credentials,
		NonProductionAttestation: body.NonProductionAttestation,
		TargetEnvironment:        body.TargetEnvironment,
		ProductionAuthorization:  body.ProductionAuthorization,
		ScopePreset:              body.ScopePreset,
	})
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, toProjectResponse(p))
}

// handleListProjects implements GET /projects (AC5): every project
// belonging to the caller's tenant.
func handleListProjects(w http.ResponseWriter, r *http.Request) {
	if projectsService == nil {
		WriteError(w, errProjectsNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	list, err := projectsService.ListProjects(r.Context(), tenantID)
	if err != nil {
		WriteError(w, err)
		return
	}
	resp := make([]projectResponse, 0, len(list))
	for _, p := range list {
		resp = append(resp, toProjectResponse(p))
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleGetProject implements GET /projects/{id} (AC5).
func handleGetProject(w http.ResponseWriter, r *http.Request) {
	if projectsService == nil {
		WriteError(w, errProjectsNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	p, err := projectsService.GetProject(r.Context(), tenantID, r.PathValue("id"))
	if err != nil {
		WriteError(w, err)
		return
	}
	resp := toProjectResponse(p)
	resp.CredentialsSummary = projectsService.CredentialsSummary(r.Context(), p)
	writeJSON(w, http.StatusOK, resp)
}

// handleUpdateProject implements PATCH /projects/{id} (AC1, AC2, AC3, AC4, AC5).
func handleUpdateProject(w http.ResponseWriter, r *http.Request) {
	if projectsService == nil {
		WriteError(w, errProjectsNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "change a project's configuration") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	var body updateProjectRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		WriteError(w, invalidInput("decoding request body"))
		return
	}

	in := projects.UpdateInput{
		Name:                     body.Name,
		WeightingProfile:         body.WeightingProfile,
		BaseURL:                  body.BaseURL,
		APIBaseURL:               body.APIBaseURL,
		AllowedOrigins:           body.AllowedOrigins,
		Credentials:              body.Credentials,
		NonProductionAttestation: body.NonProductionAttestation,
		TargetEnvironment:        body.TargetEnvironment,
		ProductionAuthorization:  body.ProductionAuthorization,
		ScopePreset:              body.ScopePreset,
	}
	if body.Repo != nil {
		rs := body.Repo.toRepoSource()
		in.Repo = &rs
	}

	p, err := projectsService.UpdateProject(r.Context(), tenantID, r.PathValue("id"), in)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toProjectResponse(p))
}
