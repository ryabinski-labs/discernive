package routes

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/auth"
)

// agentEmails holds the addresses whose sessions belong to this platform's own
// automation rather than to a person — see config.AuthAgentEmails.
//
// Empty in every deployment that is not a target of itself, which is all of
// them but one, and costs a length check on the way past.
var agentEmails map[string]struct{}

// ConfigureAgentEmails wires the withholding below to deployment config.
// Called once at startup alongside ConfigureRuns.
func ConfigureAgentEmails(emails []string) {
	set := make(map[string]struct{}, len(emails))
	for _, email := range emails {
		if normalized := strings.ToLower(strings.TrimSpace(email)); normalized != "" {
			set[normalized] = struct{}{}
		}
	}
	agentEmails = set
}

// withheldFromAgent reports whether this request's session is one a run holds,
// and if so refuses it — writing the response, so the caller returns. `action`
// names what was refused, in the sentence "A run may not <action>."
//
// The tenant is single (docs/adr/0004), so the session a magic-link run signs
// in with is a full member of the real tenant, and every write below is an
// ordinary capability of the product it would be testing. That is the whole
// problem: a run pointed at this platform is pointed at the control plane that
// owns every other project. Left open, it could start runs — including of the
// project it is itself running, each claiming a runner pod on a cluster ADR
// 0042 already measured as short of CPU — or rewrite the credentials, base URL,
// or production authorization of somebody's real project, or strike out their
// capability map. There is no DELETE /projects and no undo for a PATCH, so the
// damage would not be recoverable through the API that caused it, and it would
// arrive in the report looking like ordinary product testing.
//
// So the line is: an agent session may observe, and may not mutate. Every GET
// stays reachable, because a run that cannot read the product it was pointed at
// measures nothing, and reads are what its findings are made of. This is
// deliberately wider than the recursion guard it grew out of — the first
// version withheld run control alone, on the theory that recursion was the only
// reach that mattered, which was only true while nobody had checked what else a
// tenant member can write.
//
// ErrForbidden, and never ErrNotFound: the run should record this capability as
// refused by policy, with a message that says which policy, rather than file a
// finding that the endpoint is broken.
func withheldFromAgent(w http.ResponseWriter, r *http.Request, action string) bool {
	if len(agentEmails) == 0 {
		return false
	}
	user, ok := auth.UserFromContext(r.Context())
	if !ok {
		return false
	}
	if _, isAgent := agentEmails[strings.ToLower(strings.TrimSpace(user.Email))]; !isAgent {
		return false
	}
	WriteError(w, fmt.Errorf("routes: %s withheld from agent session: %w", action,
		apperr.WithMessage(apperr.ErrForbidden,
			fmt.Sprintf("This session belongs to a test run. A run may not %s.", action))))
	return true
}
