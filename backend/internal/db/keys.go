package db

import "fmt"

// Key prefixes, verbatim from docs/CONVENTIONS.md / docs/PRD.md §8.5. Every
// PK or SK value written by this package starts with exactly one of these.
const (
	prefixTenant                  = "TENANT#"
	prefixProject                 = "PROJECT#"
	prefixRun                     = "RUN#"
	prefixCap                     = "CAP#"
	prefixCapVer                  = "CAPVER#"
	prefixFinding                 = "FINDING#"
	prefixEvent                   = "EVENT#"
	prefixEvidence                = "EVID#"
	prefixUser                    = "USER#"
	prefixGitHubInstallation      = "GITHUB#INSTALLATION#"
	prefixGitHubInstallationOwner = "GITHUBINSTALLATION#"
	prefixIntegration             = "INTEGRATION#"

	// prefixWebAuthnCredential keys a registered passkey under its owning
	// user's tenant partition — PK = TENANT#<id>, SK = WACRED#<user id>#<credential id>.
	// The user id leads the credential id so one Query returns exactly one
	// user's credentials, which is what both the login ceremony and the
	// credential-management screen need.
	prefixWebAuthnCredential = "WACRED#"

	// prefixWebAuthnChallenge keys an in-flight ceremony by the SHA-256 hash
	// of its challenge — PK = SK = WACHAL#<hash> — for the same reason
	// prefixAuthToken is self-keyed: the only lookup is "does this exact
	// challenge exist, and is it still valid", which a self-keyed item
	// answers in one GetItem. Storing the hash rather than the challenge
	// means a leaked table dump cannot replay a ceremony.
	prefixWebAuthnChallenge = "WACHAL#"

	skProfile = "PROFILE"

	// skRunIndex is the sort key of a run's self-index item under its own
	// RUN#<run_id> partition — PK = RUN#<run_id>, SK = INDEX. Not an §8.5
	// entity (same pattern as prefixUserEmail below): the primary Run item
	// is keyed by PROJECT#<id> / RUN#<ts>#<run_id>, so a caller holding
	// only a bare run id (every /runs/{id} route) has no way to address it
	// directly. This item is written once, at enqueue time, and never
	// updated — it resolves a run id to the (project_id, enqueued_at) pair
	// needed to reach the primary item, in one GetItem rather than a scan.
	skRunIndex = "INDEX"

	// prefixUserEmail keys a second item under a User's own tenant
	// partition — PK = TENANT#<id>, SK = USEREMAIL#<normalized email> —
	// carrying only the user_id. It is not an §8.5 entity; it exists so a
	// login-by-email lookup is a plain GetItem rather than a table scan or
	// a third GSI. See docs/adr/0004-auth-token-session-keys.md.
	prefixUserEmail = "USEREMAIL#"

	// prefixAuthToken and prefixSession key magic-link tokens and sessions
	// by the SHA-256 hash of the opaque value they authenticate — PK = SK =
	// <prefix><hash> — rather than being scoped under a tenant or user
	// partition. Neither is an §8.5 entity. See
	// docs/adr/0004-auth-token-session-keys.md for why: the only lookup
	// either ever needs is "does this exact hash exist", which a
	// self-keyed item answers with one GetItem/UpdateItem and no query.
	prefixAuthToken = "AUTHTOKEN#"
	prefixSession   = "SESSION#"

	gsi2StatusPrefix = "STATUS#"

	// gsi1CapabilityVersionPrefix distinguishes a capability-version item's
	// GSI1PK from a run-capability-result's (gsi1PK): both are scoped to one
	// capability, but they are different item kinds — mixing them in the
	// same GSI1 partition would make QueryCapabilityHistory (run score
	// trend) and QueryCapabilityVersions (edit/provenance history) return
	// each other's items. See doc.go.
	gsi1CapabilityVersionPrefix = "CAPHIST#"
)

// tenantPK returns the partition key for a tenant and everything scoped
// directly under it (the tenant profile, and — by convention — its
// projects).
func tenantPK(tenantID string) string {
	return prefixTenant + tenantID
}

// tenantProfileSK is the sort key of the Tenant/PROFILE item.
func tenantProfileSK() string {
	return skProfile
}

// agentDraftIntegrationSK is the sort key of a tenant's single AgentDraft
// integration item — PK = TENANT#<id>, SK = INTEGRATION#AGENTDRAFT.
//
// The provider name is baked into the constant rather than passed in
// because a tenant has exactly one AgentDraft account: AgentDraft routes one
// inbox address per agent, so "which AgentDraft account is this tenant's" has
// a single answer and a fixed sort key makes reading it a GetItem with no
// caller-supplied component to get wrong.
func agentDraftIntegrationSK() string {
	return prefixIntegration + "AGENTDRAFT"
}

// githubPATIntegrationSK is the sort key of a tenant's single account-wide
// GitHub personal access token — PK = TENANT#<id>, SK = INTEGRATION#GITHUBPAT.
//
// It sits beside agentDraftIntegrationSK under the same prefix and for the
// same reason: one answer per tenant, so reading it is a GetItem with no
// caller-supplied component to get wrong. The GitHub *App* installations
// (githubInstallationSK) are a different item kind entirely — a tenant may
// have many of those, and they carry no token at rest.
func githubPATIntegrationSK() string {
	return prefixIntegration + "GITHUBPAT"
}

// webAuthnCredentialSK is the sort key of one registered passkey under its
// owning tenant. Credentials are listed per user, so the user id leads.
func webAuthnCredentialSK(userID, credentialID string) string {
	return prefixWebAuthnCredential + userID + "#" + credentialID
}

// webAuthnCredentialPrefix is the SK prefix that selects every credential
// belonging to one user.
func webAuthnCredentialPrefix(userID string) string {
	return prefixWebAuthnCredential + userID + "#"
}

// webAuthnChallengeKey is the self-key of one in-flight ceremony.
func webAuthnChallengeKey(challengeHash string) string {
	return prefixWebAuthnChallenge + challengeHash
}

// projectSK is the sort key of a Project item under its owning tenant.
func projectSK(projectID string) string {
	return prefixProject + projectID
}

// projectPK returns the partition key for a project and everything scoped
// directly under it (capabilities, runs, findings).
func projectPK(projectID string) string {
	return prefixProject + projectID
}

// capabilitySK is the sort key of a current-capability item under its
// owning project, and of a run-capability-result item under its owning run.
func capabilitySK(capabilityKey string) string {
	return prefixCap + capabilityKey
}

// runSK is the sort key of a Run item under its owning project. Runs sort
// (and therefore list) chronologically because the timestamp leads the run
// id.
func runSK(runTimestamp, runID string) string {
	return fmt.Sprintf("%s%s#%s", prefixRun, runTimestamp, runID)
}

// runPK returns the partition key for a run and everything scoped directly
// under it (run-capability-results, run events, evidence).
func runPK(runID string) string {
	return prefixRun + runID
}

// findingSK is the sort key of a Finding item under its owning project.
func findingSK(fingerprint string) string {
	return prefixFinding + fingerprint
}

// eventSK is the sort key of a Run event item under its owning run. seq is
// zero-padded so lexicographic and numeric order agree up to 10^12 events,
// which a single run will never approach.
func eventSK(seq int64) string {
	return fmt.Sprintf("%s%012d", prefixEvent, seq)
}

// evidenceSK is the sort key of an Evidence item under its owning run.
func evidenceSK(evidenceID string) string {
	return prefixEvidence + evidenceID
}

// userSK is the sort key of a User item under its owning tenant.
func userSK(userID string) string {
	return prefixUser + userID
}

// githubInstallationSK keys a GitHub App installation beneath its owning
// tenant. Installation IDs are immutable GitHub identifiers, not logins.
func githubInstallationSK(installationID string) string {
	return prefixGitHubInstallation + installationID
}

func githubInstallationOwnerPK(installationID string) string {
	return prefixGitHubInstallationOwner + installationID
}

// userEmailIndexSK is the sort key of a user's email-index item under its
// owning tenant. email must already be normalized (lowercased, trimmed) by
// the caller — this function does no normalization itself, so two
// differently-cased spellings of the same address would otherwise collide
// with two different index items instead of one.
func userEmailIndexSK(normalizedEmail string) string {
	return prefixUserEmail + normalizedEmail
}

// authTokenKey is both the PK and the SK of a MagicLinkToken item: the
// token is looked up by nothing but the hash of the raw value the caller
// already holds, so PK and SK carry the identical string rather than
// splitting it across a partition and sort key that would serve no extra
// access pattern here.
func authTokenKey(tokenHash string) string {
	return prefixAuthToken + tokenHash
}

// sessionKey is both the PK and the SK of a Session item, for the same
// reason authTokenKey is: the only access pattern is "does this exact
// bearer token hash exist".
func sessionKey(tokenHash string) string {
	return prefixSession + tokenHash
}

// gsi1PK is GSI1's partition key: one capability, scoped to its project.
func gsi1PK(projectID, capabilityKey string) string {
	return fmt.Sprintf("%s%s#%s%s", prefixProject, projectID, prefixCap, capabilityKey)
}

// gsi2PK is GSI2's partition key: the run queue for one status.
func gsi2PK(status string) string {
	return gsi2StatusPrefix + status
}

// capabilityVersionSK is the sort key of a capability-version item under its
// owning project. versionID disambiguates two mutations recorded at the same
// timestamp.
func capabilityVersionSK(capabilityKey, timestamp, versionID string) string {
	return fmt.Sprintf("%s%s#%s#%s", prefixCapVer, capabilityKey, timestamp, versionID)
}

// gsi1CapabilityVersionPK is GSI1's partition key for a capability's
// edit/provenance history — deliberately distinct from gsi1PK (run score
// trend) so the two item kinds never mix in one GSI1 partition.
func gsi1CapabilityVersionPK(projectID, capabilityKey string) string {
	return gsi1CapabilityVersionPrefix + gsi1PK(projectID, capabilityKey)
}
