package runs

// A run the target turned away has measured nothing.
//
// Two responses say "not you, not now" and say nothing whatever about the
// product: a 429 from a rate limiter, and a 401/403 to a call this run made
// with no session attached. Both are the target working correctly. Both were
// being written up as defects — Example disproved one of each in run
// e315b7bb, a High against a correct 429 with a Retry-After, and a Critical
// against a flow the run could not authenticate its way into.
//
// The check reads db.EvidenceCall, which the runner writes at the point it
// performs the call and the model never touches (docs/CONVENTIONS.md hard
// invariant 10). So this is the platform reading its own record of what
// happened, not a second opinion on the model's prose — the same standing
// causeIsSupported has, in the same place, for the same reason.
//
// # What it deliberately cannot see
//
// EvidenceCall carries no headers, on purpose: request headers hold the run's
// session and its injected credentials, and they are rendered verbatim rather
// than passed through internal/redact. So Retry-After is not readable here and
// the 429 rule does not require it. The cost is real and small — "this API
// rate-limits without telling you when to come back" stops being a scored
// finding and becomes an unconfirmed observation. The runner sees the header
// and says so at the point of the call (runner/src/tools/http-capture.ts);
// this layer holds the floor.

import (
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
)

// The blocked-reason codes this rule files a coverage gap under. Both are
// platform-owned in the report's gap grouping: neither is a fact about the
// product, and a reader who sees them should be told to give the run a
// credential or a longer leash, not to go and fix an endpoint.
const (
	blockedReasonRateLimited     = "rate_limited"
	blockedReasonIdentityNotSent = "identity_not_sent"
)

// blockedReasonText is the sentence each code travels with. Written here
// rather than by a producer because reports.disclosableBlockedReasons shows
// a reason's text to the customer only when the platform wrote it.
var blockedReasonText = map[string]string{
	blockedReasonRateLimited: "the target rate-limited this run (HTTP 429), so its answer describes our request rate rather than the product; " +
		"nothing about this capability was measured",
	blockedReasonIdentityNotSent: "this run called the capability with no session attached and was refused (HTTP 401/403), which is the target behaving correctly; " +
		"nothing about this capability was measured",
}

// dimensionSlot is the (capability, dimension) pair internal/scoring groups
// findings by when it anchors a dimension score. The rule below has to work
// in exactly those terms: a dimension is anchored from every finding on that
// pair, so "did anything survive" is a question about the pair and not about
// any one finding.
type dimensionSlot struct {
	CapabilityKey string
	Dimension     models.Dimension
}

// turnedAwayReason names the code for a call that refused this run without
// exercising the product, or "" for a call that reached it.
//
// Both branches are narrow on purpose, and the narrowness is the whole value:
//
//   - 429 regardless of auth mode. A throttle refuses a recognised caller as
//     readily as an anonymous one.
//   - 401/403 only where the record says the call carried no session.
//     Authenticated is a *bool precisely so "no session" and "this runner
//     never recorded the auth mode" stay different facts, and an authenticated
//     403 is the opposite finding — a product refusing an identity it issued
//     itself, which is exactly what a customer is paying to hear about.
//
// The pointer earns its keep on a real case rather than a hypothetical one:
// browser_request omits Authenticated deliberately, because the page's own
// client decides what to attach and this process never sees it
// (runner/src/tools/browser.ts). So a 401 from inside the product's page is
// left alone here, where the self-provisioned auth policy already handles it,
// while a 429 from that same tool is still a throttle and is still caught.
func turnedAwayReason(call *db.EvidenceCall) string {
	if call == nil {
		return ""
	}
	if call.Status == 429 {
		return blockedReasonRateLimited
	}
	if call.Status != 401 && call.Status != 403 {
		return ""
	}
	if call.Authenticated == nil || *call.Authenticated {
		return ""
	}
	return blockedReasonIdentityNotSent
}

// recordedCallsByRef indexes a hand-off's evidence by the id a finding cites.
func recordedCallsByRef(evidence []handoffEvidence) map[string]*db.EvidenceCall {
	calls := make(map[string]*db.EvidenceCall, len(evidence))
	for _, item := range evidence {
		calls[item.EvidenceID] = item.Call
	}
	return calls
}

// findingRestsOnlyOnBeingTurnedAway reports whether every artifact a finding
// cites is this run being refused, and under which code.
//
// "Every" is meant literally, and the function is conservative in both
// directions a ref can be unhelpful. An artifact with no recorded status — a
// screenshot, a doc excerpt, a captured log — is an observation this rule
// cannot read and may well show a broken page on its own; a ref naming
// nothing in the hand-off is not a record at all. Either one carries the
// finding rather than being ignored, because demoting on evidence nobody
// looked at would be the same mistake pointed the other way: the platform
// deciding the product is fine, from something it never read.
func findingRestsOnlyOnBeingTurnedAway(finding models.Finding, calls map[string]*db.EvidenceCall) (string, bool) {
	if len(finding.Evidence) == 0 {
		return "", false
	}
	reason := ""
	for _, item := range finding.Evidence {
		call, recorded := calls[item.Ref]
		if !recorded {
			return "", false
		}
		code := turnedAwayReason(call)
		if code == "" {
			return "", false
		}
		// Ties sort, so one hand-off always reports the same reason for the
		// same finding — blockedReasonSummary resolves its own tie this way,
		// and a detail that flips between reads reads as a bug.
		if reason == "" || code < reason {
			reason = code
		}
	}
	return reason, true
}

// demoteTurnedAwayFindings marks every finding that rests only on being
// turned away as unconfirmed, and reports the slots it changed.
//
// Demoted, not dropped, for the reason demoteUnsupportedCauses gives: the
// observation may be worth a reader's time — an API that throttles a single
// sequential caller is worth knowing about — and internal/scoring already
// excludes an unconfirmed finding from every score while still reporting it
// (FR-3.3). What it loses is the one thing it never earned: a severity that
// moves a number.
func demoteTurnedAwayFindings(findings []models.Finding, evidence []handoffEvidence) ([]models.Finding, map[dimensionSlot]string) {
	calls := recordedCallsByRef(evidence)
	out := make([]models.Finding, len(findings))
	copy(out, findings)
	demoted := map[dimensionSlot]string{}
	for i := range out {
		if out[i].Source == models.FindingSourceUnconfirmed {
			continue
		}
		reason, only := findingRestsOnlyOnBeingTurnedAway(out[i], calls)
		if !only {
			continue
		}
		out[i].Source = models.FindingSourceUnconfirmed
		slot := dimensionSlot{CapabilityKey: out[i].CapabilityKey, Dimension: out[i].Dimension}
		if existing, seen := demoted[slot]; !seen || reason < existing {
			demoted[slot] = reason
		}
	}
	return out, demoted
}

// blockTurnedAwayDimensions rewrites every dimension result whose findings
// were all demoted above into a blocked result, and reports how many.
//
// This half is the one that is easy to leave out, and leaving it out is worse
// than the bug it fixes. scoring.anchorScore reads a dimension's score off the
// severity mix of its findings and returns 5 when there are none, so removing
// the last scored finding from a dimension publishes a *perfect* score for a
// capability the run was refused at. Trading a fabricated defect for a
// fabricated pass is a bad trade: a reader can argue with a defect they can
// see, and hard invariant 6 exists because absence must never read as passing.
//
// It fires only where nothing else survives on the pair. A dimension that
// still holds one real finding is anchored by that finding, which is correct
// and needs no help from here.
func blockTurnedAwayDimensions(results []models.DimensionResult, findings []models.Finding, demoted map[dimensionSlot]string) ([]models.DimensionResult, int) {
	if len(demoted) == 0 {
		return results, 0
	}
	survived := make(map[dimensionSlot]bool, len(findings))
	for _, f := range findings {
		if f.Source == models.FindingSourceUnconfirmed {
			continue
		}
		survived[dimensionSlot{CapabilityKey: f.CapabilityKey, Dimension: f.Dimension}] = true
	}

	out := make([]models.DimensionResult, len(results))
	copy(out, results)
	blocked := 0
	for i := range out {
		// blocked and not_applicable already carry no score, and
		// not_applicable is a claim about the capability's surface (ADR 0050)
		// that this rule has no standing to overwrite.
		if !out[i].Confidence.Scores() {
			continue
		}
		slot := dimensionSlot{CapabilityKey: out[i].CapabilityKey, Dimension: out[i].Dimension}
		reason, wasDemoted := demoted[slot]
		if !wasDemoted || survived[slot] {
			continue
		}
		blocked++
		out[i].Confidence = models.ConfidenceBlocked
		out[i].BlockedReason = fmt.Sprintf("%s: %s", reason, blockedReasonText[reason])
	}
	return out, blocked
}
