package routes

import (
	"net/http"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/reports"
)

func init() {
	Register(http.MethodGet, "/runs/{id}/findings", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleListRunFindings)(w, r)
	})
	Register(http.MethodGet, "/findings/{id}", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleGetFinding)(w, r)
	})
}

// findingResponse adds the opaque id GET /findings/{id} accepts onto a
// models.Finding — id is embedded as an extra top-level field
// (models.Finding's own fields flatten in via anonymous-field JSON
// marshaling), never onto models.Finding itself, which stays an exact
// mirror of the runner's wire schema.
type findingResponse struct {
	ID string `json:"id"`
	models.Finding

	// Evidence deliberately shadows models.Finding's own evidence list.
	// encoding/json resolves a name collision between an embedded field and
	// an outer one in favour of the shallower, so this list — the same items
	// plus `retrievable` — is what serialises, and models.Finding stays an
	// exact mirror of the runner's wire schema with no read-path field bolted
	// onto it. Retrievability is not something a runner can report: it is
	// decided by the control plane after the hand-off, when it stores the
	// bytes or fails to (internal/reports.EvidenceView).
	Evidence []reports.EvidenceView `json:"evidence"`
}

// unconfirmedFindingsResponse is GET /runs/{id}/findings' dedicated
// section for FR-3.3 unconfirmed findings (AC4): a separate top-level key,
// never merged into "findings" or counted in any dimension total.
type unconfirmedFindingsResponse struct {
	Count    int               `json:"count"`
	Findings []findingResponse `json:"findings"`
}

// findingsListResponse is GET /runs/{id}/findings' body.
type findingsListResponse struct {
	// Findings is every scored finding matching the request's filters —
	// FR-3.3 guarantees every entry has >=1 evidence item (enforced at
	// write time by internal/db.PutFinding) and a non-empty
	// recommendation.location (same enforcement, added alongside it).
	Findings            []findingResponse           `json:"findings"`
	UnconfirmedFindings unconfirmedFindingsResponse `json:"unconfirmed_findings"`
}

// handleListRunFindings implements GET /runs/{id}/findings: findings
// referenced by runID's dimension results, filtered by the dimension,
// severity and capability_id query parameters (AC3), with unconfirmed
// findings (FR-3.3) partitioned into their own section rather than mixed
// into "findings" or any dimension count (AC4). A run belonging to another
// tenant, or no run at all, maps to 404 (AC5).
func handleListRunFindings(w http.ResponseWriter, r *http.Request) {
	if reportsService == nil {
		WriteError(w, errReportsNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	filter := reports.FindingsFilter{
		Dimension:     models.Dimension(r.URL.Query().Get("dimension")),
		Severity:      models.Severity(r.URL.Query().Get("severity")),
		CapabilityKey: r.URL.Query().Get("capability_id"),
	}

	result, err := reportsService.ListFindings(r.Context(), tenantID, r.PathValue("id"), filter)
	if err != nil {
		WriteError(w, err)
		return
	}

	writeJSON(w, http.StatusOK, findingsListResponse{
		Findings: toFindingResponses(result.Scored),
		UnconfirmedFindings: unconfirmedFindingsResponse{
			Count:    len(result.Unconfirmed),
			Findings: toFindingResponses(result.Unconfirmed),
		},
	})
}

// handleGetFinding implements GET /findings/{id}: one finding, with its
// evidence (models.Finding.Evidence — no separate lookup, it travels on
// the finding itself). A finding whose owning project belongs to a
// different tenant, or that does not exist, maps to 404.
func handleGetFinding(w http.ResponseWriter, r *http.Request) {
	if reportsService == nil {
		WriteError(w, errReportsNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	// run_id names the run the reader arrived from. It is what makes
	// `retrievable` answerable — a finding is project-scoped, so there is no
	// run on it to read (see reports.Service.GetFinding). Optional: a finding
	// opened from a bookmark still returns, just without that field.
	f, err := reportsService.GetFinding(r.Context(), tenantID, r.PathValue("id"), r.URL.Query().Get("run_id"))
	if err != nil {
		WriteError(w, err)
		return
	}

	writeJSON(w, http.StatusOK, findingResponse{ID: f.ID, Finding: f.Finding, Evidence: f.Evidence})
}

func toFindingResponses(in []reports.IdentifiedFinding) []findingResponse {
	out := make([]findingResponse, 0, len(in))
	for _, f := range in {
		out = append(out, findingResponse{ID: f.ID, Finding: f.Finding, Evidence: f.Evidence})
	}
	return out
}
