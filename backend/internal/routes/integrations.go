package routes

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/integrations"
)

// agentDraftService is the integrations.AgentDraftService every handler in
// this file calls into. ConfigureAgentDraft sets it once at process startup
// — see cmd/api/main.go — mirroring projects.go's projectsService.
var agentDraftService *integrations.AgentDraftService

// ConfigureAgentDraft wires this file's handlers to a concrete service.
func ConfigureAgentDraft(svc *integrations.AgentDraftService) {
	agentDraftService = svc
}

var errAgentDraftNotConfigured = errors.New("routes: integrations.ConfigureAgentDraft was never called")

func init() {
	Register(http.MethodGet, "/integrations/agentdraft", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleGetAgentDraftIntegration)(w, r)
	})
	Register(http.MethodPut, "/integrations/agentdraft", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handlePutAgentDraftIntegration)(w, r)
	})
	Register(http.MethodDelete, "/integrations/agentdraft", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleDeleteAgentDraftIntegration)(w, r)
	})
}

// agentDraftRequest is the wire shape of PUT /integrations/agentdraft.
//
// api_key is omitted on a re-save that only changes the address or base URL:
// the response never returns the key, so requiring it back would force the
// operator to paste a secret to edit a neighbouring field.
type agentDraftRequest struct {
	InboxAddress string `json:"inbox_address"`
	BaseURL      string `json:"base_url,omitempty"`
	APIKey       string `json:"api_key,omitempty"`
}

// agentDraftResponse is the wire shape of every AgentDraft integration
// response — never db.AgentDraftIntegration directly. It carries
// has_api_key instead of the sealed bytes, exactly as projectResponse
// carries has_credentials.
type agentDraftResponse struct {
	Configured       bool   `json:"configured"`
	InboxAddress     string `json:"inbox_address,omitempty"`
	BaseURL          string `json:"base_url,omitempty"`
	HasAPIKey        bool   `json:"has_api_key"`
	VerifiedIdentity string `json:"verified_identity,omitempty"`
	VerifiedAt       string `json:"verified_at,omitempty"`
	// InboundEnabled is what the last verification reported. A run follows a
	// magic link by reading inbound mail, so false here means the integration
	// is stored but cannot do its job — the settings screen says so rather
	// than letting a run discover it as a blocked capability.
	InboundEnabled bool   `json:"inbound_enabled"`
	CreatedAt      string `json:"created_at,omitempty"`
	UpdatedAt      string `json:"updated_at,omitempty"`
}

// toAgentDraftResponse builds the API response. This is the only place in
// this file allowed to read db.AgentDraftIntegration.APIKey, and it reads
// only its length (via integrations.HasAPIKey), never its bytes.
func toAgentDraftResponse(integration db.AgentDraftIntegration) agentDraftResponse {
	return agentDraftResponse{
		Configured:       true,
		InboxAddress:     integration.InboxAddress,
		BaseURL:          integrations.ResolveBaseURL(integration),
		HasAPIKey:        integrations.HasAPIKey(integration),
		VerifiedIdentity: integration.VerifiedIdentity,
		VerifiedAt:       integration.VerifiedAt,
		InboundEnabled:   integration.InboundEnabled,
		CreatedAt:        integration.CreatedAt,
		UpdatedAt:        integration.UpdatedAt,
	}
}

// handleGetAgentDraftIntegration implements GET /integrations/agentdraft.
//
// A tenant with no integration gets 200 and {"configured": false}, not 404.
// The settings screen always has something to render, and "you have not set
// this up yet" is a state of the tenant rather than a missing resource.
func handleGetAgentDraftIntegration(w http.ResponseWriter, r *http.Request) {
	if agentDraftService == nil {
		WriteError(w, errAgentDraftNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}
	integration, err := agentDraftService.Get(r.Context(), tenantID)
	if err != nil {
		if errors.Is(err, apperr.ErrNotFound) {
			writeJSON(w, http.StatusOK, agentDraftResponse{Configured: false})
			return
		}
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toAgentDraftResponse(integration))
}

// handlePutAgentDraftIntegration implements PUT /integrations/agentdraft.
func handlePutAgentDraftIntegration(w http.ResponseWriter, r *http.Request) {
	if agentDraftService == nil {
		WriteError(w, errAgentDraftNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "change the tenant's AgentDraft integration") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	var body agentDraftRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		WriteError(w, invalidInput("decoding request body"))
		return
	}

	integration, err := agentDraftService.Put(r.Context(), tenantID, integrations.PutInput{
		InboxAddress: body.InboxAddress,
		BaseURL:      body.BaseURL,
		APIKey:       body.APIKey,
	})
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toAgentDraftResponse(integration))
}

// handleDeleteAgentDraftIntegration implements DELETE
// /integrations/agentdraft.
func handleDeleteAgentDraftIntegration(w http.ResponseWriter, r *http.Request) {
	if agentDraftService == nil {
		WriteError(w, errAgentDraftNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "remove the tenant's AgentDraft integration") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}
	if err := agentDraftService.Delete(r.Context(), tenantID); err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, agentDraftResponse{Configured: false})
}
