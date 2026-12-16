// Package reports assembles internal/scoring.Input from a run's stored
// capabilities, dimension results and findings, and calls
// internal/scoring.Score — the read path backing
// internal/routes/report.go and internal/routes/findings.go
// (api-report-findings). It performs I/O (this package is exactly the seam
// between storage and the pure internal/scoring package); the arithmetic
// itself still happens only inside Score.
package reports

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/runs"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// Service is the report/findings read service.
type Service struct {
	runs          *runs.Service
	runRepo       *repository.RunRepository
	capabilities  *repository.CapabilityRepository
	dimensions    *repository.RunCapabilityResultRepository
	findings      *repository.FindingRepository
	projects      *repository.ProjectRepository
	skillsVersion string
}

// NewService builds a Service. runsSvc supplies the tenant-scoped run
// lookup every handler in this package reuses (GetRun already maps a
// different tenant's run to apperr.ErrNotFound, never ErrForbidden — see
// its doc comment in internal/runs/service.go); skillsVersion is the
// currently-loaded skills/bundle.json bundle_version (internal/skills.
// Bundle.Version()), used whenever a run did not itself record which bundle
// version it ran under.
func NewService(
	runsSvc *runs.Service,
	runRepo *repository.RunRepository,
	capabilities *repository.CapabilityRepository,
	dimensions *repository.RunCapabilityResultRepository,
	findings *repository.FindingRepository,
	projects *repository.ProjectRepository,
	skillsVersion string,
) *Service {
	return &Service{
		runs:          runsSvc,
		runRepo:       runRepo,
		capabilities:  capabilities,
		dimensions:    dimensions,
		findings:      findings,
		projects:      projects,
		skillsVersion: skillsVersion,
	}
}

// BuildReport assembles scoring.Input for runID from stored capabilities,
// dimension results and findings, and returns the internal/scoring.Score
// output — GET /runs/{id}/report and GET /runs/{id}/report.json's shared
// implementation. A run belonging to a different tenant, or no run at all,
// returns apperr.ErrNotFound (never ErrForbidden — AC5).
func (s *Service) BuildReport(ctx context.Context, tenantID, runID string) (scoring.Report, error) {
	run, err := s.runs.GetRun(ctx, tenantID, runID)
	if err != nil {
		return scoring.Report{}, fmt.Errorf("reports: BuildReport: %w", err)
	}
	if run.Status != db.RunStatusCompleted {
		return scoring.Report{}, fmt.Errorf("reports: BuildReport: assessment is not completed: %w",
			apperr.WithMessage(apperr.ErrConflict, "This run has not finished, so there is no report for it yet."))
	}

	caps, err := s.dimensions.ListCapabilitySnapshots(ctx, runID)
	if err != nil {
		return scoring.Report{}, fmt.Errorf("reports: BuildReport: listing capability snapshots: %w", err)
	}
	if len(caps) == 0 {
		caps, err = s.capabilities.List(ctx, run.ProjectID)
		if err != nil {
			return scoring.Report{}, fmt.Errorf("reports: BuildReport: listing legacy capabilities: %w", err)
		}
	}

	dimResults, err := s.dimensions.ListDimensionResults(ctx, runID)
	if err != nil {
		return scoring.Report{}, fmt.Errorf("reports: BuildReport: listing dimension results: %w", err)
	}
	// Withholding the assessment here is the correct outcome, not a failure:
	// a run that mapped capabilities but exercised none of them has nothing
	// to score, and scoring it anyway would report our inability to test as
	// the customer's product quality. The counts travel as structured details
	// so the client can say which of the three cases happened — nothing
	// mapped, nothing recorded, or everything blocked — because a caller that
	// can only read the sentence renders a deliberate decision as a crash,
	// which is what the Report screen did: a red "failed to load" over a
	// Retry button that could never succeed.
	if len(caps) == 0 || len(dimResults) == 0 || !hasScoredDimension(dimResults) {
		details := map[string]any{
			"reason":              "no_tested_capability",
			"capabilities_mapped": len(caps),
			"dimensions_recorded": len(dimResults),
		}
		// "Nothing was scored" and "nothing was scored because we refused to
		// touch a production target" are different statements, and only the
		// second one is actionable. Without this, a policy-blocked run and a
		// crashed run are indistinguishable on the Report screen.
		if code, detail := blockedReasonSummary(dimResults); code != "" {
			details["blocked_reason_code"] = code
			if detail != "" {
				details["blocked_reason_detail"] = detail
			}
		}
		return scoring.Report{}, fmt.Errorf("reports: BuildReport: assessment unavailable because this run produced no tested capability: %w",
			apperr.WithDetails(
				// The class default ("That conflicts with the current state of
				// the resource.") describes a race, which this is not — the run
				// finished, and finished having scored nothing. The details above
				// say which of the three cases it was; this is the sentence over
				// the top of them.
				apperr.WithMessage(apperr.ErrConflict, "This run finished without scoring any capability, so there is no assessment to show."),
				details))
	}

	findings, err := s.dimensions.ListFindingSnapshots(ctx, runID)
	if err != nil {
		return scoring.Report{}, fmt.Errorf("reports: BuildReport: listing finding snapshots: %w", err)
	}
	if len(findings) == 0 && len(uniqueFingerprints(dimResults)) > 0 {
		findings, err = s.findingsForDimensionResults(ctx, run.ProjectID, dimResults)
		if err != nil {
			return scoring.Report{}, fmt.Errorf("reports: BuildReport: resolving legacy findings: %w", err)
		}
	}

	previous, err := s.previousProductScore(ctx, run)
	if err != nil {
		return scoring.Report{}, fmt.Errorf("reports: BuildReport: resolving previous score: %w", err)
	}

	skillsVersion := run.SkillBundleVer
	if skillsVersion == "" {
		skillsVersion = s.skillsVersion
	}

	report, err := scoring.Score(scoring.Input{
		GeneratedAtUnix:      parseUnix(run.EnqueuedAt),
		Capabilities:         caps,
		DimensionResults:     dimResults,
		Findings:             findings,
		RecallFloorPercent:   run.RecallFloorPercent,
		ComprehensionMisses:  run.ComprehensionMisses,
		RecallMapped:         run.RecallMapped,
		PreviousProductScore: previous,
		Strategy:             scoring.StrategyID(run.ScoringStrategy),
		SkillsBundleVersion:  skillsVersion,
		RunnerVersion:        run.RunnerVersion,
		ModelVersion:         run.ModelVersion,
		RunMode:              models.RunMode(run.RunMode),
		BudgetMaxUsd:         run.BudgetMaxUsd,
		BudgetSpentUsd:       run.BudgetSpentUsd,
		// From the run, never from the project. A project's scope preset and
		// ceilings are editable at any time; re-reading them here would let an
		// edit rewrite what a finished run says it did.
		EffectiveConfig: effectiveConfig(run.EffectiveConfig),
		Voided:          voided(run),
	})
	if err != nil {
		return scoring.Report{}, fmt.Errorf("reports: BuildReport: %w", err)
	}
	return report, nil
}

// voided converts a run's void marking into the scoring package's shape. Nil
// when the run has not been voided, which is the overwhelming majority — a
// void is a deliberate act, and a report that treated a missing timestamp as
// one would silently withhold every score in the product.
func voided(run db.Run) *scoring.Voided {
	if run.VoidedAt == "" {
		return nil
	}
	return &scoring.Voided{At: run.VoidedAt, Reason: run.VoidedReason}
}

// effectiveConfig converts the run's stored configuration into the scoring
// package's shape. Nil stays nil: a run completed before the runner began
// stamping this has no record of what it enforced, and reporting that as a
// zero-valued config would put "0 capabilities selected" on a report about a
// run that assessed the whole product.
func effectiveConfig(stored *db.RunEffectiveConfig) *scoring.EffectiveConfig {
	if stored == nil {
		return nil
	}
	return &scoring.EffectiveConfig{
		ScopePreset:            stored.ScopePreset,
		MaxBudgetUsd:           stored.MaxBudgetUsd,
		MaxTurns:               stored.MaxTurns,
		TimeboxMinutes:         stored.TimeboxMinutes,
		CapabilitiesMapped:     stored.CapabilitiesMapped,
		CapabilitiesSelected:   stored.CapabilitiesSelected,
		CapabilitiesOutOfScope: stored.CapabilitiesOutOfScope,
		SelectedCriticality:    stored.SelectedCriticality,
	}
}

// disclosableBlockedReasons are the blocked-reason codes whose accompanying
// text is written by us and is safe to show a customer verbatim. Every other
// code — testing_phase_failed above all, whose text is an arbitrary caught
// exception message — travels as the bare code, so the Report screen can say
// something true without pasting an internal stack detail onto it. This is
// the same rule that removed "reports: BuildReport: assessment unavailable…"
// from that screen: a code is a fact about the run, free text is not
// automatically safe just because we happen to have it.
var disclosableBlockedReasons = map[string]bool{
	"production_policy": true,
	"budget":            true,
	// Both written by internal/runs/turned_away.go, in full, for exactly this
	// screen. A reader told only "rate_limited" cannot tell whether the limit
	// was theirs or ours, and "identity_not_sent" without its sentence reads
	// like an accusation against the product rather than what it is: this run
	// calling without a session and being correctly refused.
	"rate_limited":      true,
	"identity_not_sent": true,
}

// blockedReasonSummary reports the blocked-reason code shared by the most
// dimension results, and its message when that code is disclosable. Runs
// block for one dominant reason in practice (the whole map is blocked by one
// policy, one provisioning failure, or one exhausted budget), so the modal
// code is the run's reason rather than a sample of it.
func blockedReasonSummary(results []models.DimensionResult) (code, detail string) {
	counts := map[string]int{}
	details := map[string]string{}
	for _, result := range results {
		// Deliberately ConfidenceBlocked and not "anything unscored":
		// not_applicable results carry a reason in the same field and would
		// otherwise win this vote outright on any API-heavy product, making
		// "not_applicable" the run's headline reason for a run that blocked
		// on a budget ceiling.
		if result.Confidence != models.ConfidenceBlocked || result.BlockedReason == "" {
			continue
		}
		reasonCode, message, found := strings.Cut(result.BlockedReason, ":")
		if !found {
			continue
		}
		reasonCode = strings.TrimSpace(reasonCode)
		if reasonCode == "" {
			continue
		}
		counts[reasonCode]++
		if _, seen := details[reasonCode]; !seen {
			details[reasonCode] = strings.TrimSpace(message)
		}
	}

	best, bestCount := "", 0
	for reasonCode, count := range counts {
		// Ties resolve by code so the same run always reports the same
		// reason — a detail that flips between reads reads as a bug.
		if count > bestCount || (count == bestCount && reasonCode < best) {
			best, bestCount = reasonCode, count
		}
	}
	if best == "" {
		return "", ""
	}
	if !disclosableBlockedReasons[best] {
		return best, ""
	}
	return best, details[best]
}

func hasScoredDimension(results []models.DimensionResult) bool {
	for _, result := range results {
		if result.Confidence.Scores() {
			return true
		}
	}
	return false
}

// findingsForDimensionResults resolves every finding fingerprint referenced
// by dimResults against projectID's finding store — Finding is stored
// per-project, deduplicated by fingerprint across every run (see
// internal/db/finding.go's doc comment), so a run's own finding set is
// exactly "the findings its dimension results named".
func (s *Service) findingsForDimensionResults(ctx context.Context, projectID string, dimResults []models.DimensionResult) ([]models.Finding, error) {
	fingerprints := uniqueFingerprints(dimResults)
	stored, err := s.findings.GetByFingerprints(ctx, projectID, fingerprints)
	if err != nil {
		return nil, err
	}
	out := make([]models.Finding, 0, len(stored))
	for _, sf := range stored {
		out = append(out, sf.Finding)
	}
	return out, nil
}

// uniqueFingerprints collects every finding_fingerprints entry across
// dimResults, deduplicated, in first-seen order.
func uniqueFingerprints(dimResults []models.DimensionResult) []string {
	seen := make(map[string]struct{})
	out := make([]string, 0)
	for _, dr := range dimResults {
		for _, fp := range dr.FindingFingerprints {
			if fp == "" {
				continue
			}
			if _, ok := seen[fp]; ok {
				continue
			}
			seen[fp] = struct{}{}
			out = append(out, fp)
		}
	}
	return out
}

// previousProductScore finds run's project's most recently enqueued
// completed run strictly before run itself, and returns its stored Score —
// scoring.Input.PreviousProductScore's source (nil for a project's first
// run, matching Report.IsBaseline/UX-7's "first run is a baseline, not a
// verdict").
func (s *Service) previousProductScore(ctx context.Context, run db.Run) (*float64, error) {
	all, err := s.runRepo.List(ctx, run.ProjectID)
	if err != nil {
		return nil, err
	}
	// ListRunsByProject is oldest-enqueued-first; the same order sorted
	// again here defensively so this method's result never depends on that
	// implementation detail.
	sort.Slice(all, func(i, j int) bool { return all[i].EnqueuedAt < all[j].EnqueuedAt })

	var best *db.Run
	for i := range all {
		candidate := all[i]
		if candidate.RunID == run.RunID {
			break
		}
		if candidate.Status != db.RunStatusCompleted || candidate.Coverage <= 0 {
			continue
		}
		best = &all[i]
	}
	if best == nil {
		return nil, nil
	}
	score := best.Score
	return &score, nil
}

// parseUnix parses an RFC3339Nano timestamp (as internal/db.Run.EnqueuedAt
// is stored) to Unix seconds, defaulting to 0 for an unparseable/empty
// value rather than failing report generation over a cosmetic timestamp.
func parseUnix(rfc3339 string) int64 {
	t, err := time.Parse(time.RFC3339Nano, rfc3339)
	if err != nil {
		return 0
	}
	return t.Unix()
}

// projectForTenant resolves projectID under tenantID, returning
// apperr.ErrNotFound (never ErrForbidden) if it belongs to a different
// tenant or doesn't exist — db.GetProject's key is scoped by tenantID
// itself (PK = TENANT#<id>), so a cross-tenant lookup is structurally a
// miss, not a comparison this package has to make (AC5's pattern, applied
// to GetFinding the same way runs.Service.GetRun applies it to a run).
func (s *Service) projectForTenant(ctx context.Context, tenantID, projectID string) (db.Project, error) {
	p, err := s.projects.Get(ctx, tenantID, projectID)
	if err != nil {
		return db.Project{}, fmt.Errorf("reports: %w", err)
	}
	return p, nil
}
