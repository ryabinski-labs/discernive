package reports

import "strings"

// findingIDSep joins a project id and a finding fingerprint into the single
// opaque token GET /findings/{id} addresses a finding by. Findings are
// stored per-project (PK = PROJECT#<id>, SK = FINDING#<fingerprint> — see
// internal/db/finding.go), with no index resolving a bare fingerprint alone
// back to its project, so the id this package hands out to a client already
// carries the project it belongs to. Project ids are platform-generated hex
// (internal/db.newID) and fingerprints are hash-derived — neither is
// expected to ever contain this separator.
const findingIDSep = "::"

// FindingID builds the opaque id GET /findings/{id} accepts for one
// finding.
func FindingID(projectID, fingerprint string) string {
	return projectID + findingIDSep + fingerprint
}

// ParseFindingID reverses FindingID. ok is false for any string that isn't
// exactly "<project-id>::<fingerprint>" with both halves non-empty — the
// caller (GetFinding) treats that identically to "not found" rather than
// leaking which half was malformed.
func ParseFindingID(id string) (projectID, fingerprint string, ok bool) {
	before, after, found := strings.Cut(id, findingIDSep)
	if !found || before == "" || after == "" {
		return "", "", false
	}
	return before, after, true
}
