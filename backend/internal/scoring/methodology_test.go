package scoring_test

// FR-6.5's Methodology & Limitations section (gap register #186). The
// acceptance criteria this file pins:
//
//   AC1: the section is on every Report, including one whose score is
//        withheld — the run a reader most needs it on.
//   AC2: it names every dimension the run did not evaluate, individually,
//        and cannot serialise if it loses one.
//   AC3: coverage and recall state their own numerator and denominator,
//        separately, and those denominators are not the same set.
//   AC4: it is structurally un-strippable — non-pointer, no omitempty, and
//        present in the export path's bytes.

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// --- AC1 ---------------------------------------------------------------

func TestMethodology_PresentOnEveryReportIncludingWithheld(t *testing.T) {
	scenarios := map[string]scoring.Input{
		"no_findings":           noFindingsInput(),
		"all_critical_findings": allCriticalFindingsInput(),
		"mixed_severities":      mixedSeveritiesInput(),
		"all_blocked":           allBlockedInput(),
		"soft_removed":          softRemovedInput(),
	}

	for name, in := range scenarios {
		t.Run(name, func(t *testing.T) {
			report, err := scoring.Score(in)
			require.NoError(t, err)

			raw, err := json.Marshal(report)
			require.NoError(t, err)

			var wire map[string]json.RawMessage
			require.NoError(t, json.Unmarshal(raw, &wire))

			block, ok := wire["methodology"]
			require.True(t, ok, "every serialised Report must carry a methodology block — including %s, whose score is %v", name, report.ProductScore)

			var section map[string]json.RawMessage
			require.NoError(t, json.Unmarshal(block, &section))
			for _, key := range []string{"dimensions_evaluated", "dimensions_not_evaluated", "coverage", "recall", "finding_provenance", "limitations"} {
				require.Contains(t, section, key, "methodology must always carry %s, so a consumer never has to distinguish a missing key from an empty answer", key)
			}
		})
	}
}

// The withheld case specifically: a run that scored nothing still has to say
// what it did not measure. This is the run the section exists for — the one
// where a reader could otherwise conclude nothing was wrong.
func TestMethodology_WithheldScoreStillNamesAllSevenDimensions(t *testing.T) {
	report, err := scoring.Score(allBlockedInput())
	require.NoError(t, err)
	require.Nil(t, report.ProductScore, "allBlockedInput is the withheld-score fixture")

	require.Empty(t, report.Methodology.DimensionsEvaluated)
	require.Len(t, report.Methodology.DimensionsNotEvaluated, 7,
		"a run that measured nothing must name all seven dimensions as unmeasured, not report an empty list")
	require.InDelta(t, 100.0, report.Methodology.UnevaluatedWeightPercent, 0.01)

	require.Contains(t, limitationIDs(report), "score_withheld")
}

// --- AC2 ---------------------------------------------------------------

func TestMethodology_NamesTheDimensionsItDidNotEvaluate(t *testing.T) {
	// mixedSeveritiesInput scores functional and reliability only.
	report, err := scoring.Score(mixedSeveritiesInput())
	require.NoError(t, err)

	evaluated := dimensionKeys(report.Methodology.DimensionsEvaluated)
	unevaluated := dimensionKeys(report.Methodology.DimensionsNotEvaluated)

	require.ElementsMatch(t, []models.Dimension{
		models.DimensionFunctional,
		models.DimensionReliability,
	}, evaluated)
	require.ElementsMatch(t, []models.Dimension{
		models.DimensionUsability,
		models.DimensionDocumentation,
		models.DimensionVisual,
		models.DimensionPerformance,
		models.DimensionSecurity,
	}, unevaluated, "the five unevaluated dimensions must be named individually, never aggregated into a count")

	// DimensionRollups omits what it did not measure — correct for a rollup,
	// and the exact reason this section exists. If the two ever agree on
	// length, the section has stopped adding anything.
	require.Len(t, report.DimensionRollups, 2)
	require.Equal(t, 7, len(evaluated)+len(unevaluated))

	for _, d := range report.Methodology.DimensionsNotEvaluated {
		require.Zero(t, d.SampleSize, "%s is listed as unevaluated but claims a sample", d.Dimension)
		require.NotEmpty(t, d.Label, "%s must carry a human label so a consumer without the D1-D7 table can render it", d.Dimension)
	}

	require.Contains(t, limitationIDs(report), "dimensions_not_evaluated")
}

func TestMethodology_MarshalRefusesToLoseADimension(t *testing.T) {
	report, err := scoring.Score(mixedSeveritiesInput())
	require.NoError(t, err)

	t.Run("dropped", func(t *testing.T) {
		broken := report
		broken.Methodology.DimensionsNotEvaluated = broken.Methodology.DimensionsNotEvaluated[1:]
		_, err := json.Marshal(broken)
		require.Error(t, err, "a Methodology missing a dimension must fail to serialise rather than ship a quieter report")
		require.Contains(t, err.Error(), "in none of dimensions_evaluated, dimensions_not_evaluated or dimensions_not_applicable")
	})

	t.Run("duplicated", func(t *testing.T) {
		broken := report
		broken.Methodology.DimensionsNotEvaluated = append(
			append([]scoring.MethodologyDimension{}, broken.Methodology.DimensionsNotEvaluated...),
			broken.Methodology.DimensionsEvaluated[0],
		)
		_, err := json.Marshal(broken)
		require.Error(t, err, "a dimension counted as both evaluated and not evaluated is a contradiction, not a rounding error")
		require.Contains(t, err.Error(), "both evaluated and not evaluated")
	})
}

// --- AC3 ---------------------------------------------------------------

func TestMethodology_CoverageAndRecallStateSeparateDenominators(t *testing.T) {
	in := mixedSeveritiesInput()
	// Two capabilities, one comprehension miss: coverage divides by
	// capabilities, recall divides by discovered entry points. The counts
	// differ, which is the whole point of stating them apart.
	report, err := scoring.Score(in)
	require.NoError(t, err)

	cov := report.Methodology.Coverage
	rec := report.Methodology.Recall

	require.Equal(t, report.CoveragePercent, cov.Percent)
	require.Equal(t, report.RecallEstimatePercent, rec.Percent)

	require.Equal(t, 2, cov.Denominator, "coverage divides by capabilities in scope")
	require.Equal(t, 3, rec.Denominator, "recall divides by discovered entry points: 2 matched + 1 miss")
	require.NotEqual(t, cov.Denominator, rec.Denominator,
		"if these two ever share a denominator the section has stopped distinguishing them, which is what §6.4.1 warns about")

	for _, basis := range []scoring.MeasurementBasis{cov, rec} {
		require.NotEmpty(t, basis.NumeratorLabel)
		require.NotEmpty(t, basis.DenominatorLabel)
		require.LessOrEqual(t, basis.Numerator, basis.Denominator)
	}
	require.NotEqual(t, cov.DenominatorLabel, rec.DenominatorLabel,
		"the two denominators count different things and must not be described identically")
}

// The coverage denominator includes blocked capabilities. Take them out and a
// run that reached nothing divides zero by zero and reports full coverage —
// so the label has to say so, and the arithmetic has to match the label.
func TestMethodology_CoverageDenominatorIncludesBlockedCapabilities(t *testing.T) {
	report, err := scoring.Score(allBlockedInput())
	require.NoError(t, err)

	cov := report.Methodology.Coverage
	require.Zero(t, cov.Numerator)
	require.Positive(t, cov.Denominator, "blocked capabilities stay in the denominator; otherwise 0/0 reads as complete")
	require.Zero(t, cov.Percent)
	require.Contains(t, cov.DenominatorLabel, "could not reach")
}

// --- FR-6.5's simulated-vs-reproduced split ----------------------------

func TestMethodology_SplitsSimulatedFindingsFromReproducedOnes(t *testing.T) {
	in := mixedSeveritiesInput()
	simulated := testFinding("web:login:sign-in", models.DimensionFunctional, models.SeverityLow)
	simulated.Source = models.FindingSourceSimulatedPersona
	in.Findings = append(in.Findings, simulated)

	report, err := scoring.Score(in)
	require.NoError(t, err)

	byBasis := map[scoring.FindingProvenanceBasis]int{}
	for _, row := range report.Methodology.FindingProvenance {
		byBasis[row.Basis] += row.Count
		require.Positive(t, row.Count, "a source with no findings must be omitted, not reported as zero")
	}
	require.Equal(t, 3, byBasis[scoring.ProvenanceBasisReproduced])
	require.Equal(t, 1, byBasis[scoring.ProvenanceBasisSimulated])

	require.Contains(t, limitationIDs(report), "simulated_findings")
}

func TestMethodology_UnconfirmedFindingsAreMarkedAsNeverScored(t *testing.T) {
	in := mixedSeveritiesInput()
	unconfirmed := testFinding("web:login:sign-in", models.DimensionReliability, models.SeverityHigh)
	unconfirmed.Source = models.FindingSourceUnconfirmed
	in.Findings = append(in.Findings, unconfirmed)

	report, err := scoring.Score(in)
	require.NoError(t, err)

	var row *scoring.FindingProvenanceCount
	for i := range report.Methodology.FindingProvenance {
		if report.Methodology.FindingProvenance[i].Source == models.FindingSourceUnconfirmed {
			row = &report.Methodology.FindingProvenance[i]
		}
	}
	require.NotNil(t, row, "unconfirmed findings must appear in the provenance breakdown, not vanish from it")
	require.False(t, row.ScoredInto, "FR-3.3: unconfirmed findings never touch a score, and the report has to say so")
	require.Equal(t, 1, row.Count)
}

// --- Limitations are derived, not decorative ---------------------------

// The one limitation every report carries. A section that lists only
// run-specific caveats invites the reader to conclude the platform has none.
func TestMethodology_AlwaysStatesTheFindingSetStabilityLimit(t *testing.T) {
	for name, in := range map[string]scoring.Input{
		"scored":   noFindingsInput(),
		"withheld": allBlockedInput(),
	} {
		t.Run(name, func(t *testing.T) {
			report, err := scoring.Score(in)
			require.NoError(t, err)
			require.Contains(t, limitationIDs(report), "finding_set_stability")
			require.NotEmpty(t, report.Methodology.Limitations)
		})
	}
}

func TestMethodology_ScoreIntervalLimitationQuotesTheMeasuredSpread(t *testing.T) {
	report, err := scoring.Score(noFindingsInput())
	require.NoError(t, err)
	require.NotNil(t, report.ProductScoreInterval, "step@1's measured spread is outside NFR-9's target, so an interval is owed")

	var detail string
	for _, l := range report.Methodology.Limitations {
		if l.ID == "score_interval" {
			detail = l.Detail
		}
	}
	require.NotEmpty(t, detail, "a report published with an interval must say so in its limitations")
	require.Contains(t, detail, "11.89", "the limitation must quote the measured spread the interval was derived from, not a rounded restatement")
}

func TestMethodology_ReplayRunIsDisclosed(t *testing.T) {
	in := noFindingsInput()
	in.RunMode = models.RunModeReplay

	report, err := scoring.Score(in)
	require.NoError(t, err)
	require.Contains(t, limitationIDs(report), "replay_run",
		"a report built from a recorded fixture describes the fixture, and has to say which it was")
}

func TestMethodology_ScopeCeilingIsDisclosedAsALimitation(t *testing.T) {
	in := noFindingsInput()
	in.EffectiveConfig = &scoring.EffectiveConfig{
		ScopePreset:            "quick",
		CapabilitiesMapped:     40,
		CapabilitiesSelected:   6,
		CapabilitiesOutOfScope: 34,
	}

	report, err := scoring.Score(in)
	require.NoError(t, err)

	var detail string
	for _, l := range report.Methodology.Limitations {
		if l.ID == "scope_limited" {
			detail = l.Detail
		}
	}
	require.NotEmpty(t, detail, "a Quick pass read as a full assessment is exactly the overstatement FR-8.1 stamps the config to prevent")
	require.Contains(t, detail, "quick")
	require.Contains(t, detail, "6 of 40")
	require.Contains(t, detail, "blocked rather than as passing")
}

// A dimension with no entry in the label table degrades to its wire value
// rather than to an empty string — a blank row in a disclosure section is
// worse than an ugly one.
func TestDimensionLabel_FallsBackToTheWireValue(t *testing.T) {
	require.Equal(t, "D7 · Security", scoring.DimensionLabel(models.DimensionSecurity))
	require.Equal(t, "not-a-dimension", scoring.DimensionLabel(models.Dimension("not-a-dimension")))
}

func TestMethodology_LimitationsHaveStableIdsAndReadableProse(t *testing.T) {
	report, err := scoring.Score(mixedSeveritiesInput())
	require.NoError(t, err)

	seen := map[string]bool{}
	for _, l := range report.Methodology.Limitations {
		require.NotEmpty(t, l.ID)
		require.False(t, seen[l.ID], "duplicate limitation id %q", l.ID)
		seen[l.ID] = true
		require.Equal(t, strings.ToLower(l.ID), l.ID, "ids are machine keys, so a consumer can suppress or test one without matching prose")
		require.NotEmpty(t, l.Title)
		require.NotEmpty(t, l.Detail)
		require.NotEqual(t, l.Title, l.Detail, "%s: Detail must add something the Title did not say", l.ID)
	}
}

// --- AC4 ---------------------------------------------------------------

func TestMethodology_FieldIsNonPointerAndNotOmittable(t *testing.T) {
	field, ok := reflect.TypeOf(scoring.Report{}).FieldByName("Methodology")
	require.True(t, ok, "Report must declare a Methodology field")
	require.NotEqual(t, reflect.Pointer, field.Type.Kind(),
		"Methodology must be a value, not a pointer — a nil pointer drops the disclosure from a marshalled Report")
	require.NotContains(t, field.Tag.Get("json"), "omitempty",
		"methodology must not carry omitempty; an empty disclosure is still a disclosure")
}

// --- helpers -----------------------------------------------------------

func dimensionKeys(entries []scoring.MethodologyDimension) []models.Dimension {
	out := make([]models.Dimension, 0, len(entries))
	for _, e := range entries {
		out = append(out, e.Dimension)
	}
	return out
}

func limitationIDs(r scoring.Report) []string {
	out := make([]string, 0, len(r.Methodology.Limitations))
	for _, l := range r.Methodology.Limitations {
		out = append(out, l.ID)
	}
	return out
}
