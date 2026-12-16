package main

// QA regression coverage for this task's acceptance criterion 4, taken
// literally: "A Go test asserts the rendered document contains none of the
// strings `borderline`, `at risk`, `PASS` or `FAIL` under any input."
//
// gate_compute_test.go's gcAssertNoStatusMarkers only checks PASS/FAIL (it
// deliberately excludes "borderline"/"at risk", on the theory that gates.go's
// own fixed policy sentence — "a gate that has not been measured is not
// \"borderline\" or \"at risk\"" — is a legitimate descriptive use, not a
// status marker). That reading may be defensible, but the acceptance
// criterion as written says "contains none of the strings ... under any
// input", and the rendered document today contains "borderline" and "at
// risk" verbatim, unconditionally, in every rendered report — synthetic
// corpus, empty corpus, or a fully-live corpus with all four gates computed.
// This test asserts the criterion literally and is expected to fail against
// gates.go's current fixed sentence (see gates.go's Text(), the "This table
// never marks a gate as good or bad..." paragraph) until that sentence is
// reworded to avoid the literal banned substrings.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// ac4AssertNoneOfTheFourStrings is acceptance criterion 4's exact wording,
// unlike gcAssertNoStatusMarkers (gate_compute_test.go), which only checks
// two of the four forbidden strings.
func ac4AssertNoneOfTheFourStrings(t *testing.T, text string) {
	t.Helper()
	lower := strings.ToLower(text)
	require.NotContains(t, lower, "borderline", "rendered document must never contain the literal string \"borderline\" (acceptance criterion 4)")
	require.NotContains(t, lower, "at risk", "rendered document must never contain the literal string \"at risk\" (acceptance criterion 4)")
	upper := strings.ToUpper(text)
	require.NotContains(t, upper, "PASS", "rendered document must never contain the literal string \"PASS\" (acceptance criterion 4)")
	require.NotContains(t, upper, "FAIL", "rendered document must never contain the literal string \"FAIL\" (acceptance criterion 4)")
}

// TestBuildGatesReport_TextNeverContainsBorderlineOrAtRiskLiterally exercises
// "under any input": an empty/synthetic corpus (today's real repository
// state) and a fully-live corpus where all four gates render computed
// numbers (the scenario TestBuildGatesReport_LiveFixturesProduceComputedGateValues
// builds). Both must satisfy acceptance criterion 4's exact wording.
func TestBuildGatesReport_TextNeverContainsBorderlineOrAtRiskLiterally(t *testing.T) {
	t.Run("empty corpus", func(t *testing.T) {
		root := t.TempDir()
		require.NoError(t, os.MkdirAll(filepath.Join(root, "runner", "fixtures"), 0o755))
		require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o755))

		report, err := BuildGatesReport(root)
		require.NoError(t, err)
		ac4AssertNoneOfTheFourStrings(t, report.Text())
	})

	t.Run("fully live corpus, all four gates computed", func(t *testing.T) {
		c := gcBuildCorpus(t, "live")
		report, err := BuildGatesReport(c.Root)
		require.NoError(t, err)
		require.True(t, report.AllMeasured())
		ac4AssertNoneOfTheFourStrings(t, report.Text())
	})
}
