package repository

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// ADR 0051's two fields have to survive the trip through storage, and a
// silently dropped field is exactly the shape of bug that makes them useless:
// comprehension writes the origin, the round trip loses it, and the runner
// probes the default anyway — the original defect, now with a field that
// looks like it works. Asserted here rather than only end-to-end because
// toDBCapability and fromDBCapability are hand-written field lists, and a
// hand-written field list is the thing that forgets.
func TestCapabilityOriginAndProtocolSurviveTheRoundTrip(t *testing.T) {
	original := models.Capability{
		CapabilityKey:      "api:discovery:read-params",
		Name:               "Read discovery parameters",
		Surface:            models.SurfaceAPI,
		EntryPoints:        []string{"GET /v1/params"},
		Criticality:        models.CriticalityHigh,
		IntendedBehavior:   "Returns the public parameter document.",
		AcceptanceCriteria: []string{"200 with a JSON body"},
		Provenance:         models.ProvenanceAuto,
		ProvenanceActor:    "system",
		Origin:             "https://bootstrap.example.dev",
		Protocol:           "http",
	}

	stored := toDBCapability("proj_1", original)
	require.Equal(t, "https://bootstrap.example.dev", stored.Origin)
	require.Equal(t, "http", stored.Protocol)

	back := fromDBCapability(stored)
	require.Equal(t, original.Origin, back.Origin)
	require.Equal(t, original.Protocol, back.Protocol)
}

// The single-origin product, which is most of them. Both fields are optional
// and `omitempty`, so a capability that names neither must come back naming
// neither — not carrying an empty string that a later comparison could treat
// as a claim.
func TestACapabilityThatNamesNoOriginRoundTripsEmpty(t *testing.T) {
	stored := toDBCapability("proj_1", models.Capability{
		CapabilityKey: "web:notes:create-note",
		Surface:       models.SurfaceWeb,
		Provenance:    models.ProvenanceAuto,
	})
	require.Empty(t, stored.Origin)
	require.Empty(t, stored.Protocol)
	require.Empty(t, fromDBCapability(stored).Origin)
	require.Empty(t, fromDBCapability(stored).Protocol)
}
