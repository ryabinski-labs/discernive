package dispatch

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// A project's credentials are named and valued by the customer. `cmd.Env` is
// assembled as `append(runnerEnvironment(), additionalEnv...)` and os/exec
// keeps the *last* value for a duplicate key, so any name the platform also
// sets is not a collision the platform wins -- it is an override the customer
// wins. These tests pin the refusal for every variable runnerEnvironment can
// set.
func TestCredentialEnv_RefusesEveryNameTheRunnerEnvironmentSets(t *testing.T) {
	for _, name := range runnerEnvKeys() {
		t.Run(name, func(t *testing.T) {
			_, err := credentialEnv(map[string]string{name: "customer-supplied"})
			require.Error(t, err, "%s is set by runnerEnvironment and must not be definable by a project", name)
			require.Contains(t, err.Error(), name)
			require.Contains(t, err.Error(), "reserved")
		})
	}
}

// The one that turns a paid run into a fabricated report. Production sets
// RUNNER_REQUIRE_LIVE_MODEL=true precisely because, without it, a runner that
// cannot reach the model replays committed fixtures and every run comes back
// green having tested nothing -- see infra/kubernetes/production/runner.yml.
// A project credential of that name put the customer on the other side of
// that switch.
func TestCredentialEnv_RefusesTheLiveModelGuard(t *testing.T) {
	_, err := credentialEnv(map[string]string{"RUNNER_REQUIRE_LIVE_MODEL": "false"})

	require.ErrorContains(t, err, "RUNNER_REQUIRE_LIVE_MODEL")
}

// The prefix rule, so a variable added to the runner later is refused before
// anyone remembers to list it -- mirroring the TARGET_ rule already here.
func TestCredentialEnv_RefusesTheRunnerPrefixWholesale(t *testing.T) {
	for _, name := range []string{"RUNNER_NOT_YET_INVENTED", "RUNNER_INJECTED_CREDENTIAL_NAMES", "runner_lowercase"} {
		_, err := credentialEnv(map[string]string{name: "x"})
		require.ErrorContains(t, err, "reserved", "%s must be refused", name)
	}
}

// The refusal must not widen into ordinary credentials: a project that names
// its target's test account is the entire point of FR-2.1.
func TestCredentialEnv_StillInjectsAnOrdinaryCredential(t *testing.T) {
	env, err := credentialEnv(map[string]string{"ACME_STAGING_PASSWORD": "s3cret", "API_TOKEN": "t0ken"})

	require.NoError(t, err)
	require.Equal(t, []string{"ACME_STAGING_PASSWORD=s3cret", "API_TOKEN=t0ken"}, env)
	require.False(t, strings.Contains(strings.Join(env, " "), "RUNNER_"))
}
