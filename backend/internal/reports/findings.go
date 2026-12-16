package reports

import (
	"context"
	"fmt"
	"log/slog"
	"sort"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// IdentifiedFinding is a models.Finding plus the opaque id GET /findings/{id}
// accepts to fetch it individually — models.Finding itself carries no id
// field (it mirrors the runner's wire schema exactly, conformance-tested
// against runner/src/schemas/finding.schema.json), so this package adds one
// at the response boundary instead of on the shared model.
type IdentifiedFinding struct {
	ID string
	models.Finding

	// Evidence shadows models.Finding.Evidence with the same items plus
	// Retrievable. Callers serialising this type must carry it explicitly —
	// see internal/routes/findings.go's findingResponse.
	Evidence []EvidenceView
}

// EvidenceView is one of a finding's evidence items as the read path serves
// it: the item the runner handed off, plus whether the control plane can
// actually produce its bytes for the run being viewed.
//
// Retrievable answers a different question from EvidenceItem.Captured, and
// the two can legitimately disagree. Captured is written by the runner at
// hand-off and means the cited ref names an artifact the run recorded
// (runner/src/evidence/reconcile.ts). Whether those bytes were then
// *persisted* is decided afterwards and elsewhere: internal/runs.
// persistEvidence drops an artifact rather than failing the run when no
// bucket is configured, when the body does not hash to its own id, or when
// the object store errors. Nothing connected the two, so a finding could
// read "Captured" over an artifact nobody could open, and the reader who
// clicked through met a 404 where the badge had promised evidence.
//
// It is stamped here rather than derived by each viewer for the same reason
// Captured is reconciled once at hand-off: it is one fact, and three screens
// deriving it separately is three chances to disagree.
//
// Three states, hence the pointer:
//
//   - true — a pointer to stored bytes exists under this run, so opening it
//     will serve them.
//   - false — it does not, so opening it will 404. This is the honest answer
//     when evidence storage is unconfigured entirely (locally there is no
//     bucket), because "you cannot retrieve this" is exactly true then.
//   - nil — no run was supplied, so the question has no answer. A finding is
//     project-scoped and deduplicated across runs, so retrievability is only
//     ever a fact about one of them.
//
// Call answers a third question again: not whether the artifact exists or can
// be opened, but what the runner did to obtain it. It is what turns a
// finding's model-authored reproduction_steps into something a reader can
// check — see db.EvidenceCall. Stamped here for the same reason Retrievable
// is: it is one fact, joined once, rather than three screens each deriving it
// from the run's evidence listing and finding three different answers.
type EvidenceView struct {
	models.EvidenceItem
	Retrievable *bool            `json:"retrievable,omitempty"`
	Call        *db.EvidenceCall `json:"call,omitempty"`
	// CallWithdrawn distinguishes the two ways Call can be nil: the runner
	// never recorded one, or it recorded two that disagreed and withdrew the
	// claim. Omitted when false, because the ordinary artifact has nothing to
	// say here and a false on every row reads as a finding of its own.
	CallWithdrawn bool `json:"call_withdrawn,omitempty"`
}

// storedEvidence is the set of evidence ids actually persisted under one
// run. known separates "this run stored nothing" (known, empty) from "no run
// was supplied, or listing it failed" (not known) — the difference between
// answering false and declining to answer, which is the whole point of the
// three states above and cannot be carried by a nil-versus-empty map alone.
type storedEvidence struct {
	ids map[string]struct{}
	// calls holds only the ids whose artifact recorded one, so a lookup miss
	// means "not recorded" rather than "recorded as nothing".
	calls map[string]*db.EvidenceCall
	// withdrawn holds the ids whose call the runner took back. Separate from
	// calls rather than a third state inside it: an id is in exactly one of
	// them, and a map that had to carry "present but nil" would put the
	// distinction back where a lookup miss hides it.
	withdrawn map[string]struct{}
	known     bool
}

// call returns what the run performed to obtain ref, or nil when it did not
// record it. Unlike retrievable there is no third state to carry: a caller
// with no run supplied has an empty map and gets nil, which is the same answer
// as an artifact that recorded no call — in both cases there is nothing to
// show, and no reader-visible claim is made either way.
func (s storedEvidence) call(ref string) *db.EvidenceCall {
	return s.calls[ref]
}

// callWithdrawn reports whether the run recorded a call for ref and then took
// it back. False for an artifact that never had one, which is the difference
// this exists to state.
func (s storedEvidence) callWithdrawn(ref string) bool {
	_, ok := s.withdrawn[ref]
	return ok
}

// retrievable reports what to stamp for ref: nil when unknown, otherwise
// whether the run persisted an artifact under that id.
func (s storedEvidence) retrievable(ref string) *bool {
	if !s.known {
		return nil
	}
	_, ok := s.ids[ref]
	return &ok
}

// evidenceViews pairs each of items with its retrievability under stored.
// Never returns nil: evidence is schema-required (minItems 1) and a JSON
// consumer should not have to distinguish a missing key from an empty list.
func evidenceViews(items []models.EvidenceItem, stored storedEvidence) []EvidenceView {
	out := make([]EvidenceView, 0, len(items))
	for _, item := range items {
		out = append(out, EvidenceView{
			EvidenceItem:  item,
			Retrievable:   stored.retrievable(item.Ref),
			Call:          stored.call(item.Ref),
			CallWithdrawn: stored.callWithdrawn(item.Ref),
		})
	}
	return out
}

// storedEvidenceFor lists what runID actually persisted, tenant-scoped
// through runs.Service.ListEvidence (a different tenant's run is a 404
// there, so nothing here can widen access).
//
// A listing failure is not fatal. The finding, its severity and its
// recommendation are what the caller asked for; degrading to "we cannot say
// whether the artifact is retrievable" costs a badge, whereas failing the
// request costs the whole screen. It is logged, because silently declining
// to answer a question we normally answer is how a storage outage looks like
// a UI quirk.
func (s *Service) storedEvidenceFor(ctx context.Context, tenantID, runID string) storedEvidence {
	if runID == "" {
		return storedEvidence{}
	}
	list, err := s.runs.ListEvidence(ctx, tenantID, runID)
	if err != nil {
		slog.Warn("reports: listing stored evidence failed; findings will not state whether their artifacts are retrievable",
			"run_id", runID, "error", err)
		return storedEvidence{}
	}
	ids := make(map[string]struct{}, len(list))
	calls := make(map[string]*db.EvidenceCall, len(list))
	withdrawn := make(map[string]struct{})
	for _, e := range list {
		ids[e.EvidenceID] = struct{}{}
		if e.Call != nil {
			calls[e.EvidenceID] = e.Call
		}
		if e.CallWithdrawn {
			withdrawn[e.EvidenceID] = struct{}{}
		}
	}
	return storedEvidence{ids: ids, calls: calls, withdrawn: withdrawn, known: true}
}

// FindingsFilter narrows GET /runs/{id}/findings by the three fields PRD
// §9.1 names: dimension, severity, capability. Every zero-valued field
// matches everything (no filter applied on that axis).
type FindingsFilter struct {
	Dimension     models.Dimension
	Severity      models.Severity
	CapabilityKey string
}

// matches reports whether f satisfies every non-zero field of filt.
func (filt FindingsFilter) matches(f models.Finding) bool {
	if filt.Dimension != "" && f.Dimension != filt.Dimension {
		return false
	}
	if filt.Severity != "" && f.Severity != filt.Severity {
		return false
	}
	if filt.CapabilityKey != "" && f.CapabilityKey != filt.CapabilityKey {
		return false
	}
	return true
}

// FindingsResult is GET /runs/{id}/findings' payload: Scored and
// Unconfirmed are always disjoint (FR-3.3, AC4) — a finding whose Source is
// models.FindingSourceUnconfirmed is never present in Scored, and vice
// versa. Neither slice is ever nil (both start as make([]..., 0, ...) in
// ListFindings), so a JSON consumer never has to special-case a missing
// key. Both slices are severity-ordered (bySeverityThenDeterministic,
// PRD UX-7) — the prioritized fix list a score surface is one click from.
type FindingsResult struct {
	Scored      []IdentifiedFinding
	Unconfirmed []IdentifiedFinding
}

// bySeverityThenDeterministic sorts findings most-severe-first
// (models.SeverityRank: critical, high, medium, low) — PRD UX-7's
// "prioritized fix list," exactly one click from every score surface. Ties
// within a severity break on CapabilityKey, then Dimension, then Title, so
// two findings of equal severity always sort the same way regardless of
// storage order (the same determinism discipline scoring.Report applies to
// its own slices).
func bySeverityThenDeterministic(findings []IdentifiedFinding) {
	sort.SliceStable(findings, func(i, j int) bool {
		a, b := findings[i], findings[j]
		if ra, rb := models.SeverityRank(a.Severity), models.SeverityRank(b.Severity); ra != rb {
			return ra < rb
		}
		if a.CapabilityKey != b.CapabilityKey {
			return a.CapabilityKey < b.CapabilityKey
		}
		if a.Dimension != b.Dimension {
			return a.Dimension < b.Dimension
		}
		return a.Title < b.Title
	})
}

// ListFindings implements GET /runs/{id}/findings: every finding referenced
// by runID's dimension results (the same source BuildReport scores from),
// filtered by filt and partitioned into Scored/Unconfirmed exactly the way
// internal/scoring.Score partitions them internally (FR-3.3) — so a finding
// here can never disagree with whether Score counted it. Scored is always
// returned severity-ordered (bySeverityThenDeterministic, UX-7) — the
// prioritized fix list a score surface links to needs no separate sort
// endpoint or query parameter, it is simply what this query returns.
func (s *Service) ListFindings(ctx context.Context, tenantID, runID string, filt FindingsFilter) (FindingsResult, error) {
	run, err := s.runs.GetRun(ctx, tenantID, runID)
	if err != nil {
		return FindingsResult{}, fmt.Errorf("reports: ListFindings: %w", err)
	}

	dimResults, err := s.dimensions.ListDimensionResults(ctx, runID)
	if err != nil {
		return FindingsResult{}, fmt.Errorf("reports: ListFindings: listing dimension results: %w", err)
	}

	stored, err := s.findings.GetByFingerprints(ctx, run.ProjectID, uniqueFingerprints(dimResults))
	if err != nil {
		return FindingsResult{}, fmt.Errorf("reports: ListFindings: resolving findings: %w", err)
	}

	// Listed once for the whole page rather than per finding: every finding
	// here belongs to the same run, so they all resolve against the same set.
	persisted := s.storedEvidenceFor(ctx, tenantID, runID)

	result := FindingsResult{
		Scored:      make([]IdentifiedFinding, 0, len(stored)),
		Unconfirmed: make([]IdentifiedFinding, 0),
	}
	for _, sf := range stored {
		if !filt.matches(sf.Finding) {
			continue
		}
		identified := IdentifiedFinding{
			ID:       FindingID(run.ProjectID, sf.Fingerprint),
			Finding:  sf.Finding,
			Evidence: evidenceViews(sf.Evidence, persisted),
		}
		if sf.Source == models.FindingSourceUnconfirmed {
			result.Unconfirmed = append(result.Unconfirmed, identified)
			continue
		}
		result.Scored = append(result.Scored, identified)
	}
	bySeverityThenDeterministic(result.Scored)
	bySeverityThenDeterministic(result.Unconfirmed)
	return result, nil
}

// GetFinding implements GET /findings/{id}: id encodes the owning project
// (see FindingID/ParseFindingID); resolving that project under tenantID
// first means a finding belonging to a different tenant's project reports
// apperr.ErrNotFound, the same "never confirm cross-tenant existence"
// contract runs.Service.GetRun already applies to runs.
//
// runID is optional and names the run the reader arrived from. A finding
// carries no run of its own — it is keyed by (project, fingerprint) and the
// same defect found by three runs is one record — so retrievability, which
// is a fact about one run's stored artifacts, can only be answered when the
// caller supplies which run they mean. Without it the evidence items come
// back with Retrievable unset rather than guessed. It is tenant-scoped
// independently inside storedEvidenceFor, so passing another tenant's run id
// discloses nothing; a run that simply does not hold this finding yields
// false, which is the true answer to "can I open it from here".
func (s *Service) GetFinding(ctx context.Context, tenantID, findingID, runID string) (IdentifiedFinding, error) {
	projectID, fingerprint, ok := ParseFindingID(findingID)
	if !ok {
		return IdentifiedFinding{}, fmt.Errorf("reports: GetFinding: malformed id: %w", apperr.ErrNotFound)
	}

	if _, err := s.projectForTenant(ctx, tenantID, projectID); err != nil {
		return IdentifiedFinding{}, fmt.Errorf("reports: GetFinding: %w", err)
	}

	f, err := s.findings.Get(ctx, projectID, fingerprint)
	if err != nil {
		return IdentifiedFinding{}, fmt.Errorf("reports: GetFinding: %w", err)
	}

	return IdentifiedFinding{
		ID:       findingID,
		Finding:  f.Finding,
		Evidence: evidenceViews(f.Evidence, s.storedEvidenceFor(ctx, tenantID, runID)),
	}, nil
}
