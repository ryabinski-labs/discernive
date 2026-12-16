package scoring_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/scoring"
)

// Testscoring.ScoreIntervalFor_OwedWhileNFR9Fails covers PRD §6.3's condition: an
// interval is published for exactly as long as measured variance sits outside
// NFR-9's target, and not a moment longer.
func TestScoreIntervalFor_OwedWhileNFR9Fails(t *testing.T) {
	for _, strategy := range scoring.RegisteredStrategyIDs() {
		t.Run(string(strategy), func(t *testing.T) {
			interval := scoring.ScoreIntervalFor(strategy, 50)
			require.NotNil(t, interval,
				"every strategy's measured spread is outside NFR-9's target today, so every one owes "+
					"an interval — if this fails because the gate now passes, delete the strategy's row "+
					"from measuredSpreadByStrategy rather than this assertion")
			require.Greater(t, interval.MeasuredSpreadPoints, scoring.NFR9TargetSpreadPoints)
			require.Contains(t, interval.Basis, "PRD §6.3",
				"the interval must be able to explain itself to a reader who has not read the PRD")
		})
	}

	require.Nil(t, scoring.ScoreIntervalFor("not-a-strategy", 50),
		"an unknown strategy must yield no interval rather than an invented width")
}

// Testscoring.ScoreIntervalFor_HalfWidthRoundsUp pins the direction of the rounding.
// An interval that understates known variance defeats its own purpose.
func TestScoreIntervalFor_HalfWidthRoundsUp(t *testing.T) {
	interval := scoring.ScoreIntervalFor(scoring.StrategyStepV1, 50)
	require.NotNil(t, interval)
	require.Equal(t, 11.89, interval.MeasuredSpreadPoints)
	require.Equal(t, 5.95, interval.HalfWidthPoints,
		"11.89/2 is 5.945; it must round UP to 5.95, never down to 5.94")
}

// Testscoring.GradeRange_ShowsWhenTheLetterIsNotResolved is the point of the whole
// change. A 86.67 published as "B" is a claim the measurement does not support:
// its own interval reaches into A. R11 is "score presented as more objective
// than it is", and a letter grade is the most objective-looking part of it.
func TestGradeRange_ShowsWhenTheLetterIsNotResolved(t *testing.T) {
	interval := scoring.ScoreIntervalFor(scoring.StrategyStepV1, 50)
	require.NotNil(t, interval)

	t.Run("interval crossing a boundary reports both bands", func(t *testing.T) {
		require.Equal(t, []scoring.Grade{scoring.GradeB, scoring.GradeA}, scoring.GradeRange(86.67, interval),
			"86.67 ±5.95 spans 80.72-92.62 — B and A")
		require.Equal(t, []scoring.Grade{scoring.GradeF, scoring.GradeD}, scoring.GradeRange(60, interval),
			"60 ±5.95 spans 54.05-65.95 — F and D")
	})

	t.Run("no passing score has a resolved letter grade at this width", func(t *testing.T) {
		// D, C and B are 10 points wide and A is 10 plus the clamp at 100; the
		// interval is 11.90 wide. So no score anywhere in the graded range can
		// fit its own interval inside one band. That is not a quirk of the two
		// examples above — it is the plainest statement of what NFR-9's failure
		// costs: while the gate fails, the platform cannot report a letter
		// grade its own repeat runs would agree on.
		//
		// F is the exception, and only because it is not a band in the same
		// sense: it spans 0-60, six times the interval's width, so a low score
		// can sit safely inside it. "Reliably F" is the one verdict this
		// measurement can still deliver on its own.
		for score := 60.0; score <= 94.0; score += 0.5 {
			require.Greater(t, len(scoring.GradeRange(score, interval)), 1,
				"score %.1f should span more than one band at ±%.2f", score, interval.HalfWidthPoints)
		}
		require.Equal(t, []scoring.Grade{scoring.GradeF}, scoring.GradeRange(30, interval),
			"F is 60 points wide, so a low score does resolve")
	})

	t.Run("a wide interval reports the bands between its ends too", func(t *testing.T) {
		wide := &scoring.ScoreInterval{HalfWidthPoints: 25}
		require.Equal(t, []scoring.Grade{scoring.GradeD, scoring.GradeC, scoring.GradeB, scoring.GradeA}, scoring.GradeRange(85, wide),
			"85 ±25 spans 60-100 — D through A, middle bands included")
	})

	t.Run("no interval reports the point's own grade", func(t *testing.T) {
		require.Equal(t, []scoring.Grade{scoring.GradeB}, scoring.GradeRange(86.67, nil))
	})
}

// Testscoring.GradeRange_ClampsToTheScale keeps an interval endpoint on the published
// 0-100 scale. A 2.0 with a ±5.95 interval has a lower bound of 0, not −3.95.
func TestGradeRange_ClampsToTheScale(t *testing.T) {
	interval := scoring.ScoreIntervalFor(scoring.StrategyStepV1, 50)
	require.NotNil(t, interval)
	require.Equal(t, []scoring.Grade{scoring.GradeF}, scoring.GradeRange(2, interval))
	require.Equal(t, []scoring.Grade{scoring.GradeA}, scoring.GradeRange(100, interval),
		"100 +5.95 must not roll past A")
}

// TestScore_WithheldScoreGetsNoInterval: ADR 0030 withholds a score no
// capability produced. An interval around a number that was never published
// would re-introduce exactly the fabricated verdict that ADR removed.
func TestScore_WithheldScoreGetsNoInterval(t *testing.T) {
	report, err := scoring.Score(allBlockedInput())
	require.NoError(t, err)
	require.Nil(t, report.ProductScore, "precondition: this input withholds a score")
	require.Nil(t, report.ProductScoreInterval,
		"an interval around a number that was never published would reintroduce the fabricated "+
			"verdict ADR 0030 removed")
}
