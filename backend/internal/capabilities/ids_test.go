package capabilities

import "testing"

func TestID_RoundTrips(t *testing.T) {
	id := ID("project-abc", "web:/login:magic-link-signin")
	projectID, capKey, ok := ParseID(id)
	if !ok || projectID != "project-abc" || capKey != "web:/login:magic-link-signin" {
		t.Fatalf("ParseID(ID(...)) = (%q, %q, %v), want (project-abc, web:/login:magic-link-signin, true)", projectID, capKey, ok)
	}
}

func TestParseID_RejectsMalformedInput(t *testing.T) {
	cases := []string{
		"",
		"not-base64!!!",
		ID("", "cap-only"),
		ID("project-only", ""),
	}
	for _, c := range cases {
		if _, _, ok := ParseID(c); ok {
			t.Errorf("ParseID(%q) = ok=true, want ok=false", c)
		}
	}
}
