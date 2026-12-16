package routes

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/ryabinski-labs/discernive/backend/internal/auth"
	"github.com/ryabinski-labs/discernive/backend/internal/capabilities"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

// capabilitiesService is the capabilities.Service every handler in this
// file calls into. ConfigureCapabilities sets it once at process startup —
// see cmd/api/main.go — mirroring auth.go's authService and projects.go's
// projectsService.
var capabilitiesService *capabilities.Service

// ConfigureCapabilities wires this file's handlers to a concrete
// capabilities.Service.
func ConfigureCapabilities(svc *capabilities.Service) {
	capabilitiesService = svc
}

var errCapabilitiesNotConfigured = errors.New("routes: capabilities.ConfigureCapabilities was never called")

func init() {
	Register(http.MethodGet, "/projects/{id}/capabilities", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleGetCapabilityMap)(w, r)
	})
	Register(http.MethodPost, "/projects/{id}/capabilities", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleAcceptCapabilityMap)(w, r)
	})
	Register(http.MethodPatch, "/capabilities/{capId}", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleUpdateCapability)(w, r)
	})
	Register(http.MethodDelete, "/capabilities/{capId}", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleRemoveCapability)(w, r)
	})
	Register(http.MethodPost, "/capabilities/{capId}/restore", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleRestoreCapability)(w, r)
	})
	Register(http.MethodGet, "/capabilities/{capId}/history", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleCapabilityHistory)(w, r)
	})
}

// capabilityResponse adds the opaque id {capId}-addressed routes accept,
// plus removed/excluded_from_scoring (AC1, AC4), onto a models.Capability —
// all three as extra top-level fields (models.Capability's own fields
// flatten in via anonymous-field JSON marshaling), never onto
// models.Capability itself, which stays an exact mirror of the runner's
// wire schema (capability_map.schema.json has no removed/
// excluded_from_scoring properties — a soft removal is expressed there via
// provenance="user_removed" plus exclusion_reason alone). Mirrors
// routes/findings.go's findingResponse.
type capabilityResponse struct {
	ID string `json:"id"`
	models.Capability
	Removed             bool `json:"removed"`
	ExcludedFromScoring bool `json:"excluded_from_scoring"`
}

// capabilityMapResponse is GET and POST /projects/{id}/capabilities'
// shared body: the project's current capability map, soft-removed entries
// included (AC2, AC4), plus edit_counts (AC2).
type capabilityMapResponse struct {
	Capabilities []capabilityResponse    `json:"capabilities"`
	EditCounts   capabilities.EditCounts `json:"edit_counts"`
}

func toCapabilityResponse(c capabilities.IdentifiedCapability) capabilityResponse {
	removed := c.Provenance == models.ProvenanceUserRemoved
	return capabilityResponse{
		ID:         c.ID,
		Capability: c.Capability,
		Removed:    removed,
		// excluded_from_scoring always tracks removed — a soft removal is
		// the only path that sets either (internal/db.RemoveCapability),
		// and internal/db.RestoreCapability clears both together — so this
		// response can derive it the same way rather than needing a
		// separate flag threaded up from storage (AC4: a removed
		// capability is never reported any other way by any endpoint).
		ExcludedFromScoring: removed,
	}
}

func toCapabilityMapResponse(m capabilities.Map) capabilityMapResponse {
	resp := capabilityMapResponse{
		Capabilities: make([]capabilityResponse, 0, len(m.Capabilities)),
		EditCounts:   m.EditCounts,
	}
	for _, c := range m.Capabilities {
		resp.Capabilities = append(resp.Capabilities, toCapabilityResponse(c))
	}
	return resp
}

// capabilityHistoryEntryResponse is one entry of GET /capabilities/{capId}/
// history's body (AC3): provenance, actor, timestamp and the changed
// fields (removed/excluded_from_scoring/reason) that resulted from this
// mutation.
type capabilityHistoryEntryResponse struct {
	Provenance          models.Provenance `json:"provenance"`
	Actor               string            `json:"actor"`
	Timestamp           string            `json:"timestamp"`
	Removed             bool              `json:"removed"`
	ExcludedFromScoring bool              `json:"excluded_from_scoring"`
	Reason              string            `json:"reason,omitempty"`
}

func toCapabilityHistoryResponse(versions []repository.CapabilityVersion) []capabilityHistoryEntryResponse {
	resp := make([]capabilityHistoryEntryResponse, 0, len(versions))
	for _, v := range versions {
		resp = append(resp, capabilityHistoryEntryResponse{
			Provenance:          v.Provenance,
			Actor:               v.Actor,
			Timestamp:           v.Timestamp.UTC().Format("2006-01-02T15:04:05.000000000Z07:00"),
			Removed:             v.Removed,
			ExcludedFromScoring: v.ExcludedFromScoring,
			Reason:              v.Reason,
		})
	}
	return resp
}

// handleGetCapabilityMap implements GET /projects/{id}/capabilities (AC2,
// AC4, AC6).
func handleGetCapabilityMap(w http.ResponseWriter, r *http.Request) {
	if capabilitiesService == nil {
		WriteError(w, errCapabilitiesNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	m, err := capabilitiesService.GetMap(r.Context(), tenantID, r.PathValue("id"))
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toCapabilityMapResponse(m))
}

// handleAcceptCapabilityMap implements POST /projects/{id}/capabilities
// (AC5, AC6): accepts a capability map produced by a run, validating it
// against capability_map.schema.json before persisting anything.
func handleAcceptCapabilityMap(w http.ResponseWriter, r *http.Request) {
	if capabilitiesService == nil {
		WriteError(w, errCapabilitiesNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "accept a capability map") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	body, err := io.ReadAll(r.Body)
	if err != nil {
		WriteError(w, invalidInput("reading request body"))
		return
	}

	m, err := capabilitiesService.AcceptMap(r.Context(), tenantID, r.PathValue("id"), body)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, toCapabilityMapResponse(m))
}

// updateCapabilityRequest is PATCH /capabilities/{capId}'s request body.
// Both fields are optional pointers so "omitted" and "explicitly cleared"
// are distinguishable; criticality decodes through models.Criticality's own
// UnmarshalJSON, so an out-of-vocabulary value is rejected here as invalid
// input rather than silently stored.
type updateCapabilityRequest struct {
	Criticality *models.Criticality `json:"criticality,omitempty"`
	Description *string             `json:"description,omitempty"`
}

// handleUpdateCapability implements PATCH /capabilities/{capId} (AC3, AC6):
// criticality and/or description.
func handleUpdateCapability(w http.ResponseWriter, r *http.Request) {
	if capabilitiesService == nil {
		WriteError(w, errCapabilitiesNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "change a capability") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}
	actor, ok := currentActor(w, r)
	if !ok {
		return
	}

	var body updateCapabilityRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		WriteError(w, invalidInput("decoding request body"))
		return
	}

	updated, err := capabilitiesService.UpdateCapability(r.Context(), tenantID, r.PathValue("capId"), actor, capabilities.UpdateInput{
		Criticality: body.Criticality,
		Description: body.Description,
	})
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toCapabilityResponse(updated))
}

// removeCapabilityRequest is DELETE /capabilities/{capId}'s request body:
// reason is required and non-empty (AC1).
type removeCapabilityRequest struct {
	Reason string `json:"reason"`
}

// handleRemoveCapability implements DELETE /capabilities/{capId} (AC1,
// AC6): a soft removal. A missing or empty reason returns 400 (AC1)
// without touching storage.
func handleRemoveCapability(w http.ResponseWriter, r *http.Request) {
	if capabilitiesService == nil {
		WriteError(w, errCapabilitiesNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "remove a capability") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}
	actor, ok := currentActor(w, r)
	if !ok {
		return
	}

	var body removeCapabilityRequest
	// A body-less DELETE (no Content-Type/empty body) is not itself a
	// decode error — io.EOF just means "no reason was sent," which
	// RemoveCapability below rejects as empty exactly like an explicit
	// `{"reason":""}` would (AC1) — so it's deliberately not surfaced as a
	// generic "decoding request body" 400 here.
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		WriteError(w, invalidInput("decoding request body"))
		return
	}

	removed, err := capabilitiesService.RemoveCapability(r.Context(), tenantID, r.PathValue("capId"), actor, body.Reason)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toCapabilityResponse(removed))
}

// handleRestoreCapability implements POST /capabilities/{capId}/restore
// (AC6). A capability that is not currently removed reports
// apperr.ErrConflict, mapped to HTTP 409 by WriteError.
func handleRestoreCapability(w http.ResponseWriter, r *http.Request) {
	if capabilitiesService == nil {
		WriteError(w, errCapabilitiesNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "restore a capability") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}
	actor, ok := currentActor(w, r)
	if !ok {
		return
	}

	restored, err := capabilitiesService.RestoreCapability(r.Context(), tenantID, r.PathValue("capId"), actor)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toCapabilityResponse(restored))
}

// handleCapabilityHistory implements GET /capabilities/{capId}/history
// (AC3, AC6): every mutation recorded against this capability, newest
// first.
func handleCapabilityHistory(w http.ResponseWriter, r *http.Request) {
	if capabilitiesService == nil {
		WriteError(w, errCapabilitiesNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	history, err := capabilitiesService.History(r.Context(), tenantID, r.PathValue("capId"))
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, toCapabilityHistoryResponse(history))
}

// currentActor returns the session-authenticated caller's user id, used as
// provenance_actor on every capability mutation this file makes. Same
// missing-user wiring-bug handling as currentTenant.
func currentActor(w http.ResponseWriter, r *http.Request) (string, bool) {
	user, ok := auth.UserFromContext(r.Context())
	if !ok {
		WriteError(w, fmt.Errorf("routes: %w", errAuthNotConfigured))
		return "", false
	}
	return user.UserID, true
}
