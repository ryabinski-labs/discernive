package reports

import "testing"

func TestParseUnix_ValidRFC3339Nano(t *testing.T) {
	got := parseUnix("2026-08-07T12:00:00.123456789Z")
	if got != 1786104000 {
		t.Fatalf("parseUnix returned %d, want 1786104000", got)
	}
}

func TestParseUnix_UnparseableOrEmptyDefaultsToZero(t *testing.T) {
	cases := []string{"", "not-a-timestamp", "2026-08-07"}
	for _, c := range cases {
		if got := parseUnix(c); got != 0 {
			t.Errorf("parseUnix(%q) = %d, want 0", c, got)
		}
	}
}
