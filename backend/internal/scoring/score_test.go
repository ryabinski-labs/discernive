package scoring_test

import (
	"errors"
	"go/build"
	"sync"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// -----------------------------------------------------------------------
// AC2: a blocked capability changes Coverage % but leaves ProductScore
// unchanged, and never appears with a passing status.
// -----------------------------------------------------------------------

func TestScore_BlockedCapabilityChangesCoverageNotProductScore(t *testing.T) {
	base := scoring.Input{
		Capabilities: []models.Capability{
			testCapability("web:checkout:pay", models.CriticalityCritical),
			testCapability("web:billing:view-invoice", models.CriticalityMedium),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:checkout:pay", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("web:billing:view-invoice", models.DimensionFunctional, models.ConfidenceTested),
		},
	}
	allTested, err := scoring.Score(base)
	require.NoError(t, err)
	require.InDelta(t, 100.0, productScore(t, allTested), 0.001)
	require.InDelta(t, 100.0, allTested.CoveragePercent, 0.001)

	blocked := scoring.Input{
		Capabilities: base.Capabilities,
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:checkout:pay", models.DimensionFunctional, models.ConfidenceTested),
			testBlockedDimensionResult("web:billing:view-invoice", models.DimensionFunctional, "environment unavailable"),
		},
	}
	withBlocked, err := scoring.Score(blocked)
	require.NoError(t, err)

	// Coverage moves: one of two mapped capabilities is no longer
	// tested-or-partial.
	require.InDelta(t, 50.0, withBlocked.CoveragePercent, 0.001)
	require.NotEqual(t, allTested.CoveragePercent, withBlocked.CoveragePercent)

	// ProductScore does not move: the blocked capability was never in its
	// sum, so its ProductScore equals what you'd get by never having
	// submitted that capability's dimension result at all.
	require.InDelta(t, productScore(t, allTested), productScore(t, withBlocked), 0.001)

	// A capability with zero dimension results submitted (never attempted)
	// must be scored identically to one explicitly marked blocked: both are
	// "no usable evidence", and neither should be distinguishable from the
	// other in ProductScore's arithmetic.
	neverAttempted := scoring.Input{
		Capabilities: base.Capabilities,
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:checkout:pay", models.DimensionFunctional, models.ConfidenceTested),
		},
	}
	withNeverAttempted, err := scoring.Score(neverAttempted)
	require.NoError(t, err)
	require.InDelta(t, productScore(t, withNeverAttempted), productScore(t, withBlocked), 0.001,
		"a blocked capability must contribute exactly as much to ProductScore as one with no dimension results at all: nothing")

	// The blocked capability never reads as passing.
	var billing scoring.CapabilityReport
	for _, cr := range withBlocked.Capabilities {
		if cr.CapabilityKey == "web:billing:view-invoice" {
			billing = cr
		}
	}
	require.Equal(t, scoring.CapabilityStatusBlocked, billing.Status)
	require.Nil(t, billing.Score)
	require.Empty(t, billing.Grade)
	require.NotEqual(t, scoring.CapabilityStatusTested, billing.Status)
	require.NotEqual(t, scoring.CapabilityStatusPartial, billing.Status)

	require.Len(t, withBlocked.CoverageGaps, 1)
	require.Equal(t, "web:billing:view-invoice", withBlocked.CoverageGaps[0].CapabilityKey)
}

// -----------------------------------------------------------------------
// AC3: a critical-capability failure moves ProductScore more than an
// identical failure on a low-criticality capability.
// -----------------------------------------------------------------------

func criticalityMoveInput(failCapability string) scoring.Input {
	capabilities := []models.Capability{
		testCapability("web:auth:sign-in", models.CriticalityCritical),
		testCapability("cli:tools:export", models.CriticalityLow),
	}
	results := []models.DimensionResult{
		testDimensionResult("web:auth:sign-in", models.DimensionFunctional, models.ConfidenceTested),
		testDimensionResult("cli:tools:export", models.DimensionFunctional, models.ConfidenceTested),
	}
	var findings []models.Finding
	findings = append(findings, testFinding(failCapability, models.DimensionFunctional, models.SeverityCritical))

	return scoring.Input{Capabilities: capabilities, DimensionResults: results, Findings: findings}
}

func TestScore_CriticalCapabilityFailureMovesScoreMoreThanLowCriticality(t *testing.T) {
	baseline, err := scoring.Score(scoring.Input{
		Capabilities: []models.Capability{
			testCapability("web:auth:sign-in", models.CriticalityCritical),
			testCapability("cli:tools:export", models.CriticalityLow),
		},
		DimensionResults: []models.DimensionResult{
			testDimensionResult("web:auth:sign-in", models.DimensionFunctional, models.ConfidenceTested),
			testDimensionResult("cli:tools:export", models.DimensionFunctional, models.ConfidenceTested),
		},
	})
	require.NoError(t, err)
	require.InDelta(t, 100.0, productScore(t, baseline), 0.001)

	criticalFails, err := scoring.Score(criticalityMoveInput("web:auth:sign-in"))
	require.NoError(t, err)

	lowFails, err := scoring.Score(criticalityMoveInput("cli:tools:export"))
	require.NoError(t, err)

	criticalDrop := productScore(t, baseline) - productScore(t, criticalFails)
	lowDrop := productScore(t, baseline) - productScore(t, lowFails)

	require.Greater(t, criticalDrop, lowDrop,
		"an identical critical finding must move ProductScore more when it lands on a critical-criticality capability than a low one")
	require.Greater(t, criticalDrop, 0.0)
	require.Greater(t, lowDrop, 0.0)
}

// -----------------------------------------------------------------------
// Validation
// -----------------------------------------------------------------------

func TestScore_ValidationErrors(t *testing.T) {
	valid := func() scoring.Input {
		return scoring.Input{
			Capabilities: []models.Capability{
				testCapability("web:a:one", models.CriticalityMedium),
			},
			DimensionResults: []models.DimensionResult{
				testDimensionResult("web:a:one", models.DimensionFunctional, models.ConfidenceTested),
			},
		}
	}

	t.Run("baseline is valid", func(t *testing.T) {
		_, err := scoring.Score(valid())
		require.NoError(t, err)
	})

	t.Run("duplicate capability key", func(t *testing.T) {
		in := valid()
		in.Capabilities = append(in.Capabilities, testCapability("web:a:one", models.CriticalityLow))
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrConflict)
	})

	t.Run("empty capability key", func(t *testing.T) {
		in := valid()
		in.Capabilities[0].CapabilityKey = ""
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("invalid criticality", func(t *testing.T) {
		in := valid()
		in.Capabilities[0].Criticality = models.Criticality("apocalyptic")
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("user_removed without exclusion_reason", func(t *testing.T) {
		in := valid()
		in.Capabilities[0].Provenance = models.ProvenanceUserRemoved
		in.Capabilities[0].ExclusionReason = ""
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("dimension result references unknown capability", func(t *testing.T) {
		in := valid()
		in.DimensionResults = append(in.DimensionResults, testDimensionResult("web:ghost:missing", models.DimensionFunctional, models.ConfidenceTested))
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("duplicate dimension result for the same capability and dimension", func(t *testing.T) {
		in := valid()
		in.DimensionResults = append(in.DimensionResults, testDimensionResult("web:a:one", models.DimensionFunctional, models.ConfidencePartial))
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrConflict)
	})

	t.Run("blocked without blocked_reason", func(t *testing.T) {
		in := valid()
		in.DimensionResults[0].Confidence = models.ConfidenceBlocked
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("finding with no matching dimension result", func(t *testing.T) {
		in := valid()
		in.Findings = append(in.Findings, testFinding("web:a:one", models.DimensionSecurity, models.SeverityHigh))
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("finding references unknown capability", func(t *testing.T) {
		in := valid()
		in.Findings = append(in.Findings, testFinding("web:ghost:missing", models.DimensionFunctional, models.SeverityHigh))
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("dimension weights do not sum to 1.0", func(t *testing.T) {
		in := valid()
		in.DimensionWeights = map[models.Dimension]float64{models.DimensionFunctional: 0.5}
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("negative dimension weight", func(t *testing.T) {
		in := valid()
		weights := scoring.DefaultDimensionWeights()
		weights[models.DimensionFunctional] = -0.1
		weights[models.DimensionSecurity] = scoring.DimensionWeightSecurity + 0.1
		in.DimensionWeights = weights
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("recall floor out of range", func(t *testing.T) {
		in := valid()
		in.RecallFloorPercent = 150
		_, err := scoring.Score(in)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("errors are not silently identical sentinels", func(t *testing.T) {
		in := valid()
		in.Capabilities[0].Criticality = models.Criticality("bogus")
		_, err := scoring.Score(in)
		require.Error(t, err)
		require.False(t, errors.Is(err, apperr.ErrConflict))
	})
}

// -----------------------------------------------------------------------
// AC5 (partial): the package's own production files import none of the
// packages a pure function must not depend on. go/build's ImportDir keeps
// GoFiles (production) and test files separate, so this only inspects the
// non-test source.
// -----------------------------------------------------------------------

func TestScore_PackageImportsNoBannedPackages(t *testing.T) {
	pkg, err := build.ImportDir(".", 0)
	require.NoError(t, err)

	banned := map[string]bool{
		"time":         true,
		"os":           true,
		"io":           true,
		"io/ioutil":    true,
		"net":          true,
		"net/http":     true,
		"math/rand":    true,
		"math/rand/v2": true,
		"crypto/rand":  true,
		"database/sql": true,
		"os/exec":      true,
	}
	for _, imp := range pkg.Imports {
		require.Falsef(t, banned[imp], "production file in internal/scoring imports banned package %q", imp)
	}
}

// -----------------------------------------------------------------------
// Concurrency: Score keeps no mutable package state, so calling it from
// many goroutines at once — including with input slices that alias the
// same backing arrays — must be race-free (`go test -race`).
// -----------------------------------------------------------------------

func TestScore_ConcurrentCallsAreRaceFree(t *testing.T) {
	in := mixedSeveritiesInput()

	var wg sync.WaitGroup
	results := make([]scoring.Report, 50)
	errs := make([]error, 50)
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = scoring.Score(in)
		}(i)
	}
	wg.Wait()

	for i := range results {
		require.NoError(t, errs[i])
		require.Equal(t, results[0], results[i])
	}
}
