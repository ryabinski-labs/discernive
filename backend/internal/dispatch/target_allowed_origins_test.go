package dispatch

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// ADR 0051 at the seam where it reaches the runner. The runner cannot ask the
// control plane what a project attested — it gets one env block at exec — so
// if the allowlist does not travel here, a capability's origin is decided by a
// model with nothing checking it, or (the safe failure, and the one that
// actually happens) never honored at all and the whole change is inert.
func TestTargetEnvVars_ForwardsTheAttestedOrigins(t *testing.T) {
	env := targetEnvVars(db.Project{
		BaseURL:           "https://app.example-app.test/",
		APIBaseURL:        "https://mbx.example-app.test",
		AllowedOrigins:    []string{"https://bootstrap.example-app.test", "https://publish.example-app.test"},
		TargetEnvironment: "non_production",
	})
	require.Contains(t, env, "TARGET_ALLOWED_ORIGINS=https://bootstrap.example-app.test,https://publish.example-app.test")
}

// Absent, not present and empty. TARGET_ALLOWED_ORIGINS="" is the shape that
// silently narrows a run instead of failing loudly, and it is the exact
// mistake TARGET_API_BASE_URL's own test exists to prevent.
func TestTargetEnvVars_OmitsTheAllowlistWhenTheProjectHasNone(t *testing.T) {
	env := targetEnvVars(db.Project{
		BaseURL:           "https://app.example-app.test/",
		TargetEnvironment: "non_production",
	})
	for _, entry := range env {
		require.NotContains(t, entry, "TARGET_ALLOWED_ORIGINS",
			"a single-origin project must send no allowlist at all, not an empty one")
	}
}

// A comma is the separator, so an origin containing one would split into two
// entries the operator never attested. No legal origin contains a comma, but
// "no legal value contains the separator" is exactly the assumption that
// stops being true later, so it is refused here rather than assumed.
func TestTargetEnvVars_DropsAnOriginContainingTheSeparator(t *testing.T) {
	env := targetEnvVars(db.Project{
		BaseURL:           "https://app.example-app.test/",
		AllowedOrigins:    []string{"https://bootstrap.example-app.test", "https://a.test,https://b.test"},
		TargetEnvironment: "non_production",
	})
	require.Contains(t, env, "TARGET_ALLOWED_ORIGINS=https://bootstrap.example-app.test")
}
