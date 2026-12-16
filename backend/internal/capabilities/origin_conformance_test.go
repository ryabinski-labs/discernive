package capabilities

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/stretchr/testify/require"
)

// canonicalOriginCasesPath points at the shared ADR 0051 conformance cases,
// relative to this package's directory (the working directory `go test`
// uses) — the same arrangement schema_conformance_test.go uses to read the
// canonical capability_map.schema.json out of the runner tree.
const canonicalOriginCasesPath = "../../../runner/src/phases/capability-origin.cases.json"

// ADR 0051's resolvers exist twice: here, and in TypeScript at
// runner/src/phases/capability-origin.ts, which is the copy that actually
// decides where a probe is sent. Two implementations of an authorization
// boundary drift, and a drift here is not a cosmetic one — it is the runner
// dialing a host this package would have refused, or refusing one it would
// have allowed. So neither copy owns the answer: the shared case file does,
// and both suites assert against it verbatim, expected reason text included.
//
// A failure in this test is a divergence between the two implementations or
// a rule that changed on one side only. It is never a flake.
type originConformanceCases struct {
	ResolveOrigin []struct {
		Name    string   `json:"name"`
		Claimed string   `json:"claimed"`
		Allowed []string `json:"allowed"`
		Default string   `json:"default"`
		Origin  string   `json:"origin"`
		Demoted bool     `json:"demoted"`
		Reason  string   `json:"reason"`
	} `json:"resolve_origin"`
	ClassifyProtocol []struct {
		Name          string `json:"name"`
		Protocol      string `json:"protocol"`
		ProbeOverHTTP bool   `json:"probe_over_http"`
		Demoted       bool   `json:"demoted"`
		Reason        string `json:"reason"`
	} `json:"classify_protocol"`
}

func loadOriginConformanceCases(t *testing.T) originConformanceCases {
	t.Helper()
	raw, err := os.ReadFile(canonicalOriginCasesPath)
	require.NoError(t, err, "reading the shared ADR 0051 conformance cases")
	var cases originConformanceCases
	require.NoError(t, json.Unmarshal(raw, &cases))
	// An empty file would make this whole test vacuously green, which is the
	// one outcome worse than a failure: it would report agreement between two
	// implementations nothing compared.
	require.NotEmpty(t, cases.ResolveOrigin)
	require.NotEmpty(t, cases.ClassifyProtocol)
	return cases
}

func TestResolveOriginMatchesSharedCases(t *testing.T) {
	for _, tc := range loadOriginConformanceCases(t).ResolveOrigin {
		t.Run(tc.Name, func(t *testing.T) {
			origin, demoted, reason := ResolveOrigin(tc.Claimed, tc.Allowed, tc.Default)
			require.Equal(t, tc.Origin, origin)
			require.Equal(t, tc.Demoted, demoted)
			require.Equal(t, tc.Reason, reason)
		})
	}
}

func TestClassifyProtocolMatchesSharedCases(t *testing.T) {
	for _, tc := range loadOriginConformanceCases(t).ClassifyProtocol {
		t.Run(tc.Name, func(t *testing.T) {
			probeOverHTTP, reason, demoted := ClassifyProtocol(tc.Protocol)
			require.Equal(t, tc.ProbeOverHTTP, probeOverHTTP)
			require.Equal(t, tc.Demoted, demoted)
			require.Equal(t, tc.Reason, reason)
		})
	}
}
