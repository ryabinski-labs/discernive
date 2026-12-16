package runs

// A code_read cause has to cite the excerpt it was read from — and failing
// that check must cost the finding its citation, never cost the run its
// results.
//
// This began as validation that returned an error, which
// validateResultsReferences turns into a 400. One model-authored field, on
// one finding, then discarded the entire payload: every capability's
// dimension results, every other finding, every artifact an hour of running
// had produced. env/blocked.ts had already written down why that trade is
// backwards, about the same endpoint.

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

func findingWithCause(cause *models.Cause, evidence []models.EvidenceItem) models.Finding {
	return models.Finding{
		CapabilityKey: "api:github:list-installations",
		Dimension:     models.DimensionFunctional,
		Severity:      models.SeverityCritical,
		Title:         "GET /github/installations returns 500 unconditionally",
		Evidence:      evidence,
		Cause:         cause,
	}
}

func TestACauseReadFromTheSourceMustCiteTheExcerpt(t *testing.T) {
	t.Run("a doc excerpt among its own evidence is supported", func(t *testing.T) {
		require.True(t, causeIsSupported(findingWithCause(
			&models.Cause{Statement: "githubSvc is nil when the app is disabled", Basis: models.CauseBasisCodeRead, EvidenceRef: "ev-main-go"},
			[]models.EvidenceItem{
				{Kind: models.EvidenceKindAPIResponse, Ref: "ev-500"},
				{Kind: models.EvidenceKindDoc, Ref: "ev-main-go"},
			},
		)))
	})

	// The failure the check is for. A producer that never opened the code can
	// still name a ref it already has — the run that prompted this reported an
	// endpoint "panics" while citing only the HTTP response that told it 500.
	t.Run("citing the response it already had is not support", func(t *testing.T) {
		require.False(t, causeIsSupported(findingWithCause(
			&models.Cause{Statement: "the endpoint panics", Basis: models.CauseBasisCodeRead, EvidenceRef: "ev-500"},
			[]models.EvidenceItem{{Kind: models.EvidenceKindAPIResponse, Ref: "ev-500"}},
		)))
	})

	t.Run("citing an artifact it does not carry is not support", func(t *testing.T) {
		require.False(t, causeIsSupported(findingWithCause(
			&models.Cause{Statement: "the id is never read", Basis: models.CauseBasisCodeRead, EvidenceRef: "ev-somewhere-else"},
			[]models.EvidenceItem{{Kind: models.EvidenceKindDoc, Ref: "ev-main-go"}},
		)))
	})

	// A conjecture is a complete, honest finding. It renders to the reader as
	// an inference, and nothing holds it to a citation it never claimed.
	t.Run("a conjecture needs no citation", func(t *testing.T) {
		require.True(t, causeIsSupported(findingWithCause(
			&models.Cause{Statement: "probably an unconfigured integration", Basis: models.CauseBasisConjecture},
			[]models.EvidenceItem{{Kind: models.EvidenceKindAPIResponse, Ref: "ev-500"}},
		)))
	})

	t.Run("no cause at all is a complete finding", func(t *testing.T) {
		require.True(t, causeIsSupported(findingWithCause(nil, []models.EvidenceItem{{Kind: models.EvidenceKindAPIResponse, Ref: "ev-500"}})))
	})
}

func TestAnUnsupportedCauseIsDemotedRatherThanRejected(t *testing.T) {
	unsupported := findingWithCause(
		&models.Cause{Statement: "the endpoint panics", Basis: models.CauseBasisCodeRead, EvidenceRef: "ev-500"},
		[]models.EvidenceItem{{Kind: models.EvidenceKindAPIResponse, Ref: "ev-500"}},
	)
	fine := findingWithCause(
		&models.Cause{Statement: "the handler is never registered", Basis: models.CauseBasisCodeRead, EvidenceRef: "ev-doc"},
		[]models.EvidenceItem{{Kind: models.EvidenceKindDoc, Ref: "ev-doc"}},
	)
	fine.Title = "a second finding, in the same payload"

	out, demoted := demoteUnsupportedCauses([]models.Finding{unsupported, fine})

	require.Equal(t, 1, demoted)
	require.Len(t, out, 2, "the other finding in the payload survives untouched")

	// The statement survives. An inference from observed behaviour is usually
	// worth reading; what it must not do is arrive labelled as a code read.
	require.Equal(t, "the endpoint panics", out[0].Cause.Statement)
	require.Equal(t, models.CauseBasisConjecture, out[0].Cause.Basis)
	require.Empty(t, out[0].Cause.EvidenceRef, "a citation it cannot support is not kept")

	require.Equal(t, models.CauseBasisCodeRead, out[1].Cause.Basis, "a supported cause is untouched")
}

// Score is a pure function of its input and so is this: the caller's slice,
// and the Cause each finding points at, must survive the call unchanged.
func TestDemotionDoesNotMutateTheCallersFindings(t *testing.T) {
	original := findingWithCause(
		&models.Cause{Statement: "the endpoint panics", Basis: models.CauseBasisCodeRead, EvidenceRef: "ev-500"},
		[]models.EvidenceItem{{Kind: models.EvidenceKindAPIResponse, Ref: "ev-500"}},
	)
	findings := []models.Finding{original}

	demoteUnsupportedCauses(findings)

	require.Equal(t, models.CauseBasisCodeRead, findings[0].Cause.Basis,
		"Cause is a pointer; demoting must allocate rather than write through it")
	require.Equal(t, "ev-500", findings[0].Cause.EvidenceRef)
}
