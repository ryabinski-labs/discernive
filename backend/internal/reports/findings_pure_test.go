package reports

import (
	"testing"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

func TestFindingsFilter_Matches(t *testing.T) {
	f := models.Finding{
		CapabilityKey: "cap-1",
		Dimension:     models.DimensionFunctional,
		Severity:      models.SeverityHigh,
	}

	cases := []struct {
		name string
		filt FindingsFilter
		want bool
	}{
		{"zero-value filter matches everything", FindingsFilter{}, true},
		{"matching dimension", FindingsFilter{Dimension: models.DimensionFunctional}, true},
		{"non-matching dimension", FindingsFilter{Dimension: models.DimensionReliability}, false},
		{"matching severity", FindingsFilter{Severity: models.SeverityHigh}, true},
		{"non-matching severity", FindingsFilter{Severity: models.SeverityLow}, false},
		{"matching capability", FindingsFilter{CapabilityKey: "cap-1"}, true},
		{"non-matching capability", FindingsFilter{CapabilityKey: "cap-2"}, false},
		{"all three match", FindingsFilter{Dimension: models.DimensionFunctional, Severity: models.SeverityHigh, CapabilityKey: "cap-1"}, true},
		{"one of three mismatches", FindingsFilter{Dimension: models.DimensionFunctional, Severity: models.SeverityLow, CapabilityKey: "cap-1"}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := c.filt.matches(f); got != c.want {
				t.Errorf("matches() = %v, want %v", got, c.want)
			}
		})
	}
}

func TestBySeverityThenDeterministic_OrdersMostSevereFirst(t *testing.T) {
	findings := []IdentifiedFinding{
		{ID: "low", Finding: models.Finding{Severity: models.SeverityLow, CapabilityKey: "a", Title: "z"}},
		{ID: "critical", Finding: models.Finding{Severity: models.SeverityCritical, CapabilityKey: "a", Title: "z"}},
		{ID: "medium", Finding: models.Finding{Severity: models.SeverityMedium, CapabilityKey: "a", Title: "z"}},
		{ID: "high", Finding: models.Finding{Severity: models.SeverityHigh, CapabilityKey: "a", Title: "z"}},
	}
	bySeverityThenDeterministic(findings)

	want := []string{"critical", "high", "medium", "low"}
	for i, id := range want {
		if findings[i].ID != id {
			t.Fatalf("position %d: got %q, want %q (full order: %v)", i, findings[i].ID, id, ids(findings))
		}
	}
}

func TestBySeverityThenDeterministic_TieBreaksOnCapabilityThenDimensionThenTitle(t *testing.T) {
	findings := []IdentifiedFinding{
		{ID: "b-dim-b-title", Finding: models.Finding{Severity: models.SeverityHigh, CapabilityKey: "b", Dimension: models.DimensionReliability, Title: "b"}},
		{ID: "a-dim-b-title-a", Finding: models.Finding{Severity: models.SeverityHigh, CapabilityKey: "a", Dimension: models.DimensionReliability, Title: "a"}},
		{ID: "a-dim-a-title-b", Finding: models.Finding{Severity: models.SeverityHigh, CapabilityKey: "a", Dimension: models.DimensionFunctional, Title: "b"}},
	}
	bySeverityThenDeterministic(findings)

	want := []string{"a-dim-a-title-b", "a-dim-b-title-a", "b-dim-b-title"}
	for i, id := range want {
		if findings[i].ID != id {
			t.Fatalf("position %d: got %q, want %q (full order: %v)", i, findings[i].ID, id, ids(findings))
		}
	}
}

func ids(findings []IdentifiedFinding) []string {
	out := make([]string, len(findings))
	for i, f := range findings {
		out[i] = f.ID
	}
	return out
}

func TestUniqueFingerprints_DedupesInFirstSeenOrder(t *testing.T) {
	dimResults := []models.DimensionResult{
		{FindingFingerprints: []string{"fp-1", "fp-2", ""}},
		{FindingFingerprints: []string{"fp-2", "fp-3"}},
		{FindingFingerprints: nil},
	}

	got := uniqueFingerprints(dimResults)
	want := []string{"fp-1", "fp-2", "fp-3"}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
}

func TestUniqueFingerprints_EmptyInputReturnsEmptyNotNil(t *testing.T) {
	got := uniqueFingerprints(nil)
	if got == nil {
		t.Fatal("uniqueFingerprints(nil) returned nil, want an empty non-nil slice")
	}
	if len(got) != 0 {
		t.Fatalf("got %v, want empty", got)
	}
}
