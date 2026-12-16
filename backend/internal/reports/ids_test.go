package reports

import "testing"

func TestFindingID_RoundTrips(t *testing.T) {
	id := FindingID("project-abc", "fingerprint-123")
	if id != "project-abc::fingerprint-123" {
		t.Fatalf("unexpected id: %q", id)
	}

	projectID, fingerprint, ok := ParseFindingID(id)
	if !ok || projectID != "project-abc" || fingerprint != "fingerprint-123" {
		t.Fatalf("ParseFindingID(%q) = (%q, %q, %v), want (project-abc, fingerprint-123, true)", id, projectID, fingerprint, ok)
	}
}

func TestParseFindingID_RejectsMalformedInput(t *testing.T) {
	cases := []string{
		"",
		"no-separator-at-all",
		"::fingerprint-only",
		"project-only::",
		"::",
	}
	for _, c := range cases {
		if _, _, ok := ParseFindingID(c); ok {
			t.Errorf("ParseFindingID(%q) = ok=true, want ok=false", c)
		}
	}
}

func TestParseFindingID_KeepsEverythingAfterTheFirstSeparator(t *testing.T) {
	// A fingerprint is hash-derived and never expected to contain "::" —
	// but ParseFindingID reverses on the *first* occurrence, so this
	// documents (rather than silently relies on) that choice.
	projectID, fingerprint, ok := ParseFindingID("project-abc::fp::with::separators")
	if !ok || projectID != "project-abc" || fingerprint != "fp::with::separators" {
		t.Fatalf("got (%q, %q, %v)", projectID, fingerprint, ok)
	}
}
