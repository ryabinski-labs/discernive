package scoring_test

// This file is an arithmetic test, not a measurement. It proves
// RecallPercent, ScoreSpread, MeanPairwiseJaccard, MedianCostUsd and
// CostPercentOfListPrice (backend/internal/scoring/gates.go) compute the
// correct number for a fixed, hand-authored set of inputs with known
// expected outputs. It says nothing about any real repo, any real model
// run, or any real M0 gate result — the numbers below were typed by a
// human to exercise the formulas, exactly the kind of synthetic fixture
// docs/m0-gates.md's UNMEASURED reason describes, and computing over them
// is circular the same way computing the actual gates over synthetic
// fixtures would be. backend/cmd/harness never calls these functions
// against fixture data whose meta.json says capture:"synthetic" — see
// backend/cmd/harness/gates.go and docs/m0-gates.md.

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"

	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
	"github.com/stretchr/testify/require"
)

type gatesArithmeticFixture struct {
	Recall struct {
		Mapped          int     `json:"mapped"`
		Misses          int     `json:"misses"`
		ExpectedPercent float64 `json:"expected_percent"`
	} `json:"recall"`
	Spread struct {
		Scores         []float64 `json:"scores"`
		ExpectedSpread float64   `json:"expected_spread"`
	} `json:"spread"`
	Jaccard struct {
		Runs             [][]string `json:"runs"`
		ExpectedPairwise struct {
			Run1Run2 float64 `json:"run1_run2"`
			Run1Run3 float64 `json:"run1_run3"`
			Run2Run3 float64 `json:"run2_run3"`
		} `json:"expected_pairwise"`
		ExpectedMean float64 `json:"expected_mean"`
	} `json:"jaccard"`
	Cost struct {
		RunCostsUsd                []float64 `json:"run_costs_usd"`
		ExpectedMedianUsd          float64   `json:"expected_median_usd"`
		ListPriceUsd               float64   `json:"list_price_usd"`
		ExpectedPercentOfListPrice float64   `json:"expected_percent_of_list_price"`
	} `json:"cost"`
}

// TestGatesArithmetic_KnownSyntheticValues loads a hand-authored fixture of
// inputs with known expected outputs (testdata/gates_arithmetic.fixture.json)
// and asserts backend/internal/scoring's gate-arithmetic functions compute
// exactly those outputs. It is the one and only place this repository
// asserts these formulas are correct; it is deliberately not, and must
// never be read as, a measurement of NFR-9, NFR-14, NFR-15 or NFR-16 on any
// real corpus.
func TestGatesArithmetic_KnownSyntheticValues(t *testing.T) {
	raw, err := os.ReadFile("testdata/gates_arithmetic.fixture.json")
	require.NoError(t, err)
	var fixture gatesArithmeticFixture
	require.NoError(t, json.Unmarshal(raw, &fixture))

	t.Run("RecallPercent", func(t *testing.T) {
		got := scoring.RecallPercent(fixture.Recall.Mapped, fixture.Recall.Misses)
		require.Equal(t, fixture.Recall.ExpectedPercent, got)
	})

	t.Run("ScoreSpread", func(t *testing.T) {
		got := scoring.ScoreSpread(fixture.Spread.Scores)
		require.Equal(t, fixture.Spread.ExpectedSpread, got)
	})

	t.Run("PairwiseJaccard", func(t *testing.T) {
		runs := fixture.Jaccard.Runs
		require.Len(t, runs, 3, "fixture must carry exactly the 3 runs the expected_pairwise values were computed from")
		require.Equal(t, fixture.Jaccard.ExpectedPairwise.Run1Run2, scoring.PairwiseJaccard(runs[0], runs[1]))
		require.Equal(t, fixture.Jaccard.ExpectedPairwise.Run1Run3, scoring.PairwiseJaccard(runs[0], runs[2]))
		require.Equal(t, fixture.Jaccard.ExpectedPairwise.Run2Run3, scoring.PairwiseJaccard(runs[1], runs[2]))
	})

	t.Run("MeanPairwiseJaccard", func(t *testing.T) {
		got := scoring.MeanPairwiseJaccard(fixture.Jaccard.Runs)
		require.Equal(t, fixture.Jaccard.ExpectedMean, got)
	})

	t.Run("MedianCostUsd", func(t *testing.T) {
		got := scoring.MedianCostUsd(fixture.Cost.RunCostsUsd)
		require.Equal(t, fixture.Cost.ExpectedMedianUsd, got)
	})

	t.Run("CostPercentOfListPrice", func(t *testing.T) {
		got := scoring.CostPercentOfListPrice(fixture.Cost.ExpectedMedianUsd, fixture.Cost.ListPriceUsd)
		require.Equal(t, fixture.Cost.ExpectedPercentOfListPrice, got)
	})
}

// TestGatesArithmetic_EdgeCases covers the empty/degenerate inputs the
// docs/m0-gates.md UNMEASURED path relies on: a gate with no data behind it
// resolves to 0 from these functions rather than NaN or a panic, so a
// caller that (incorrectly) called one of these against an empty corpus
// would get an obviously-wrong 0, not a crash or a silently-plausible
// number.
func TestGatesArithmetic_EdgeCases(t *testing.T) {
	require.Equal(t, 0.0, scoring.RecallPercent(0, 0))
	require.Equal(t, 0.0, scoring.ScoreSpread(nil))
	require.Equal(t, 0.0, scoring.ScoreSpread([]float64{42}))
	require.Equal(t, 1.0, scoring.PairwiseJaccard(nil, nil))
	require.Equal(t, 0.0, scoring.MeanPairwiseJaccard([][]string{{"A"}}))
	require.Equal(t, 0.0, scoring.MedianCostUsd(nil))
	require.Equal(t, 0.0, scoring.CostPercentOfListPrice(1.23, 0))
}

// #259. The single NFR-14 number is an average over every surface a run
// touched, so a concentrated instability reads as a healthy overall figure.
// These pin the split that makes it visible, and the distinctions that decide
// whether the split says anything true.
func TestMeanPairwiseJaccardBySurface(t *testing.T) {
	// The case the issue is about: one surface perfectly stable, another
	// completely unstable, and an overall number that looks fine.
	t.Run("separates a stable surface from an unstable one", func(t *testing.T) {
		// Nine findings every run agrees on, one it never does. The ratio is
		// what makes the overall number pass while half the product is
		// unmeasurable — 9 shared over a union of 11.
		stable := []string{"w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8", "w9"}
		runs := []map[string][]string{
			{"web": stable, "mobile": {"m1"}},
			{"web": stable, "mobile": {"m2"}},
			{"web": stable, "mobile": {"m3"}},
		}

		got := scoring.MeanPairwiseJaccardBySurface(runs)

		if len(got) != 2 {
			t.Fatalf("got %d surfaces, want 2: %+v", len(got), got)
		}
		// Sorted by surface, so mobile comes first.
		if got[0].Surface != "mobile" || got[0].Jaccard != 0 {
			t.Fatalf("mobile: got %+v, want Jaccard 0", got[0])
		}
		if got[1].Surface != "web" || got[1].Jaccard != 1 {
			t.Fatalf("web: got %+v, want Jaccard 1", got[1])
		}
		// And the number that hid it: flattened, these runs report 0.82 —
		// comfortably past NFR-14's 0.8 bar — while mobile sits at zero.
		flat := make([][]string, 0, len(runs))
		for _, run := range runs {
			flat = append(flat, append(append([]string{}, run["web"]...), run["mobile"]...))
		}
		if overall := scoring.MeanPairwiseJaccard(flat); overall < 0.8 {
			t.Fatalf("the overall figure is %v; this test is only interesting while it passes the gate", overall)
		}
	})

	// The distinction the whole function turns on. An absent key is a surface
	// the run never reached; an empty slice is one it measured and found
	// nothing on. Scoring the first as agreement would turn an unreached
	// surface into a stable one — an absence rendered as a result.
	t.Run("a surface a run never reached does not count as that run agreeing", func(t *testing.T) {
		reached := []map[string][]string{
			{"web": {"a"}},
			{"web": {"b"}},
			{"web": {}, "mobile": {}},
		}

		got := scoring.MeanPairwiseJaccardBySurface(reached)

		byName := map[string]scoring.SurfaceStability{}
		for _, s := range got {
			byName[s.Surface] = s
		}
		// mobile was in scope for exactly one run, so there is no pair to
		// compare and MeasuredBy says why the figure should not be read as
		// three runs agreeing.
		if byName["mobile"].MeasuredBy != 1 {
			t.Fatalf("mobile: got MeasuredBy %d, want 1: %+v", byName["mobile"].MeasuredBy, byName["mobile"])
		}
		// web was measured by all three, and the third found nothing — which is
		// a real disagreement with the two that did, not an absence.
		if byName["web"].MeasuredBy != 3 {
			t.Fatalf("web: got MeasuredBy %d, want 3: %+v", byName["web"].MeasuredBy, byName["web"])
		}
		if byName["web"].Jaccard != 0 {
			t.Fatalf("web: got Jaccard %v, want 0 — three runs, no two of which agree", byName["web"].Jaccard)
		}
	})

	// The denominator, per the reporting rule: a surface with two findings has
	// a Jaccard that means very little and the reader has to be able to see it.
	t.Run("reports how many findings each measuring run contributed", func(t *testing.T) {
		got := scoring.MeanPairwiseJaccardBySurface([]map[string][]string{
			{"api": {"a", "b"}},
			{"api": {"a"}},
			{"web": {"z"}},
		})

		byName := map[string]scoring.SurfaceStability{}
		for _, s := range got {
			byName[s.Surface] = s
		}
		if diff := fmt.Sprint(byName["api"].FindingsByRun); diff != "[2 1]" {
			t.Fatalf("api FindingsByRun: got %s, want [2 1] — only the runs that measured it", diff)
		}
		if diff := fmt.Sprint(byName["web"].FindingsByRun); diff != "[1]" {
			t.Fatalf("web FindingsByRun: got %s, want [1]", diff)
		}
	})

	// Two runs that both found nothing on a surface they both measured do
	// agree completely — the same rule PairwiseJaccard already applies, stated
	// here because per-surface data has far more empty sets in it.
	t.Run("two runs that both measured a surface and found nothing agree", func(t *testing.T) {
		got := scoring.MeanPairwiseJaccardBySurface([]map[string][]string{{"cli": {}}, {"cli": {}}})

		if len(got) != 1 || got[0].Jaccard != 1 {
			t.Fatalf("got %+v, want one surface at 1.0", got)
		}
	})

	t.Run("returns nothing for no runs", func(t *testing.T) {
		if got := scoring.MeanPairwiseJaccardBySurface(nil); len(got) != 0 {
			t.Fatalf("got %+v, want empty", got)
		}
	})
}

// Enumeration spread is a rule, not noise: the total is the number that hides
// it, and the split is the one that names it. These pin both halves.
func TestEnumerationSpreadBySurface(t *testing.T) {
	// This repository's own target-web shape, reduced: totals that look like a
	// range to be narrowed, and a split that shows two clusters with nothing
	// between them.
	t.Run("names the surface a bimodal total came from", func(t *testing.T) {
		captures := []map[string]int{
			{"web": 13, "api": 2},
			{"web": 13, "api": 2},
			{"web": 12, "api": 14},
			{"web": 12, "api": 14},
			{"web": 12, "api": 15},
		}

		got := scoring.EnumerationSpreadBySurface(captures)

		bySurface := map[string]scoring.SurfaceEnumeration{}
		for _, e := range got {
			bySurface[e.Surface] = e
		}
		// The api surface carries essentially all of it.
		if bySurface["api"].Spread != 13 {
			t.Fatalf("api: got spread %d, want 13: %+v", bySurface["api"].Spread, bySurface["api"])
		}
		// The web surface barely moves, so repeating the run cannot narrow the
		// total: what varies is one unstated modelling rule, not sampling.
		if bySurface["web"].Spread != 1 {
			t.Fatalf("web: got spread %d, want 1: %+v", bySurface["web"].Spread, bySurface["web"])
		}
		// And the total, which is what a reader would otherwise be given.
		totals := make([]float64, len(captures))
		for i, capture := range captures {
			totals[i] = float64(capture["web"] + capture["api"])
		}
		if spread := scoring.ScoreSpread(totals); spread != 12 {
			t.Fatalf("the total's spread is %v; this test is about it saying less than the split", spread)
		}
	})

	// A comprehension capture enumerates the whole product, so a surface it
	// never listed is a surface it found nothing on — a real zero, and exactly
	// the disagreement worth measuring. Treating it as "not measured" would
	// erase the largest enumeration instability this corpus has.
	t.Run("a surface one capture omitted counts as zero there, not as unmeasured", func(t *testing.T) {
		got := scoring.EnumerationSpreadBySurface([]map[string]int{{"web": 4, "api": 3}, {"web": 4}})

		bySurface := map[string]scoring.SurfaceEnumeration{}
		for _, e := range got {
			bySurface[e.Surface] = e
		}
		if diff := fmt.Sprint(bySurface["api"].CountByRun); diff != "[3 0]" {
			t.Fatalf("api CountByRun: got %s, want [3 0]", diff)
		}
		if bySurface["api"].Spread != 3 {
			t.Fatalf("api: got spread %d, want 3", bySurface["api"].Spread)
		}
	})

	// The denominator, again: a spread of 0 over one capture is not stability,
	// and CountByRun is what says so.
	t.Run("reports every capture's own count beside the spread", func(t *testing.T) {
		got := scoring.EnumerationSpreadBySurface([]map[string]int{{"cli": 11}})

		if len(got) != 1 || got[0].Spread != 0 || fmt.Sprint(got[0].CountByRun) != "[11]" {
			t.Fatalf("got %+v, want one surface, spread 0, counts [11]", got)
		}
	})

	t.Run("returns nothing for no captures", func(t *testing.T) {
		if got := scoring.EnumerationSpreadBySurface(nil); len(got) != 0 {
			t.Fatalf("got %+v, want empty", got)
		}
	})
}
