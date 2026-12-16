package routes

import (
	"errors"
	"net/http"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/reports"
)

// reportsService is the reports.Service every handler in this file and in
// findings.go calls into — mirrors runsService's package-var wiring
// pattern (see runs.go's doc comment on ConfigureRuns): a route's handler
// is a plain http.HandlerFunc, so a feature file's dependencies are wired
// through a package-level var set once at startup rather than threaded
// through Register's fixed signature.
var reportsService *reports.Service

// ConfigureReports wires this file's and findings.go's handlers to a
// concrete reports.Service. Call it once, after building the service,
// before the process starts serving requests — see cmd/api/main.go.
func ConfigureReports(svc *reports.Service) {
	reportsService = svc
}

var errReportsNotConfigured = errors.New("routes: ConfigureReports was never called")

func init() {
	Register(http.MethodGet, "/runs/{id}/report", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleGetRunReport)(w, r)
	})
	Register(http.MethodGet, "/runs/{id}/report.json", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleGetRunReportJSON)(w, r)
	})
}

// handleGetRunReport implements GET /runs/{id}/report: the
// internal/scoring.Report for runID, built from its stored capabilities,
// dimension results and findings. Every response carries
// coverage_percent, recall_estimate_percent and score_integrity alongside
// product_score, because they are non-pointer, required fields on
// scoring.Report/scoring.ScoreIntegrity — there is no code path that
// serializes one without the other (docs/CONVENTIONS.md hard invariant 7,
// AC1). A run belonging to another tenant, or no run at all, maps to 404
// via WriteError (AC5) — reportsService.BuildReport never returns
// apperr.ErrForbidden.
func handleGetRunReport(w http.ResponseWriter, r *http.Request) {
	if reportsService == nil {
		WriteError(w, errReportsNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	report, err := reportsService.BuildReport(r.Context(), tenantID, r.PathValue("id"))
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, report)
}

// handleGetRunReportJSON implements GET /runs/{id}/report.json (AC2): the
// export endpoint. Its body is byte-identical to GET /runs/{id}/report's
// body apart from one added top-level field, exported_at — guaranteed by
// construction (splicing exported_at into the exact bytes
// json.Marshal(report) produced) rather than by two independent encode
// paths that could drift apart. The scoring strategy id
// (report.scoring_strategy / report.score_integrity.scoring_strategy_id)
// and skills bundle version (report.score_integrity.skills_bundle_version)
// already travel on every Report — see internal/scoring.ScoreIntegrity —
// so no separate step is needed to include them here.
func handleGetRunReportJSON(w http.ResponseWriter, r *http.Request) {
	if reportsService == nil {
		WriteError(w, errReportsNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	report, err := reportsService.BuildReport(r.Context(), tenantID, r.PathValue("id"))
	if err != nil {
		WriteError(w, err)
		return
	}

	exportedAt := time.Now().UTC().Format(time.RFC3339)
	writeJSONWithExportedAt(w, report, exportedAt)
}
