package main

// identity_test.go is acceptance criteria 2 and 3 for this task: unit tests
// (independent of BuildGatesReport's full plumbing) for identity.go's alias
// matching and normalized-fingerprint resolution.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/stretchr/testify/require"
)

// TestCapabilityIsMapped_AliasMatching is acceptance criterion 2: a
// ground-truth capability counts as mapped when the recorded key equals its
// capability_key OR any entry of its aliases.
func TestCapabilityIsMapped_AliasMatching(t *testing.T) {
	c := groundTruthCapability{
		CapabilityKey: "web:auth:logout",
		Aliases:       []string{"web:POST /api/auth/logout:account-logout", "web:auth:signout"},
	}

	t.Run("matches its own capability_key", func(t *testing.T) {
		recorded := map[string]bool{"web:auth:logout": true}
		matchedBy, ok := capabilityIsMapped(recorded, c)
		require.True(t, ok)
		require.Equal(t, "web:auth:logout", matchedBy)
	})

	t.Run("matches any alias entry", func(t *testing.T) {
		recorded := map[string]bool{"web:POST /api/auth/logout:account-logout": true}
		matchedBy, ok := capabilityIsMapped(recorded, c)
		require.True(t, ok)
		require.Equal(t, "web:POST /api/auth/logout:account-logout", matchedBy)

		recorded2 := map[string]bool{"web:auth:signout": true}
		matchedBy2, ok2 := capabilityIsMapped(recorded2, c)
		require.True(t, ok2)
		require.Equal(t, "web:auth:signout", matchedBy2)
	})
}

// TestCapabilityIsMapped_UnrelatedKeyStillMisses is acceptance criterion 2:
// a recorded set containing some other, unrelated key must not make an
// unmatched capability count as mapped.
func TestCapabilityIsMapped_UnrelatedKeyStillMisses(t *testing.T) {
	c := groundTruthCapability{
		CapabilityKey: "web:auth:logout",
		Aliases:       []string{"web:POST /api/auth/logout:account-logout"},
	}
	recorded := map[string]bool{
		"web:notes:create":        true,
		"api:health:health-check": true,
	}
	matchedBy, ok := capabilityIsMapped(recorded, c)
	require.False(t, ok)
	require.Empty(t, matchedBy)
}

// TestCapabilityIsMapped_NoFuzzyFallback is acceptance criterion 2: matching
// is exact-string only — no lowercasing, no substring, no fuzzy comparison.
// A recorded key that differs only in case, or that contains/is contained by
// the real capability_key/alias as a substring, must not count as a match.
func TestCapabilityIsMapped_NoFuzzyFallback(t *testing.T) {
	c := groundTruthCapability{
		CapabilityKey: "web:auth:logout",
		Aliases:       []string{"web:POST /api/auth/logout:account-logout"},
	}

	t.Run("case mismatch does not match", func(t *testing.T) {
		recorded := map[string]bool{"WEB:AUTH:LOGOUT": true}
		_, ok := capabilityIsMapped(recorded, c)
		require.False(t, ok, "capabilityIsMapped must be exact-string, never case-insensitive")
	})

	t.Run("substring of an alias does not match", func(t *testing.T) {
		recorded := map[string]bool{"POST /api/auth/logout:account-logout": true}
		_, ok := capabilityIsMapped(recorded, c)
		require.False(t, ok, "a substring of a real alias must not count as a match")
	})

	t.Run("superstring of the capability_key does not match", func(t *testing.T) {
		recorded := map[string]bool{"web:auth:logout-and-clear-session": true}
		_, ok := capabilityIsMapped(recorded, c)
		require.False(t, ok, "a key that merely contains the real capability_key as a substring must not count as a match")
	})
}

// TestNormalizeLocationValue_StripsLineSuffixAndParenthetical is acceptance
// criterion 3: normalizeLocationValue strips a trailing ":<line>" suffix and
// a trailing parenthetical from location.value.
func TestNormalizeLocationValue_StripsLineSuffixAndParenthetical(t *testing.T) {
	cases := []struct {
		name  string
		value string
		want  string
	}{
		{
			name:  "bare line suffix",
			value: "internal/web/auth.go:12",
			want:  "internal/web/auth.go",
		},
		{
			name:  "trailing parenthetical containing a file:line",
			value: "POST /api/auth/logout (internal/web/auth.go:105)",
			want:  "POST /api/auth/logout",
		},
		{
			name:  "no line suffix or parenthetical is left untouched",
			value: "internal/web/auth.go",
			want:  "internal/web/auth.go",
		},
		{
			name:  "value with neither a line suffix nor a parenthetical",
			value: "GET /api/notes",
			want:  "GET /api/notes",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.want, normalizeLocationValue(tc.value))
		})
	}
}

// TestNormalizedFindingFingerprint_ResolvesAliasedCapabilityToSameIdentity is
// acceptance criterion 3: normalizedFindingFingerprint hashes a finding
// recorded under "web:auth:logout" and one recorded under
// "web:POST /api/auth/logout:account-logout" to the same value once both
// resolve to the same ground-truth capability — the exact shape this
// repository's own target-web fixtures have (run 1/2/5 vs. run 3).
func TestNormalizedFindingFingerprint_ResolvesAliasedCapabilityToSameIdentity(t *testing.T) {
	gtCaps := []groundTruthCapability{
		{
			CapabilityKey: "web:auth:logout",
			Aliases:       []string{"web:POST /api/auth/logout:account-logout"},
		},
	}
	resolver := buildIdentityResolver(gtCaps)

	// Same underlying defect, same location, reported under two different
	// spellings of the same ground-truth capability — exactly the shape
	// this repository's own target-web fixtures have (run 1/2/5 record the
	// logout capability as "web:auth:logout"; run 3 records the identical
	// defect against the same handler as
	// "web:POST /api/auth/logout:account-logout"). This isolates the
	// identity-resolution half of the fix; the location-normalization half
	// (line suffix/parenthetical stripping) is covered separately by
	// TestNormalizeLocationValue_StripsLineSuffixAndParenthetical and by
	// f1/f2 both carrying a "(...)"-wrapped file:line here too.
	f1 := models.Finding{
		CapabilityKey: "web:auth:logout",
		Dimension:     models.DimensionReliability,
		Location:      models.Location{Kind: models.LocationKindEndpoint, Value: "POST /api/auth/logout (internal/web/auth.go:105)"},
	}
	f2 := models.Finding{
		CapabilityKey: "web:POST /api/auth/logout:account-logout",
		Dimension:     models.DimensionReliability,
		Location:      models.Location{Kind: models.LocationKindEndpoint, Value: "POST /api/auth/logout (internal/web/auth.go:96)"},
	}

	fp1 := fpOne(resolver, nil, f1)
	fp2 := fpOne(resolver, nil, f2)
	require.Equal(t, fp1, fp2, "both findings resolve to the same ground-truth capability and the same normalized location (the differing line number inside each trailing parenthetical is stripped), so their normalized fingerprints must match even though the raw capability_key and location.value strings differ")

	// The raw fingerprint (findingFingerprint, unchanged by this task) must
	// NOT collapse these two — that's the whole bug this task fixes: the
	// normalized fingerprint is a second, additional measurement, not a
	// replacement.
	require.NotEqual(t, findingFingerprint(f1), findingFingerprint(f2),
		"the raw, identity-sensitive fingerprint must still distinguish these two recordings")
}

// TestNormalizedFindingFingerprint_UnrelatedCapabilityStaysDistinct proves
// normalizedFindingFingerprint doesn't collapse everything to one value: a
// finding against a genuinely different capability (absent from the
// resolver, e.g. a real capability ground truth doesn't know about) still
// fingerprints differently from web:auth:logout.
func TestNormalizedFindingFingerprint_UnrelatedCapabilityStaysDistinct(t *testing.T) {
	gtCaps := []groundTruthCapability{
		{CapabilityKey: "web:auth:logout", Aliases: []string{"web:POST /api/auth/logout:account-logout"}},
	}
	resolver := buildIdentityResolver(gtCaps)

	logout := models.Finding{
		CapabilityKey: "web:auth:logout",
		Dimension:     models.DimensionReliability,
		Location:      models.Location{Kind: models.LocationKindEndpoint, Value: "POST /api/auth/logout"},
	}
	unrelated := models.Finding{
		CapabilityKey: "web:notes:create-note",
		Dimension:     models.DimensionReliability,
		Location:      models.Location{Kind: models.LocationKindEndpoint, Value: "POST /api/notes"},
	}

	require.NotEqual(t, fpOne(resolver, nil, logout), fpOne(resolver, nil, unrelated))
}

// fpOne fingerprints one finding as if it were the only finding in its run.
//
// Defect resolution is run-scoped since #218 — each planted defect is claimed
// by at most one finding — and most tests below compare findings that came from
// DIFFERENT runs, which is the case NFR-14 actually measures, so resolving each
// on its own is the faithful stand-in. The run-scoped behaviour itself has its
// own tests further down.
func fpOne(resolver map[string]string, defects *defectResolver, f models.Finding) string {
	return normalizedFindingFingerprint(resolver, resolveRunDefects(defects, resolver, []models.Finding{f})[0], f)
}

// --- defect identity (ADR 0021) ----------------------------------------

// webNotesResolver is the capability half every defect test below shares: two
// real target-web capabilities, each reachable under an alias.
func webNotesResolver() map[string]string {
	return buildIdentityResolver([]groundTruthCapability{
		{CapabilityKey: "web:notes:create-note", Aliases: []string{"api:notes:create-note"}},
		{CapabilityKey: "web:notes:list-notes", Aliases: []string{"api:notes:list-notes"}},
	})
}

func webNotesFinding(capKey, findingType string, dim models.Dimension, location string) models.Finding {
	return models.Finding{
		CapabilityKey: capKey,
		Dimension:     dim,
		FindingType:   findingType,
		Location:      models.Location{Kind: models.LocationKindEndpoint, Value: location},
	}
}

// TestNormalizedFindingFingerprint_ResolvesRenamedDefectToSameIdentity is the
// core of ADR 0021. Five repeat runs described this repository's own
// empty-title panic five different ways — different free-text finding_type,
// different capability surface, and (because one run cited the source file and
// another the endpoint) a different location entirely. Every one of them is
// the same planted defect, so every one must fingerprint the same.
func TestNormalizedFindingFingerprint_ResolvesRenamedDefectToSameIdentity(t *testing.T) {
	resolver := webNotesResolver()
	defects, err := buildDefectResolver(resolver, []groundTruthPlantedDefect{{
		CapabilityKey: "web:notes:create-note",
		DefectKey:     "web-create-note-empty-title-500",
		Aliases: []string{
			"create-note-empty-title-panic", "internal-server-error-empty-title",
			"unhandled-empty-input", "create-note-500-empty", "panic-on-empty",
		},
	}})
	require.NoError(t, err)

	// Verbatim from the five committed target-web fixtures, including the
	// dimension and location drift between them.
	runs := []models.Finding{
		webNotesFinding("web:notes:create-note", "create-note-empty-title-panic", models.DimensionReliability, "internal/web/store.go:194"),
		webNotesFinding("api:notes:create-note", "internal-server-error-empty-title", models.DimensionReliability, "POST /api/notes"),
		webNotesFinding("web:notes:create-note", "unhandled-empty-input", models.DimensionFunctional, "POST /api/notes"),
		webNotesFinding("api:notes:create-note", "create-note-500-empty", models.DimensionReliability, "POST /api/notes"),
		webNotesFinding("api:notes:create-note", "panic-on-empty", models.DimensionReliability, "POST /api/notes"),
	}

	want := fpOne(resolver, defects, runs[0])
	for i, f := range runs[1:] {
		require.Equal(t, want, fpOne(resolver, defects, f),
			"run %d describes the same planted defect and must fingerprint the same, despite finding_type %q, dimension %q and location %q",
			i+2, f.FindingType, f.Dimension, f.Location.Value)
	}

	// The raw fingerprint must still tell all five apart — the normalized
	// figure is a second measurement, never a replacement for it.
	rawSeen := map[string]bool{}
	for _, f := range runs {
		rawSeen[findingFingerprint(f)] = true
	}
	require.Len(t, rawSeen, len(runs), "the raw, identity-sensitive fingerprint must still distinguish all five recordings")
}

// TestBuildDefectResolver_RejectsAnAliasClaimedByTwoDefects pins the one
// failure mode this measurement must not have. Merging two distinct defects
// into one identity would report the runs as agreeing more than they do, so a
// duplicated alias has to stop the report rather than resolve last-wins the
// way the capability table does.
func TestBuildDefectResolver_RejectsAnAliasClaimedByTwoDefects(t *testing.T) {
	_, err := buildDefectResolver(webNotesResolver(), []groundTruthPlantedDefect{
		{CapabilityKey: "web:notes:create-note", DefectKey: "web-create-note-empty-title-500", Aliases: []string{"panic-on-input"}},
		{CapabilityKey: "web:notes:create-note", DefectKey: "web-create-note-unicode-500", Aliases: []string{"panic-on-input"}},
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "panic-on-input")
	require.Contains(t, err.Error(), "web-create-note-empty-title-500")
	require.Contains(t, err.Error(), "web-create-note-unicode-500")
}

// TestBuildDefectResolver_SameFindingTypeOnDifferentCapabilitiesStaysDistinct
// is why the resolver key carries the capability at all. target-cli's own
// fixtures use "ignored-argument" for two genuinely different planted defects
// — the ignored --sort on `list` and the ignored --json on `export`. Keyed on
// finding_type alone that is a collision; keyed on the pair it is two
// entries, and the two defects keep separate identities.
func TestBuildDefectResolver_SameFindingTypeOnDifferentCapabilitiesStaysDistinct(t *testing.T) {
	resolver := buildIdentityResolver([]groundTruthCapability{
		{CapabilityKey: "cli:list:list-tasks", Aliases: []string{"cli:tasks:list-tasks"}},
		{CapabilityKey: "cli:export:export-tasks", Aliases: []string{"cli:tasks:export-tasks"}},
	})
	defects, err := buildDefectResolver(resolver, []groundTruthPlantedDefect{
		{CapabilityKey: "cli:list:list-tasks", DefectKey: "cli-list-ignores-sort", Aliases: []string{"ignored-argument"}},
		{CapabilityKey: "cli:export:export-tasks", DefectKey: "cli-export-ignores-json", Aliases: []string{"ignored-argument"}},
	})
	require.NoError(t, err, "the same finding_type on two different capabilities is not a collision")

	// Both arrive under run-1's "cli:tasks:*" spelling, so this also proves
	// the defect table's capability_key is resolved through the capability
	// aliases before matching.
	list := models.Finding{CapabilityKey: "cli:tasks:list-tasks", FindingType: "ignored-argument", Dimension: models.DimensionFunctional}
	export := models.Finding{CapabilityKey: "cli:tasks:export-tasks", FindingType: "ignored-argument", Dimension: models.DimensionFunctional}

	require.NotEqual(t,
		fpOne(resolver, defects, list),
		fpOne(resolver, defects, export),
		"two different planted defects that happen to share a finding_type must not collapse to one identity")
}

// TestNormalizedFindingFingerprint_UnplantedFindingKeepsLocationIdentity
// covers the fallback branch: a finding no planted defect names is not
// discarded and does not become some catch-all bucket — it keeps the
// (capability, dimension, normalized location) identity this measurement used
// before, so two runs that found the same unplanted thing in the same place
// still agree, and two that found different things still differ.
func TestNormalizedFindingFingerprint_UnplantedFindingKeepsLocationIdentity(t *testing.T) {
	resolver := webNotesResolver()
	defects, err := buildDefectResolver(resolver, []groundTruthPlantedDefect{{
		CapabilityKey: "web:notes:create-note",
		DefectKey:     "web-create-note-empty-title-500",
		Aliases:       []string{"panic-on-empty"},
	}})
	require.NoError(t, err)

	// Same unplanted finding, two runs, one citing a line number.
	a := webNotesFinding("web:notes:list-notes", "surprise-behaviour", models.DimensionFunctional, "GET /api/notes (internal/web/notes.go:88)")
	b := webNotesFinding("api:notes:list-notes", "unexpected-shape", models.DimensionFunctional, "GET /api/notes")
	require.Equal(t, fpOne(resolver, defects, a), fpOne(resolver, defects, b))

	// A different unplanted finding on the same capability still differs.
	c := webNotesFinding("web:notes:list-notes", "surprise-behaviour", models.DimensionReliability, "GET /api/notes")
	require.NotEqual(t, fpOne(resolver, defects, a), fpOne(resolver, defects, c))

	// A lone finding on a capability that carries exactly one planted defect
	// DOES resolve to it, whatever it called itself. That is the whole of
	// #218: a run that named the defect nothing the alias table knows — or,
	// as a whole corpus generation did, named it nothing at all — still found
	// it, and the previous scheme reported that run as having found nothing.
	named := webNotesFinding("web:notes:create-note", "panic-on-empty", models.DimensionReliability, "POST /api/notes")
	unnamed := webNotesFinding("web:notes:create-note", "", models.DimensionFunctional, "internal/web/store.go:194")
	require.Equal(t, fpOne(resolver, defects, named), fpOne(resolver, defects, unnamed),
		"the same planted defect, described by two runs that agreed on nothing but the capability")

	// The two branches are still namespaced apart, so a resolved defect can
	// never collide with a fallback identity. Checked on a capability ground
	// truth plants nothing on, which is the only place a fallback now lives.
	require.NotEqual(t, fpOne(resolver, defects, named), fpOne(resolver, defects, a))
}

// TestGroundTruthDefectTablesAreCompleteAndUnambiguous guards the committed
// corpus itself rather than the algorithm. Every planted defect in every
// reference archetype must carry a defect_key — one without it silently drops
// out of NFR-14's identity resolution and back into the fallback, lowering the
// figure for a reason no reader could see — and every archetype's table must
// build without an alias collision.
func TestGroundTruthDefectTablesAreCompleteAndUnambiguous(t *testing.T) {
	root, err := repoRoot()
	require.NoError(t, err)
	for _, archetype := range referenceArchetypes {
		t.Run(archetype, func(t *testing.T) {
			caps, capsErr := loadGroundTruthCapabilities(root, archetype)
			require.NoError(t, capsErr)
			defects, defectsErr := loadGroundTruthPlantedDefects(root, archetype)
			require.NoError(t, defectsErr)
			require.NotEmpty(t, defects, "every reference archetype plants defects")

			seen := map[string]bool{}
			for _, d := range defects {
				require.NotEmpty(t, d.DefectKey, "planted defect on %s has no defect_key", d.CapabilityKey)
				require.False(t, seen[d.DefectKey], "defect_key %q is used twice", d.DefectKey)
				seen[d.DefectKey] = true
			}

			_, resolverErr := buildDefectResolver(buildIdentityResolver(caps), defects)
			require.NoError(t, resolverErr)
		})
	}
}

// TestMatchGroundTruth_NoDoubleCredit is the regression test for the defect
// #188 names: before matchGroundTruth existed, recall was computed one
// capability at a time, so a single recorded key could satisfy two different
// ground-truth entries and be counted twice. samples/ground-truth/
// target-web.json really did list "web:profile:view-update" as an alias of
// both web:profile:view-profile and web:profile:update-profile.
func TestMatchGroundTruth_NoDoubleCredit(t *testing.T) {
	caps := []groundTruthCapability{
		{CapabilityKey: "web:profile:view-profile", Aliases: []string{"web:profile:view-update"}},
		{CapabilityKey: "web:profile:update-profile", Aliases: []string{"web:profile:view-update"}},
	}

	t.Run("one recorded key maps exactly one capability", func(t *testing.T) {
		rows := matchGroundTruth(map[string]bool{"web:profile:view-update": true}, caps)
		require.Len(t, rows, 2)
		require.Equal(t, "web:profile:view-update", rows[0].MatchedBy,
			"the first capability in file order claims the shared spelling")
		require.Empty(t, rows[1].MatchedBy,
			"the second must be a miss, not a second credit for the same discovery")
	})

	t.Run("a capability with its own key still matches after another claims its alias", func(t *testing.T) {
		rows := matchGroundTruth(map[string]bool{
			"web:profile:view-update":    true,
			"web:profile:update-profile": true,
		}, caps)
		require.Equal(t, "web:profile:view-update", rows[0].MatchedBy)
		require.Equal(t, "web:profile:update-profile", rows[1].MatchedBy,
			"a claimed alias must not mask a capability's own distinct spelling")
	})

	t.Run("distinct spellings map independently", func(t *testing.T) {
		rows := matchGroundTruth(map[string]bool{
			"web:profile:view-profile":   true,
			"web:profile:update-profile": true,
		}, caps)
		require.Equal(t, "web:profile:view-profile", rows[0].MatchedBy)
		require.Equal(t, "web:profile:update-profile", rows[1].MatchedBy)
	})
}

// TestGroundTruthSpellingsAreUnique enforces the property matchGroundTruth's
// greedy first-fit relies on to be exact: within one archetype, no string
// identifies two capabilities. matchGroundTruth degrades safely when this
// fails (the later capability takes a miss), but a shared spelling is a
// ground-truth authoring bug, and it should be caught here rather than read
// off a recall figure that quietly dropped a capability.
func TestGroundTruthSpellingsAreUnique(t *testing.T) {
	root, err := repoRoot()
	require.NoError(t, err)
	for _, archetype := range referenceArchetypes {
		t.Run(archetype, func(t *testing.T) {
			caps, err := loadGroundTruthCapabilities(root, archetype)
			require.NoError(t, err)
			owner := map[string]string{}
			for _, c := range caps {
				for _, spelling := range append([]string{c.CapabilityKey}, c.Aliases...) {
					if prior, taken := owner[spelling]; taken {
						t.Fatalf("spelling %q identifies both %q and %q — one discovery would be "+
							"credited to whichever comes first and silently denied to the other",
							spelling, prior, c.CapabilityKey)
					}
					owner[spelling] = c.CapabilityKey
				}
			}
		})
	}
}

// TestGroundTruthCapabilitiesAreOneFeaturePerSurface is ADR 0032's rule
// applied to the reference maps themselves: a capability_key's surface
// segment must equal the entry's own surface field. target-web's map used to
// declare every entry surface "web", including GET /healthz and GET
// /api/dev/outbox, which have no web UI at all — which left NFR-15's
// denominator blind to the exact axis repeat captures disagreed on.
func TestGroundTruthCapabilitiesAreOneFeaturePerSurface(t *testing.T) {
	root, err := repoRoot()
	require.NoError(t, err)
	for _, archetype := range referenceArchetypes {
		t.Run(archetype, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(root, "samples", "ground-truth", archetype+".json"))
			require.NoError(t, err)
			var gt models.CapabilityMap
			require.NoError(t, json.Unmarshal(raw, &gt))
			for _, c := range gt.Capabilities {
				prefix, _, found := strings.Cut(c.CapabilityKey, ":")
				require.True(t, found, "capability_key %q has no surface segment", c.CapabilityKey)
				require.Equal(t, string(c.Surface), prefix,
					"capability_key %q declares surface %q", c.CapabilityKey, c.Surface)
			}
		})
	}
}

// TestDefectCapabilityScope_IsSurfaceInsensitive covers the other half of
// #188: a capability is one feature on one surface, but a defect in a shared
// handler is one defect reachable from several. Keying defect identity on the
// full capability_key made NFR-14 fall 0.61 to 0.24 when target-web's planted
// defects moved to their api: capabilities, with no change in what any run
// detected.
func TestDefectCapabilityScope_IsSurfaceInsensitive(t *testing.T) {
	require.Equal(t, "notes:list-notes", defectCapabilityScope("api:notes:list-notes"))
	require.Equal(t, "notes:list-notes", defectCapabilityScope("web:notes:list-notes"))
	require.Equal(t, "bare-key", defectCapabilityScope("bare-key"),
		"a key with no surface segment is returned unchanged")

	defects := []groundTruthPlantedDefect{{
		CapabilityKey: "api:notes:list-notes",
		DefectKey:     "web-pagination-drops-last",
		Aliases:       []string{"pagination-off-by-one"},
	}}
	resolver, err := buildDefectResolver(map[string]string{}, defects)
	require.NoError(t, err)

	for _, filedUnder := range []string{"api:notes:list-notes", "web:notes:list-notes"} {
		assigned := resolveRunDefects(resolver, map[string]string{},
			[]models.Finding{{CapabilityKey: filedUnder, FindingType: "pagination-off-by-one"}})
		require.Equal(t, "web-pagination-drops-last", assigned[0],
			"a finding filed under %s must resolve to the same defect", filedUnder)
	}
}

// --- #218: a defect is identified by its capability ----------------------

// corpusRunFindings is every committed live handoff for one archetype's two
// fixture families, in a stable order, so the tests below measure the real
// corpus rather than a hand-built stand-in for it. The claims they check are
// published as prose in the generated m0-gates document, and a claim about the
// corpus has to be checked against the corpus.
func corpusRunFindings(t *testing.T, root, archetype string) [][]models.Finding {
	t.Helper()
	var runs [][]models.Finding
	for _, family := range []string{archetype, archetype + "-post-rule"} {
		base := filepath.Join(root, "runner", "fixtures", "pipeline", family)
		paths, err := filepath.Glob(filepath.Join(base, "run-*", "handoff.json"))
		require.NoError(t, err)
		sort.Strings(paths)
		if _, err := os.Stat(filepath.Join(base, "handoff.json")); err == nil {
			paths = append([]string{filepath.Join(base, "handoff.json")}, paths...)
		}
		for _, path := range paths {
			raw, err := os.ReadFile(path) // #nosec G304 -- committed fixture tree
			require.NoError(t, err)
			var handoff pipelineHandoff
			require.NoError(t, json.Unmarshal(raw, &handoff), "parsing %s", path)
			runs = append(runs, handoff.Findings)
		}
	}
	require.NotEmpty(t, runs, "no committed handoffs found for %s", archetype)
	return runs
}

// corpusResolvers builds one archetype's capability and defect resolvers from
// its committed ground truth.
func corpusResolvers(t *testing.T, root, archetype string) (map[string]string, []groundTruthPlantedDefect, *defectResolver) {
	t.Helper()
	caps, err := loadGroundTruthCapabilities(root, archetype)
	require.NoError(t, err)
	capabilities := buildIdentityResolver(caps)
	planted, err := loadGroundTruthPlantedDefects(root, archetype)
	require.NoError(t, err)
	defects, err := buildDefectResolver(capabilities, planted)
	require.NoError(t, err)
	return capabilities, planted, defects
}

// TestStructuralResolutionNeverContradictsTheAliasTable is the property that
// makes #218 safe to adopt, and it is asserted here because the generated
// m0-gates document publishes it as a number a reader is asked to trust.
//
// Wherever both schemes resolve a finding, they must resolve it to the SAME
// planted defect. The structural key is therefore not a different opinion
// about the corpus from the hand-authored one — it is the same opinion,
// reaching the findings the table could not see. If this ever fails, the two
// schemes disagree about what a run found and the side-by-side comparison in
// the document is no longer comparing like with like.
func TestStructuralResolutionNeverContradictsTheAliasTable(t *testing.T) {
	root, err := repoRoot()
	require.NoError(t, err)

	agreements := 0
	for _, archetype := range referenceArchetypes {
		capabilities, planted, defects := corpusResolvers(t, root, archetype)
		aliasOnly := buildAliasOnlyResolver(capabilities, planted)
		for _, findings := range corpusRunFindings(t, root, archetype) {
			assigned := resolveRunDefects(defects, capabilities, findings)
			for i, f := range findings {
				previous, ok := resolveDefectByAliasOnly(aliasOnly, resolveIdentity(capabilities, f.CapabilityKey), f)
				if !ok || assigned[i] == "" {
					continue
				}
				require.Equal(t, previous, assigned[i],
					"%s: finding %q (finding_type %q) resolves to %q structurally and %q by alias — the two schemes disagree about what this run found",
					archetype, f.Title, f.FindingType, assigned[i], previous)
				agreements++
			}
		}
	}
	// A guard against the test passing because it compared nothing: if the
	// corpus is re-recorded down to no overlap at all, this is no longer
	// evidence and should not read as if it were.
	require.Greater(t, agreements, 50,
		"too few findings resolve under both schemes for this to be evidence of anything")
}

// TestAliasesCreateResolutionsOnlyWhereACapabilityIsAmbiguous pins the exact,
// reduced job the observed alias table still has after #218 — and the exact
// place where it still does more than that.
//
// Strip every finding_type alias from ground truth and re-resolve the whole
// committed corpus. On a capability carrying ONE planted defect the aliases can
// only decide WHICH of several findings is that defect, so no run's count may
// move: target-api and target-cli have no ambiguous capability and must come
// out identical. On a capability carrying TWO, the structural key genuinely
// cannot choose, so the aliases are the only thing that can resolve them and
// stripping them really does cost resolutions — target-web's notes:create-note
// is the only such capability in the corpus, and the loss is bounded by the two
// defects sitting on it.
//
// The bound is the point. Before #218 the observed table was load-bearing for
// every defect in every archetype; it is now load-bearing for two defects on
// one capability, and this test is what stops that scope creeping back.
func TestAliasesCreateResolutionsOnlyWhereACapabilityIsAmbiguous(t *testing.T) {
	root, err := repoRoot()
	require.NoError(t, err)

	for _, archetype := range referenceArchetypes {
		capabilities, planted, defects := corpusResolvers(t, root, archetype)

		// How many defects sit on a capability shared with another defect —
		// the most that stripping the aliases may cost any single run.
		perCapability := map[string]int{}
		for _, d := range planted {
			perCapability[defectCapabilityScope(resolveIdentity(capabilities, d.CapabilityKey))]++
		}
		ambiguous := 0
		for _, n := range perCapability {
			if n > 1 {
				ambiguous += n
			}
		}

		stripped := make([]groundTruthPlantedDefect, len(planted))
		for i, d := range planted {
			stripped[i] = groundTruthPlantedDefect{CapabilityKey: d.CapabilityKey, DefectKey: d.DefectKey}
		}
		blind, err := buildDefectResolver(capabilities, stripped)
		require.NoError(t, err)

		for run, findings := range corpusRunFindings(t, root, archetype) {
			with := countResolved(resolveRunDefects(defects, capabilities, findings))
			without := countResolved(resolveRunDefects(blind, capabilities, findings))
			require.LessOrEqual(t, with-without, ambiguous,
				"%s run %d: removing every observed alias cost %d resolutions, but only %d defects sit on an ambiguous capability — the aliases are creating resolutions somewhere they cannot be needed",
				archetype, run+1, with-without, ambiguous)
			require.GreaterOrEqual(t, with, without,
				"%s run %d: removing information from ground truth resolved MORE defects, which means resolution is not monotonic in what ground truth declares",
				archetype, run+1)
			if ambiguous == 0 {
				require.Equal(t, with, without,
					"%s run %d: no capability here carries two defects, so the aliases have nothing to disambiguate and must not change the count",
					archetype, run+1)
			}
		}
	}
}

// countResolved is how many DISTINCT planted defects an assignment credits.
func countResolved(assigned []string) int {
	seen := map[string]bool{}
	for _, key := range assigned {
		if key != "" {
			seen[key] = true
		}
	}
	return len(seen)
}

// TestResolveRunDefects_EachPlantedDefectIsClaimedOnce is the over-merge guard,
// and it is drawn from a case the corpus really contains.
//
// target-api's run 5 reports the planted inconsistent-error-envelope defect on
// create-customer AND a genuinely different missing-email-validation problem on
// the same capability. scripts/ground-truth/derive-target-api.py already
// refuses to alias the second, in those words: "aliasing it would credit the
// run with a defect it did not find". Resolving each finding independently
// would do exactly that, and would also erase the second finding from the run's
// fingerprint set — reporting the runs as agreeing more than they do, which is
// the one thing this measurement must never do.
func TestResolveRunDefects_EachPlantedDefectIsClaimedOnce(t *testing.T) {
	resolver := buildIdentityResolver([]groundTruthCapability{
		{CapabilityKey: "api:customers:create-customer"},
	})
	defects, err := buildDefectResolver(resolver, []groundTruthPlantedDefect{{
		CapabilityKey: "api:customers:create-customer",
		DefectKey:     "api-customer-error-envelope",
		Aliases:       []string{"inconsistent-error-envelope"},
	}})
	require.NoError(t, err)

	// Verbatim shape from target-api/run-5, unplanted finding first — which is
	// the order that makes a first-wins rule get it wrong.
	findings := []models.Finding{
		{CapabilityKey: "api:customers:create-customer", FindingType: "missing-email-validation", Dimension: models.DimensionFunctional},
		{CapabilityKey: "api:customers:create-customer", FindingType: "inconsistent-error-envelope", Dimension: models.DimensionReliability},
	}

	assigned := resolveRunDefects(defects, resolver, findings)

	require.Equal(t, "", assigned[0],
		"the run found a different problem here; crediting it with the planted defect invents a detection")
	require.Equal(t, "api-customer-error-envelope", assigned[1],
		"the alias claim must reach the finding that IS the planted defect, not merely the first one on its capability")
	require.NotEqual(t,
		normalizedFindingFingerprint(resolver, assigned[0], findings[0]),
		normalizedFindingFingerprint(resolver, assigned[1], findings[1]),
		"two genuinely different findings must not collapse into one identity")
}

// TestResolveRunDefects_DimensionIsNotPartOfDefectIdentity is the other half of
// #218, and target-cli is where it was measured.
//
// Ground truth files the ignored --sort flag under `documentation` — the docs
// promise a behaviour the code lacks. Every run that found it files it under
// `functional` — the flag does not work. Both readings are defensible, and
// requiring them to agree made this measurement report a taxonomy disagreement
// as a detection failure: it cost target-cli three of its four resolutions in
// every run of both corpus generations.
func TestResolveRunDefects_DimensionIsNotPartOfDefectIdentity(t *testing.T) {
	resolver := buildIdentityResolver([]groundTruthCapability{{CapabilityKey: "cli:list:list-tasks"}})
	defects, err := buildDefectResolver(resolver, []groundTruthPlantedDefect{{
		CapabilityKey: "cli:list:list-tasks",
		DefectKey:     "cli-list-ignores-sort",
	}})
	require.NoError(t, err)

	for _, dimension := range []models.Dimension{models.DimensionDocumentation, models.DimensionFunctional, models.DimensionReliability} {
		assigned := resolveRunDefects(defects, resolver,
			[]models.Finding{{CapabilityKey: "cli:list:list-tasks", FindingType: "flag-ignored", Dimension: dimension}})
		require.Equal(t, "cli-list-ignores-sort", assigned[0],
			"a run that filed this defect under %q found the same defect ground truth planted", dimension)
	}
}

// TestResolveRunDefects_AmbiguousCapabilityIsNotGuessedAt covers the one place
// the structural key genuinely cannot decide: target-web's notes:create-note
// carries two distinct planted reliability defects, an empty-title panic and a
// Unicode-body panic.
//
// A finding naming neither must resolve to NEITHER. Assigning it the first
// unclaimed defect would let a run that found only the Unicode panic and a run
// that found only the empty-title panic fingerprint identically and be reported
// as agreeing. ADR 0021 recorded that inventing agreement is the failure this
// measurement must not have; under-merging understates stability, over-merging
// fabricates it, and this takes the first.
func TestResolveRunDefects_AmbiguousCapabilityIsNotGuessedAt(t *testing.T) {
	resolver := webNotesResolver()
	defects, err := buildDefectResolver(resolver, []groundTruthPlantedDefect{
		{CapabilityKey: "web:notes:create-note", DefectKey: "web-create-note-empty-title-500", Aliases: []string{"panic-on-empty"}},
		{CapabilityKey: "web:notes:create-note", DefectKey: "web-create-note-unicode-500", Aliases: []string{"panic-on-unicode"}},
	})
	require.NoError(t, err)

	unnamed := resolveRunDefects(defects, resolver,
		[]models.Finding{{CapabilityKey: "web:notes:create-note", FindingType: "some-500", Dimension: models.DimensionReliability}})
	require.Equal(t, "", unnamed[0],
		"two defects share this capability and the finding names neither; guessing would report two runs that found different defects as having agreed")

	// Named, both of them, in the order the fixtures record them: the tiebreak
	// still works, and each defect is claimed exactly once.
	named := resolveRunDefects(defects, resolver, []models.Finding{
		{CapabilityKey: "api:notes:create-note", FindingType: "panic-on-unicode", Dimension: models.DimensionReliability},
		{CapabilityKey: "web:notes:create-note", FindingType: "panic-on-empty", Dimension: models.DimensionFunctional},
	})
	require.Equal(t, []string{"web-create-note-unicode-500", "web-create-note-empty-title-500"}, named,
		"the alias tiebreak must survive #218 on the one capability that needs it")
}
