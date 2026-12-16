package runs

// A run the target turned away has measured nothing — and must say so twice.
//
// Example disproved two claims of run e315b7bb that were the same mistake
// wearing different clothes: their API answered a correct 429 with a
// Retry-After, and a flow the run could not authenticate its way into was
// written up as a Critical product failure. Neither response says anything
// about the product. Both were scored as defects.
//
// The demotion alone is not the fix, and the second half is the one that is
// easy to miss: scoring/weights.go anchors a dimension with *no* findings at
// 5. So a rule that only removed the false finding would replace a fabricated
// defect with a fabricated pass, which is the worse of the two errors — a
// reader can argue with a defect they can see.

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

func boolPtr(b bool) *bool { return &b }

func evidenceWithCall(id string, kind string, call *db.EvidenceCall) handoffEvidence {
	return handoffEvidence{EvidenceID: id, Kind: kind, Call: call}
}

func findingCiting(capability string, severity models.Severity, refs ...string) models.Finding {
	items := make([]models.EvidenceItem, 0, len(refs))
	for _, ref := range refs {
		items = append(items, models.EvidenceItem{Kind: models.EvidenceKindAPIResponse, Ref: ref})
	}
	return models.Finding{
		CapabilityKey: capability,
		Dimension:     models.DimensionFunctional,
		Severity:      severity,
		Title:         "the endpoint is unreachable",
		Evidence:      items,
		Source:        models.FindingSourceReproduced,
	}
}

func TestACallThatTurnedTheRunAwayIsNamedByItsOwnCode(t *testing.T) {
	cases := []struct {
		name string
		call *db.EvidenceCall
		want string
	}{
		{
			name: "429 is the target's rate limiter doing its job",
			call: &db.EvidenceCall{Method: "GET", Path: "/v1/params", Status: 429},
			want: blockedReasonRateLimited,
		},
		{
			// Deliberately independent of the auth mode: a throttle refuses
			// the caller it recognises exactly as readily as the one it does
			// not, and the run measured nothing either way.
			name: "429 with a session is still a throttle",
			call: &db.EvidenceCall{Method: "GET", Path: "/v1/params", Status: 429, Authenticated: boolPtr(true)},
			want: blockedReasonRateLimited,
		},
		{
			name: "401 on a call that carried no session",
			call: &db.EvidenceCall{Method: "GET", Path: "/v1/invites", Status: 401, Authenticated: boolPtr(false)},
			want: blockedReasonIdentityNotSent,
		},
		{
			name: "403 on a call that carried no session",
			call: &db.EvidenceCall{Method: "POST", Path: "/v1/invites", Status: 403, Authenticated: boolPtr(false)},
			want: blockedReasonIdentityNotSent,
		},
		{
			// The finding this rule must never touch. A user the product
			// issued a session to, turned away by the product: that is the
			// product failing to honour its own identity, and it is exactly
			// what a customer is paying to be told.
			name: "403 on an authenticated call is the product's answer",
			call: &db.EvidenceCall{Method: "POST", Path: "/v1/invites", Status: 403, Authenticated: boolPtr(true)},
			want: "",
		},
		{
			// Absent is not false (db.EvidenceCall.Authenticated is a pointer
			// for this reason). A runner that never recorded the auth mode
			// has not told us the call was anonymous, and guessing that it
			// was would silently unscore real findings from older hand-offs.
			name: "401 with no recorded auth mode is left alone",
			call: &db.EvidenceCall{Method: "GET", Path: "/v1/invites", Status: 401},
			want: "",
		},
		{
			name: "a 500 is the product breaking, not refusing",
			call: &db.EvidenceCall{Method: "GET", Path: "/v1/params", Status: 500, Authenticated: boolPtr(false)},
			want: "",
		},
		{
			name: "a screenshot records no status of its own",
			call: &db.EvidenceCall{Path: "/dashboard"},
			want: "",
		},
		{
			name: "a hand-off that recorded no call at all",
			call: nil,
			want: "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.want, turnedAwayReason(tc.call))
		})
	}
}

func TestAFindingRestsOnlyOnBeingTurnedAwayWhenAllItsCallsDo(t *testing.T) {
	evidence := []handoffEvidence{
		evidenceWithCall("ev-429", "api_response", &db.EvidenceCall{Method: "GET", Path: "/v1/params", Status: 429}),
		evidenceWithCall("ev-429-again", "api_response", &db.EvidenceCall{Method: "GET", Path: "/v1/params?page=2", Status: 429}),
		evidenceWithCall("ev-anon-401", "api_response", &db.EvidenceCall{Method: "GET", Path: "/v1/invites", Status: 401, Authenticated: boolPtr(false)}),
		evidenceWithCall("ev-500", "api_response", &db.EvidenceCall{Method: "GET", Path: "/v1/notes", Status: 500, Authenticated: boolPtr(true)}),
		evidenceWithCall("ev-shot", "screenshot", &db.EvidenceCall{Path: "/dashboard"}),
		evidenceWithCall("ev-doc", "doc", nil),
	}
	calls := recordedCallsByRef(evidence)

	t.Run("every cited call was a throttle", func(t *testing.T) {
		reason, only := findingRestsOnlyOnBeingTurnedAway(findingCiting("api:params:read", models.SeverityHigh, "ev-429", "ev-429-again"), calls)
		require.True(t, only)
		require.Equal(t, blockedReasonRateLimited, reason)
	})

	t.Run("every cited call was refused for want of a session", func(t *testing.T) {
		reason, only := findingRestsOnlyOnBeingTurnedAway(findingCiting("api:invites:send", models.SeverityCritical, "ev-anon-401"), calls)
		require.True(t, only)
		require.Equal(t, blockedReasonIdentityNotSent, reason)
	})

	t.Run("one call that reached the product carries the finding", func(t *testing.T) {
		_, only := findingRestsOnlyOnBeingTurnedAway(findingCiting("api:notes:list", models.SeverityHigh, "ev-429", "ev-500"), calls)
		require.False(t, only)
	})

	// Conservative on purpose. A screenshot, a doc excerpt or a log line is an
	// observation this rule cannot read, and it may well show a broken page on
	// its own. Demoting a finding that carries one would be this same mistake
	// pointed the other way: the platform deciding, from evidence it did not
	// look at, that the product is fine.
	t.Run("an artifact with no recorded status is not read against the finding", func(t *testing.T) {
		withShot := findingCiting("api:invites:send", models.SeverityCritical, "ev-anon-401")
		withShot.Evidence = append(withShot.Evidence, models.EvidenceItem{Kind: models.EvidenceKindScreenshot, Ref: "ev-shot"})
		_, only := findingRestsOnlyOnBeingTurnedAway(withShot, calls)
		require.False(t, only)

		withDoc := findingCiting("api:invites:send", models.SeverityCritical, "ev-anon-401")
		withDoc.Evidence = append(withDoc.Evidence, models.EvidenceItem{Kind: models.EvidenceKindDoc, Ref: "ev-doc"})
		_, only = findingRestsOnlyOnBeingTurnedAway(withDoc, calls)
		require.False(t, only)
	})

	// A ref naming nothing in the hand-off is not evidence this rule may read
	// either way, so it stops the demotion rather than enabling it.
	t.Run("a ref the hand-off does not carry", func(t *testing.T) {
		_, only := findingRestsOnlyOnBeingTurnedAway(findingCiting("api:params:read", models.SeverityHigh, "ev-429", "ev-nowhere"), calls)
		require.False(t, only)
	})

	t.Run("a finding citing no evidence at all is not demoted by this rule", func(t *testing.T) {
		_, only := findingRestsOnlyOnBeingTurnedAway(findingCiting("api:params:read", models.SeverityHigh), calls)
		require.False(t, only)
	})

	// Both codes on one finding. Whichever wins, the reader is told the run
	// never reached the product, so the tie is resolved for stability rather
	// than by significance — the same rule blockedReasonSummary uses.
	t.Run("mixed codes resolve to one, deterministically", func(t *testing.T) {
		reason, only := findingRestsOnlyOnBeingTurnedAway(findingCiting("api:invites:send", models.SeverityCritical, "ev-429", "ev-anon-401"), calls)
		require.True(t, only)
		require.Equal(t, blockedReasonIdentityNotSent, reason, "codes sort, so the same hand-off always reports the same reason")
	})
}

func TestDemotingTurnedAwayFindingsLeavesEverythingElseAlone(t *testing.T) {
	evidence := []handoffEvidence{
		evidenceWithCall("ev-429", "api_response", &db.EvidenceCall{Method: "GET", Path: "/v1/params", Status: 429}),
		evidenceWithCall("ev-500", "api_response", &db.EvidenceCall{Method: "GET", Path: "/v1/notes", Status: 500, Authenticated: boolPtr(true)}),
	}
	findings := []models.Finding{
		findingCiting("api:params:read", models.SeverityHigh, "ev-429"),
		findingCiting("api:notes:list", models.SeverityCritical, "ev-500"),
	}

	out, demoted := demoteTurnedAwayFindings(findings, evidence)

	require.Len(t, demoted, 1)
	require.Equal(t, blockedReasonRateLimited, demoted[dimensionSlot{CapabilityKey: "api:params:read", Dimension: models.DimensionFunctional}])
	require.Equal(t, models.FindingSourceUnconfirmed, out[0].Source, "the throttled one stops scoring")
	require.Equal(t, models.FindingSourceReproduced, out[1].Source, "the 500 is a real defect and keeps its severity")
	require.Equal(t, models.SeverityHigh, out[0].Severity, "demotion changes what a finding counts for, not what it says")

	require.Equal(t, models.FindingSourceReproduced, findings[0].Source, "the caller's slice must not change under it")
}

// An observation the producer already filed as unconfirmed is out of the
// scoring set before this rule runs, so there is nothing to demote and nothing
// to report — and counting its slot would block a dimension over a finding
// that never moved a number.
func TestAnObservationAlreadyUnconfirmedIsNotDemotedAgain(t *testing.T) {
	evidence := []handoffEvidence{
		evidenceWithCall("ev-429", "api_response", &db.EvidenceCall{Method: "GET", Path: "/v1/params", Status: 429}),
	}
	already := findingCiting("api:params:read", models.SeverityHigh, "ev-429")
	already.Source = models.FindingSourceUnconfirmed

	out, demoted := demoteTurnedAwayFindings([]models.Finding{already}, evidence)

	require.Empty(t, demoted)
	require.Equal(t, models.FindingSourceUnconfirmed, out[0].Source)
}

// The ordinary run: nothing was demoted, so no dimension result is touched and
// the caller gets its own slice back.
func TestARunNothingWasDemotedForKeepsEveryDimensionResult(t *testing.T) {
	results := []models.DimensionResult{{
		CapabilityKey: "api:notes:list",
		Dimension:     models.DimensionFunctional,
		Confidence:    models.ConfidenceTested,
	}}

	out, blocked := blockTurnedAwayDimensions(results, nil, map[dimensionSlot]string{})

	require.Equal(t, 0, blocked)
	require.Equal(t, results, out)
}

// The hand-off carries findings in two slices, and neither one owns the
// scoring set: persistResults splits on Source, not on which slice a finding
// arrived in, and demoteUnsupportedCauses is applied to both for exactly that
// reason. So a reproduced finding sitting in unconfirmed_observations still
// anchors its dimension, and blocking that dimension because the *other*
// slice went empty would unscore a real defect.
func TestASurvivorInTheOtherSliceStillAnchorsItsDimension(t *testing.T) {
	slot := dimensionSlot{CapabilityKey: "api:params:read", Dimension: models.DimensionFunctional}
	results := []models.DimensionResult{{
		CapabilityKey: "api:params:read",
		Dimension:     models.DimensionFunctional,
		Confidence:    models.ConfidenceTested,
	}}
	elsewhere := findingCiting("api:params:read", models.SeverityHigh, "ev-500")

	out, blocked := blockTurnedAwayDimensions(results, []models.Finding{elsewhere}, map[dimensionSlot]string{slot: blockedReasonRateLimited})

	require.Equal(t, 0, blocked)
	require.Equal(t, models.ConfidenceTested, out[0].Confidence)
}

func TestADimensionLeftWithNoScoredFindingIsBlockedRatherThanPerfect(t *testing.T) {
	throttled := dimensionSlot{CapabilityKey: "api:params:read", Dimension: models.DimensionFunctional}
	demoted := map[dimensionSlot]string{throttled: blockedReasonRateLimited}

	t.Run("the dimension whose only finding was demoted", func(t *testing.T) {
		results := []models.DimensionResult{{
			CapabilityKey: "api:params:read",
			Dimension:     models.DimensionFunctional,
			Confidence:    models.ConfidenceTested,
			Rationale:     "no endpoint answered with anything other than a refusal",
		}}
		out, blocked := blockTurnedAwayDimensions(results, nil, demoted)

		require.Equal(t, 1, blocked)
		require.Equal(t, models.ConfidenceBlocked, out[0].Confidence)
		require.Contains(t, out[0].BlockedReason, blockedReasonRateLimited+":")
		require.Equal(t, models.ConfidenceTested, results[0].Confidence, "the caller's slice must not change under it")
	})

	t.Run("a dimension that still has a scored finding keeps its score", func(t *testing.T) {
		results := []models.DimensionResult{{
			CapabilityKey: "api:params:read",
			Dimension:     models.DimensionFunctional,
			Confidence:    models.ConfidenceTested,
		}}
		surviving := []models.Finding{findingCiting("api:params:read", models.SeverityHigh, "ev-500")}
		out, blocked := blockTurnedAwayDimensions(results, surviving, demoted)

		require.Equal(t, 0, blocked)
		require.Equal(t, models.ConfidenceTested, out[0].Confidence)
	})

	// The demoted finding is still in the same slice, marked unconfirmed. It
	// must not count as a survivor, or the rule would never fire at all.
	t.Run("the demoted finding does not count as its own survivor", func(t *testing.T) {
		results := []models.DimensionResult{{
			CapabilityKey: "api:params:read",
			Dimension:     models.DimensionFunctional,
			Confidence:    models.ConfidenceTested,
		}}
		wasDemoted := findingCiting("api:params:read", models.SeverityHigh, "ev-429")
		wasDemoted.Source = models.FindingSourceUnconfirmed
		out, blocked := blockTurnedAwayDimensions(results, []models.Finding{wasDemoted}, demoted)

		require.Equal(t, 1, blocked)
		require.Equal(t, models.ConfidenceBlocked, out[0].Confidence)
	})

	// blocked and not_applicable already carry no score, and not_applicable in
	// particular is a claim about the capability's surface that this rule has
	// no standing to overwrite (ADR 0050).
	t.Run("a result that already carries no score is untouched", func(t *testing.T) {
		results := []models.DimensionResult{{
			CapabilityKey: "api:params:read",
			Dimension:     models.DimensionFunctional,
			Confidence:    models.ConfidenceNotApplicable,
			BlockedReason: "performance cannot be measured on this surface",
		}}
		out, blocked := blockTurnedAwayDimensions(results, nil, demoted)

		require.Equal(t, 0, blocked)
		require.Equal(t, models.ConfidenceNotApplicable, out[0].Confidence)
		require.Equal(t, "performance cannot be measured on this surface", out[0].BlockedReason)
	})

	t.Run("a dimension nothing was demoted for is untouched", func(t *testing.T) {
		results := []models.DimensionResult{{
			CapabilityKey: "api:notes:list",
			Dimension:     models.DimensionFunctional,
			Confidence:    models.ConfidenceTested,
		}}
		out, blocked := blockTurnedAwayDimensions(results, nil, demoted)

		require.Equal(t, 0, blocked)
		require.Equal(t, models.ConfidenceTested, out[0].Confidence)
	})
}
