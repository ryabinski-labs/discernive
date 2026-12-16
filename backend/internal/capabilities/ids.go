package capabilities

import (
	"encoding/base64"
	"strings"
)

// idSep joins a project id and a capability_key before base64url-encoding
// the pair into the single opaque token PATCH/DELETE /capabilities/{capId},
// POST /capabilities/{capId}/restore and GET /capabilities/{capId}/history
// address a capability by. Capabilities are stored per-project (PK =
// PROJECT#<id>, SK = CAP#<key> — see internal/db/capability.go), with no
// index resolving a bare capability_key alone back to its project, so the
// id this package hands out to a client already carries the project it
// belongs to (the same reasoning internal/reports.FindingID uses). Unlike
// FindingID, this can't just join the two halves with a plain separator and
// use the result as-is: a capability_key follows the surface:group:verb-noun
// pattern (§6.6, ADR 0032) and the schema still tolerates a "/" in the group
// segment for maps captured before that constraint existed, e.g. the legacy
// "web:/login:magic-link-signin" — and net/http's enhanced ServeMux matches
// {capId} against a single path
// segment, so an un-encoded "/" in the id would silently break routing
// (404, not a clean error) rather than reaching the handler. Base64url-
// encoding the joined pair keeps the opaque id a single path segment
// regardless of what either half contains.
const idSep = "::"

// ID builds the opaque id this package's {capId}-addressed routes accept
// for one capability.
func ID(projectID, capabilityKey string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(projectID + idSep + capabilityKey))
}

// ParseID reverses ID. ok is false for any string that isn't a valid
// base64url encoding of "<project-id>::<capability-key>" with both halves
// non-empty — callers treat that identically to "not found" rather than
// leaking which half was malformed.
func ParseID(id string) (projectID, capabilityKey string, ok bool) {
	decoded, err := base64.RawURLEncoding.DecodeString(id)
	if err != nil {
		return "", "", false
	}
	before, after, found := strings.Cut(string(decoded), idSep)
	if !found || before == "" || after == "" {
		return "", "", false
	}
	return before, after, true
}
