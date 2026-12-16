package main

// identity.go is the fix for the bug this task exists to correct: every
// gate in gate_compute.go used to compare a live capture's capability_key
// against samples/ground-truth/<archetype>.json's capability_key by exact
// string equality, with no allowance for the same real capability being
// spelled differently by different runs (a naming/granularity choice, not a
// comprehension miss). NFR-15's first published number (71.79%) and NFR-14's
// first published target-web/target-api figures (0.00/0.00) were both
// artifacts of that exact-string comparison — see docs/m0-gates.md's "What
// the first published numbers got wrong" section, generated from this file's
// output.
//
// Two identities are resolved here, both against samples/ground-truth/
// <archetype>.json's hand-authored capabilities, and both as an explicit,
// reviewable, committed list — never by lowercasing, substring, or any other
// fuzzy heuristic:
//
//   - Recall matching (capabilityIsMapped, used by computeRecallByArchetype
//     in gate_compute.go): a ground-truth capability counts as mapped when a
//     live comprehension capture recorded its capability_key OR any of its
//     "aliases" entries — see samples/ground-truth/*.json.
//   - Finding-identity matching (normalizedFindingFingerprint): a finding's
//     capability_key is resolved to its ground-truth canonical capability_key
//     (via the same capability_key/aliases table) before it enters NFR-14's
//     fingerprint, alongside a location.value normalized to strip a
//     ":<line>" suffix and any trailing "(...)" parenthetical — so two runs
//     that found the exact same defect, described via a different capability
//     name or a different file:line rendering of the same location, are
//     finally recognized as the same finding.
//
// This file never touches backend/internal/repository.Fingerprint (the
// product scoring path's own identity hash) or anything under
// backend/internal/scoring — see gate_compute.go's package doc for why this
// command duplicates rather than imports repository's algorithm, and this
// task's own constraint: the normalized fingerprint here is a second,
// harness-only measurement, never substituted into product scoring.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// groundTruthCapability is one samples/ground-truth/<archetype>.json
// capability, narrowed to the two fields this file's identity resolution
// actually reads.
//
// This type used to exist because models.Capability
// (backend/internal/models/capability_map.go) deliberately had no Aliases
// field, on the reasoning that aliases are a ground-truth-only concept the
// live comprehension phase never produces. The reasoning was sound but the
// conclusion was not: models.CapabilityMap already carries two other
// ground-truth-only fields (UndocumentedOperations, PlantedDefects), and
// keeping aliases off the struct meant the shared decoder silently dropped
// data that samples/ground-truth/*.json really does contain — while
// capability_map.schema.json's "additionalProperties": false made all three
// of those files fail their own validation tests. models.Capability now
// carries Aliases, and the schema documents it as ground-truth-only. See
// docs/adr/0017-ground-truth-aliases-in-capability-map.md.
//
// The narrow type is kept because it is the honest shape of what identity
// resolution needs, not because the shared struct cannot express it.
type groundTruthCapability struct {
	CapabilityKey string   `json:"capability_key"`
	Aliases       []string `json:"aliases"`
}

// groundTruthCapabilitiesDoc is the subset of samples/ground-truth/
// <archetype>.json's shape this file reads.
type groundTruthCapabilitiesDoc struct {
	Capabilities []groundTruthCapability `json:"capabilities"`
}

// loadGroundTruthCapabilities reads samples/ground-truth/<archetype>.json's
// capabilities array, aliases included. It stays separate from
// loadGroundTruth (gate_compute.go) so this package's identity resolution
// declares exactly the two fields it depends on; models.CapabilityMap now
// carries Aliases too, so a call site that reaches for loadGroundTruth
// instead no longer loses them silently.
func loadGroundTruthCapabilities(repoRoot, archetype string) ([]groundTruthCapability, error) {
	path := filepath.Join(repoRoot, "samples", "ground-truth", archetype+".json")
	// #nosec G304 -- archetype is always one of the fixed referenceArchetypes
	// values, never caller/attacker-controlled input (same justification as
	// gate_compute.go's loadGroundTruth).
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("reading ground truth %s: %w", path, err)
	}
	var doc groundTruthCapabilitiesDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parsing ground truth %s: %w", path, err)
	}
	return doc.Capabilities, nil
}

// capabilityIsMapped is this task's core recall fix: a ground-truth
// capability counts as mapped when recorded contains its capability_key
// verbatim OR any one of its aliases verbatim. Nothing here lowercases,
// trims, substring-matches, or otherwise fuzzes either side of the
// comparison — recorded[...] is a plain map lookup against the exact string
// a live comprehension capture wrote, and c.Aliases is the exact, reviewable
// list committed in samples/ground-truth/<archetype>.json. matchedBy is the
// specific key (c.CapabilityKey itself, or the one alias entry) that hit,
// "" when nothing did — used to render the ground-truth-key-vs-recorded-key
// table in docs/m0-gates.md's "What the first published numbers got wrong"
// section.
func capabilityIsMapped(recorded map[string]bool, c groundTruthCapability) (matchedBy string, ok bool) {
	if recorded[c.CapabilityKey] {
		return c.CapabilityKey, true
	}
	for _, alias := range c.Aliases {
		if recorded[alias] {
			return alias, true
		}
	}
	return "", false
}

// buildIdentityResolver indexes every string that identifies one
// archetype's ground-truth capabilities — each capability_key and every one
// of its aliases — to that capability's own canonical capability_key. A
// finding recorded under any of those spellings resolves to the same
// identity for normalizedFindingFingerprint below. A capability_key that
// collides with another capability's alias (not expected in a reviewed,
// hand-authored ground-truth file, but not this function's job to forbid)
// resolves to whichever entry this loop reaches last — deterministic given
// samples/ground-truth/<archetype>.json's fixed capability order, and not a
// case this repository's ground truth actually has.
func buildIdentityResolver(caps []groundTruthCapability) map[string]string {
	resolver := make(map[string]string, len(caps)*2)
	for _, c := range caps {
		resolver[c.CapabilityKey] = c.CapabilityKey
		for _, alias := range c.Aliases {
			resolver[alias] = c.CapabilityKey
		}
	}
	return resolver
}

// buildIdentityResolverFromRows is buildIdentityResolver over
// []capabilityIdentityRow instead of []groundTruthCapability — both carry
// the same CapabilityKey/Aliases pair, but Rows is what gates.go already
// has in hand (archetypeRecall[i].Rows, produced once by
// computeRecallByArchetype) once recall has been computed for an archetype,
// so computing NFR-9/NFR-14/NFR-16's resolver never re-reads
// samples/ground-truth/<archetype>.json a second time.
func buildIdentityResolverFromRows(rows []capabilityIdentityRow) map[string]string {
	resolver := make(map[string]string, len(rows)*2)
	for _, row := range rows {
		resolver[row.CapabilityKey] = row.CapabilityKey
		for _, alias := range row.Aliases {
			resolver[alias] = row.CapabilityKey
		}
	}
	return resolver
}

// resolveIdentity looks capabilityKey up in resolver (built by
// buildIdentityResolver) and returns the ground-truth canonical
// capability_key it maps to. A capabilityKey absent from resolver — a real
// capability no ground-truth entry or alias names, e.g. this repository's
// own "web:routing:auth-guard" discovery — is not an error: it simply
// resolves to itself, its own identity, same as before normalization.
func resolveIdentity(resolver map[string]string, capabilityKey string) string {
	if canonical, ok := resolver[capabilityKey]; ok {
		return canonical
	}
	return capabilityKey
}

// trailingParenthetical matches one "(...)" group (no nested parens) sitting
// at the end of a string, with any surrounding whitespace — e.g. the
// "(internal/web/auth.go:105)" in "POST /api/auth/logout
// (internal/web/auth.go:105)". Applied repeatedly by normalizeLocationValue
// so a value with more than one trailing parenthetical (rare, but this
// corpus's own run-5 target-web fixture has one) is fully stripped, not just
// the last one.
var trailingParenthetical = regexp.MustCompile(`\s*\([^()]*\)\s*$`)

// trailingLineSuffix matches a trailing ":<digits>" — a line number appended
// directly to a location.value, e.g. the ":105" in
// "internal/web/auth.go:105".
var trailingLineSuffix = regexp.MustCompile(`:[0-9]+$`)

// normalizeLocationValue is task (b)'s location half of the normalized
// fingerprint: location.value with any trailing ":<line>" suffix and any
// trailing parenthetical stripped, leaving (as closely as this simple,
// reviewable rule can get it) just the location's own identity — a file
// path or an endpoint descriptor — independent of which line number or
// file:line aside a particular run's prose happened to append. This is
// intentionally a narrow, literal transformation (strip one trailing
// parenthetical, then one trailing ":<digits>"), not a general-purpose path
// parser: it does not, for example, resolve a line *range* like
// "notes.go:60-98" (no single trailing digit run to strip) or split a
// location.value that names two separate files. Both of those remain
// distinct after normalization, same as before — this function closes the
// specific gap task (b) names (a bare line-number suffix, and a trailing
// parenthetical), nothing more.
func normalizeLocationValue(value string) string {
	v := value
	for {
		stripped := trailingParenthetical.ReplaceAllString(v, "")
		if stripped == v {
			break
		}
		v = stripped
	}
	v = trailingLineSuffix.ReplaceAllString(v, "")
	return strings.TrimSpace(v)
}

// normalizedFindingFingerprint is task (b)'s "normalized measurement
// fingerprint": resolved ground-truth identity + dimension +
// location.value's file path with any ":<line>" suffix and trailing
// parenthetical stripped. It exists alongside, and computes something
// different from, findingFingerprint (gate_compute.go) — that one mirrors
// internal/repository.Fingerprint exactly (capability_key as recorded,
// dimension, finding_type, location.kind, location.value, all verbatim) and
// MUST NOT change to match this. This function is never called from, and
// never feeds, any product scoring path (backend/internal/scoring) or
// repository.Fingerprint — it is a second, harness-only NFR-14 measurement,
// reported alongside the raw one, never in place of it.
func normalizedFindingFingerprint(resolver map[string]string, defectKey string, f models.Finding) string {
	identity := resolveIdentity(resolver, f.CapabilityKey)

	// A finding that resolves to a planted defect IS that defect: the
	// defect_key is the whole identity, and dimension and location are
	// deliberately dropped. Both drift between repeat runs describing the
	// same defect — this corpus's target-api fixtures file the idempotency
	// bug under `reliability` in four runs and `functional` in the fifth,
	// and give its location as a route in one run, a source file in another
	// and an endpoint in three more. Keeping either in the fingerprint
	// re-splits the defect the defect_key just united.
	if defectKey != "" {
		return hashParts("defect", defectKey)
	}

	// Everything else keeps the identity this measurement used before:
	// resolved capability, dimension, and a location stripped of a
	// ":<line>" suffix and any trailing parenthetical. That is conservative
	// on purpose. An unplanted finding has no committed identity to resolve
	// to, so the choice is between under-merging (two runs that found the
	// same unplanted thing may still count as two) and over-merging (two
	// runs that found different things counted as one). Under-merging
	// understates stability; over-merging invents it. This measurement
	// takes the first.
	return hashParts("finding", identity, string(f.Dimension), normalizeLocationValue(f.Location.Value))
}

// aliasOnlyFindingFingerprint is normalizedFindingFingerprint computed under
// the pre-#218 resolution scheme, so the two can be published side by side.
// Everything outside defect resolution — the capability identity, the
// dimension, the location normalization, the "defect"/"finding" discriminator
// — is deliberately identical, so a difference between the two figures is
// attributable to the resolution change and to nothing else.
func aliasOnlyFindingFingerprint(resolver map[string]string, aliases map[defectIdentity]string, f models.Finding) string {
	identity := resolveIdentity(resolver, f.CapabilityKey)
	if defectKey, ok := resolveDefectByAliasOnly(aliases, identity, f); ok {
		return hashParts("defect", defectKey)
	}
	return hashParts("finding", identity, string(f.Dimension), normalizeLocationValue(f.Location.Value))
}

// hashParts is the shared truncated-SHA256 of NUL-separated parts. The first
// part is always a discriminator ("defect" or "finding") so a defect_key hash
// can never collide with a fallback tuple that happens to stringify the same
// way.
func hashParts(parts ...string) string {
	h := sha256.New()
	for _, part := range parts {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))[:24]
}

// groundTruthPlantedDefect is one samples/ground-truth/<archetype>.json
// planted defect, narrowed to the three fields defect identity reads. See
// docs/adr/0021-nfr14-measures-defect-identity.md.
type groundTruthPlantedDefect struct {
	CapabilityKey string   `json:"capability_key"`
	DefectKey     string   `json:"defect_key"`
	Aliases       []string `json:"aliases"`
}

// groundTruthDefectsDoc is the subset of samples/ground-truth/
// <archetype>.json's shape loadGroundTruthPlantedDefects reads.
type groundTruthDefectsDoc struct {
	PlantedDefects []groundTruthPlantedDefect `json:"planted_defects"`
}

// loadGroundTruthPlantedDefects reads samples/ground-truth/<archetype>.json's
// planted_defects array, defect_key and aliases included. Separate from
// loadGroundTruthCapabilities for the same reason that one is separate from
// loadGroundTruth: each declares exactly the fields it depends on.
func loadGroundTruthPlantedDefects(repoRoot, archetype string) ([]groundTruthPlantedDefect, error) {
	path := filepath.Join(repoRoot, "samples", "ground-truth", archetype+".json")
	// #nosec G304 -- archetype is always one of the fixed referenceArchetypes
	// values, never caller/attacker-controlled input.
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("reading ground truth %s: %w", path, err)
	}
	var doc groundTruthDefectsDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parsing ground truth %s: %w", path, err)
	}
	return doc.PlantedDefects, nil
}

// defectCapabilityScope drops a capability_key's leading surface segment,
// leaving "<group>:<verb-noun>".
//
// It exists because ADR 0032's rule — a capability is one feature on one
// surface — is a rule about capabilities, not about defects. The same bug in
// the same handler is reachable from the web UI and from the HTTP API; it is
// one defect, and samples/ground-truth/<archetype>.json lists it once. Keying
// defect identity on the full capability_key would make the surface the run
// happened to file a finding under decide whether the defect resolves at all:
// target-web's planted defects live in Go handlers and are listed under their
// api: capabilities, so a run that filed the pagination bug under
// web:notes:list-notes would miss a table that says api:notes:list-notes, and
// NFR-14 would report a naming artifact as instability. It did exactly that
// when #188 moved those entries — normalized Jaccard fell 0.61 to 0.24 with no
// change in what any run detected.
//
// A key with no surface segment is returned unchanged.
func defectCapabilityScope(capabilityKey string) string {
	if _, rest, found := strings.Cut(capabilityKey, ":"); found {
		return rest
	}
	return capabilityKey
}

// defectIdentity is the tiebreak key: the ground-truth capability a finding
// belongs to with its surface segment stripped (defectCapabilityScope), plus
// its finding_type verbatim.
//
// It used to be THE resolution key, and that is what #218 changed. The
// finding_type half was populated from the very runs being scored — the only
// observed-from-the-numerator table left in the measurement path after ADR
// 0033 removed the capability one — and a second corpus generation showed it
// has no predictive power off its own: it resolved 7/4/7/5/6 of target-web's
// seven planted defects on the five runs it was built from, and 0/1/2/1/0 on
// five later runs against the same commit with the same defects planted.
//
// What it still does is decide WHICH of several findings on one capability is
// a given planted defect — a claim-ordering job, not a resolution one. It can
// no longer decide WHETHER a defect was found, except on a capability carrying
// two of them, where the capability cannot say which is which.
// TestAliasesCreateResolutionsOnlyWhereACapabilityIsAmbiguous holds that
// boundary. See docs/adr/0056-a-defect-is-identified-by-its-capability.md.
type defectIdentity struct {
	Capability  string
	FindingType string
}

// defectResolver resolves a finding to the planted defect it describes.
//
// byCapability is the primary key and is derived, not observed: it is read
// straight off samples/ground-truth/<archetype>.json's planted_defects, with
// no capture involved anywhere in its construction. byAlias is the tiebreak.
type defectResolver struct {
	byCapability map[string][]string
	byAlias      map[defectIdentity]string
}

// buildDefectResolver indexes one archetype's planted defects by the
// ground-truth capability each sits on, and by the finding_type spellings
// committed for them. A defect's own capability_key is resolved through
// capabilities first, so the table may spell it however ground truth does and
// still match a finding that arrived under an alias.
//
// The dimension is deliberately NOT part of the key, and that is the second
// half of #218. Ground truth's dimension for a defect is a taxonomy judgment,
// and the runner is entitled to a different one: target-cli's ignored --sort
// flag is `documentation` in ground truth (the docs promise a behaviour the
// code lacks) and `functional` in every run that found it (the flag does not
// work). Both readings are defensible, and keying identity on the pair made
// NFR-14 measure agreement about the taxonomy rather than about the product —
// it cost target-cli three of its four resolutions in every run of both corpus
// generations. Dropping it costs no ambiguity at all: the only capability with
// two planted defects has both of them on one dimension, so the dimension
// separated nothing it was asked to separate.
//
// A collision inside the tiebreak is an error rather than a last-wins. That
// asymmetry from buildIdentityResolver is deliberate and unchanged: the
// capability table's entries are namespaced triples a human authored to be
// distinct, whereas these aliases are free-text strings copied out of live
// runs, where two defects really can end up sharing one. Silently resolving
// both to whichever the loop reached last would merge two distinct defects
// into one fingerprint and report the runs as agreeing more than they do —
// the one failure mode this measurement must not have.
func buildDefectResolver(capabilities map[string]string, defects []groundTruthPlantedDefect) (*defectResolver, error) {
	r := &defectResolver{
		byCapability: make(map[string][]string, len(defects)),
		byAlias:      make(map[defectIdentity]string, len(defects)),
	}
	scoped := make([]string, len(defects))
	for i, d := range defects {
		if d.DefectKey == "" {
			continue
		}
		capability := defectCapabilityScope(resolveIdentity(capabilities, d.CapabilityKey))
		scoped[i] = capability
		r.byCapability[capability] = append(r.byCapability[capability], d.DefectKey)
	}
	for i, d := range defects {
		if d.DefectKey == "" {
			continue
		}
		for _, alias := range d.Aliases {
			if alias == "" {
				continue
			}
			key := defectIdentity{Capability: scoped[i], FindingType: alias}
			if existing, taken := r.byAlias[key]; taken && existing != d.DefectKey {
				return nil, fmt.Errorf(
					"ground-truth defect alias %q on capability %q is claimed by both %q and %q",
					alias, scoped[i], existing, d.DefectKey)
			}
			r.byAlias[key] = d.DefectKey
		}
	}
	return r, nil
}

// resolveRunDefects assigns one run's findings to the planted defects they
// describe. It returns a slice parallel to findings, carrying the defect_key
// each resolved to or "" for a finding that resolved to none.
//
// It is run-scoped rather than finding-scoped, and that is the whole point:
// **each planted defect is claimed by at most one finding.** Resolving each
// finding independently would credit every finding on a capability with that
// capability's defect, and this corpus has four places where that is wrong —
// target-api's run 5 reports both the planted inconsistent-error-envelope
// defect and a genuinely different missing-email-validation one on
// create-customer, and scripts/ground-truth/derive-target-api.py already
// refused to alias the second for exactly this reason: "aliasing it would
// credit the run with a defect it did not find". Merging the two would also
// erase a real finding from the run's fingerprint set and report the runs as
// agreeing more than they do.
//
// Two passes, in this order:
//
//  1. **Alias claims.** A finding whose finding_type is a committed spelling of
//     a defect on its capability claims that defect. This is the only thing the
//     observed alias table still does on a capability carrying one defect, and
//     it is a strictly weaker job than the one #218 took away from it: it
//     decides WHICH of several findings is the planted defect, never WHETHER
//     the defect was found.
//  2. **Structural claims.** Every remaining finding, in run order, claims the
//     still-unclaimed defect on its capability — but only where the capability
//     carries exactly one. This is the pass that does the work: it needs no
//     string any run authored, and it is what lets a generation that emits no
//     finding_type at all still resolve.
//
// A finding that claims nothing keeps its own identity (see
// normalizedFindingFingerprint), which under-merges rather than over-merges.
func resolveRunDefects(r *defectResolver, capabilities map[string]string, findings []models.Finding) []string {
	assigned := make([]string, len(findings))
	// Nil-safe on purpose. This used to be a map, where a nil value read as an
	// empty one, and a caller that passes no ground truth (the harness's own
	// tests do) must keep getting "resolves to nothing" rather than a panic.
	if r == nil {
		return assigned
	}
	claimed := make(map[string]bool, len(findings))

	for i, f := range findings {
		scoped := defectCapabilityScope(resolveIdentity(capabilities, f.CapabilityKey))
		key, ok := r.byAlias[defectIdentity{Capability: scoped, FindingType: f.FindingType}]
		if ok && !claimed[key] {
			claimed[key] = true
			assigned[i] = key
		}
	}
	for i, f := range findings {
		if assigned[i] != "" {
			continue
		}
		scoped := defectCapabilityScope(resolveIdentity(capabilities, f.CapabilityKey))
		candidates := r.byCapability[scoped]
		// Only where the capability determines the defect. Where two planted
		// defects share a capability, the structural key cannot tell them
		// apart, and picking one would let a run that found only the Unicode
		// panic and a run that found only the empty-title panic fingerprint
		// identically and read as agreeing. Pass 1's alias tiebreak is the
		// only thing allowed to resolve those; a finding naming neither
		// resolves to neither.
		if len(candidates) != 1 || claimed[candidates[0]] {
			continue
		}
		claimed[candidates[0]] = true
		assigned[i] = candidates[0]
	}
	return assigned
}

// resolveDefectByAliasOnly is the scheme this repository published NFR-14
// under before #218: exact (capability, finding_type) match against the
// committed alias table, with no structural fallback.
//
// It is kept, and computed alongside the new one, because #218 asked for both
// figures side by side through at least one corpus generation — a change to
// what a published gate MEANS is not something a reader should have to take on
// trust from a number that moved. Delete it once a generation has been
// published under both; until then it is the only way to see the difference
// this change made rather than infer it.
func resolveDefectByAliasOnly(aliases map[defectIdentity]string, capability string, f models.Finding) (string, bool) {
	key, ok := aliases[defectIdentity{Capability: defectCapabilityScope(capability), FindingType: f.FindingType}]
	return key, ok
}

// buildAliasOnlyResolver rebuilds the pre-#218 table in full — every planted
// defect's aliases, ambiguous capability or not, the empty-string entries that
// some ground-truth files carry included, because those were live in the
// published figure and excluding them would make the "before" column a
// flattering reconstruction rather than the thing that was published.
func buildAliasOnlyResolver(capabilities map[string]string, defects []groundTruthPlantedDefect) map[defectIdentity]string {
	aliases := make(map[defectIdentity]string, len(defects)*3)
	for _, d := range defects {
		if d.DefectKey == "" {
			continue
		}
		capability := defectCapabilityScope(resolveIdentity(capabilities, d.CapabilityKey))
		for _, alias := range d.Aliases {
			aliases[defectIdentity{Capability: capability, FindingType: alias}] = d.DefectKey
		}
	}
	return aliases
}

// capabilityIdentityRow is one ground-truth capability's full identity
// picture for one archetype: its own capability_key, the aliases committed
// for it, and — if computeRecallByArchetype found it anywhere in the live
// union — which exact key/alias matched. MatchedBy == "" means a genuine
// miss: no live comprehension capture, under any of this capability's known
// spellings, ever recorded it. Rendered by gates.go's Text() as the
// "ground-truth-key vs recorded-key" table in "What the first published
// numbers got wrong" (today: target-web only, the archetype task (a) asked
// aliases to be populated for).
type capabilityIdentityRow struct {
	CapabilityKey string
	Aliases       []string
	MatchedBy     string
}

// matchGroundTruth resolves a whole archetype's ground-truth capabilities
// against one live union in a single pass, and is the fix for the
// double-credit defect #188 names: capabilityIsMapped answers one capability
// at a time, so nothing stopped a single recorded key from satisfying two
// different ground-truth entries and being counted twice in NFR-15's
// numerator. That was not hypothetical — samples/ground-truth/target-web.json
// listed "web:profile:view-update" as an alias of BOTH web:profile:view-profile
// and web:profile:update-profile, so a run that recorded only that one key
// mapped two capabilities with one discovery.
//
// A recorded key is claimed by at most one ground-truth capability. Capabilities
// are matched in the order samples/ground-truth/<archetype>.json lists them, and
// each takes the first of its own spellings (capability_key first, then aliases
// in file order) that no earlier capability has already claimed. That makes the
// result a function of the committed file alone — deterministic, reviewable, and
// re-derivable by reading it top to bottom.
//
// Greedy first-fit is exact whenever no two capabilities share a spelling, which
// is the property the ground-truth files are written to have and that
// TestGroundTruthSpellingsAreUnique enforces. The bookkeeping here is the
// backstop for the day that stops being true: it makes a shared spelling cost a
// miss on the later capability — visible in MissingCapabilityKeys — rather than
// a silent extra point.
func matchGroundTruth(recorded map[string]bool, caps []groundTruthCapability) []capabilityIdentityRow {
	claimed := make(map[string]string, len(recorded))
	rows := make([]capabilityIdentityRow, 0, len(caps))
	for _, c := range caps {
		matchedBy := ""
		for _, spelling := range append([]string{c.CapabilityKey}, c.Aliases...) {
			if !recorded[spelling] {
				continue
			}
			if _, taken := claimed[spelling]; taken {
				continue
			}
			claimed[spelling] = c.CapabilityKey
			matchedBy = spelling
			break
		}
		rows = append(rows, capabilityIdentityRow{
			CapabilityKey: c.CapabilityKey,
			Aliases:       c.Aliases,
			MatchedBy:     matchedBy,
		})
	}
	return rows
}
