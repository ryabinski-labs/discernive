package safety_test

// QA-added regression coverage for "production-hostname and
// production-credential refusal" (harness/f338b5c8), on top of
// hostname_test.go, dbconfig_test.go, and rules_test.go. Each check here
// targets a gap between the literal acceptance criteria and what the
// worker's own tests actually exercised:
//
//   - AC1 ("app.acme.com is rejected") was only ever checked with the
//     target passed exactly as written. A caller pulling this value from a
//     form field or a copy-pasted URL commonly carries leading/trailing
//     whitespace; TestCheckHostnameTrimsSurroundingWhitespace proves the
//     heuristic still fires (and still accepts a dev target) once
//     hostnameOf's TrimSpace has stripped it.
//   - AC3 ("a database connection string anywhere in project config")
//     was only ever tested with the connection string as the entire value
//     of a dedicated field (database_url, MYSQL_DSN, ...). A realistic
//     project config also carries connection strings embedded inline
//     inside a larger string — most commonly a seed_command shelling out
//     to psql/mysql with the DSN as an argument.
//     TestCheckProjectConfigCatchesConnectionStringEmbeddedInCommand
//     covers that shape, which regexp.FindString's unanchored match makes
//     work today but nothing exercised.
//   - AC3 nesting depth was only tested two levels deep and through a
//     single container kind at a time (map[string]any, or []any, or
//     map[string]string, never combined). A project-wizard-shaped payload
//     realistically mixes all three — a []any of integration blocks, each
//     a map[string]any, holding a map[string]string of env vars.
//     TestCheckProjectConfigFindsConnectionStringInMixedContainerNesting
//     covers that combined shape three levels deep.
//   - AC4 ("adding a host requires no code change") was only proven for
//     the dev allowlist (DevHosts). The known-SaaS-domain blocklist is the
//     same kind of data-driven list (Rules.KnownSaaSProductionDomains,
//     same YAML file, same README claim: "extending either list is a YAML
//     edit, never a Go change") but nothing proved that side of it.
//     TestCheckHostnameSaaSBlocklistIsDataDriven adds a domain to a copy
//     of the default rules and confirms a subdomain of it — accepted
//     under the unmodified default rules — is rejected once the blocklist
//     entry exists, no Go code touched.
//
// Run with: go test ./internal/safety/... -run TestCheckHostnameTrimsSurroundingWhitespace\|TestCheckProjectConfigCatchesConnectionStringEmbeddedInCommand\|TestCheckProjectConfigFindsConnectionStringInMixedContainerNesting\|TestCheckHostnameSaaSBlocklistIsDataDriven -v

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/safety"
)

// TestCheckHostnameTrimsSurroundingWhitespace proves AC1's mandatory
// examples still resolve correctly when the raw target carries
// leading/trailing whitespace, a realistic shape for a value pulled from a
// form field or a copy-pasted URL.
func TestCheckHostnameTrimsSurroundingWhitespace(t *testing.T) {
	checker := defaultChecker(t)

	t.Run("padded app.acme.com is still rejected", func(t *testing.T) {
		err := checker.CheckHostname("   https://app.acme.com   ")
		require.Error(t, err)
		require.ErrorIs(t, err, apperr.ErrProductionHostname)
	})

	t.Run("padded target-web:7101 is still accepted", func(t *testing.T) {
		err := checker.CheckHostname("\thttp://target-web:7101\n")
		require.NoError(t, err)
	})
}

// TestCheckProjectConfigCatchesConnectionStringEmbeddedInCommand proves
// AC3 holds when the connection string is not the entire value of a
// dedicated field but is embedded inline inside a larger string — the
// shape a seed_command field realistically takes when it shells out to
// psql/mysql/mongosh with the DSN as an argument.
func TestCheckProjectConfigCatchesConnectionStringEmbeddedInCommand(t *testing.T) {
	cfg := map[string]any{
		"seed_command": "psql postgres://admin:hunter2@prod-db.internal:5432/app -f seed.sql",
	}

	err := safety.CheckProjectConfig(context.Background(), cfg)

	require.Error(t, err)
	require.ErrorIs(t, err, apperr.ErrProductionDatabaseCredentials)
	require.Contains(t, err.Error(), "seed_command")
	require.NotContains(t, err.Error(), "hunter2", "the credential must be redacted even when embedded mid-string")
}

// TestCheckProjectConfigFindsConnectionStringInMixedContainerNesting
// proves AC3's "anywhere in project config" holds for a project-wizard-
// shaped payload that combines container kinds — a []any of integration
// blocks, each a map[string]any, holding a map[string]string of env
// vars — rather than only ever nesting one container kind inside itself.
func TestCheckProjectConfigFindsConnectionStringInMixedContainerNesting(t *testing.T) {
	cfg := map[string]any{
		"integrations": []any{
			map[string]any{
				"name": "primary",
				"env": map[string]string{
					"REDIS_URL": "redis://cache.internal:6379",
				},
			},
			map[string]any{
				"name": "db-fallback",
				"env": map[string]string{
					"REPLICA_DSN": "mysql://root:s3cret@replica.internal:3306/app",
				},
			},
		},
	}

	err := safety.CheckProjectConfig(context.Background(), cfg)

	require.Error(t, err)
	require.ErrorIs(t, err, apperr.ErrProductionDatabaseCredentials)
	require.Contains(t, err.Error(), "integrations[1].env.REPLICA_DSN")
	require.NotContains(t, err.Error(), "s3cret")
}

// TestCheckHostnameSaaSBlocklistIsDataDriven rounds out AC4: the worker's
// own TestCheckHostnameAllowlistIsDataDriven proves the dev allowlist side
// is data, but Rules.KnownSaaSProductionDomains is the same kind of list,
// in the same YAML file, under the same README claim ("extending either
// list is a YAML edit, never a Go change") — and nothing proved it. A
// subdomain of an unlisted domain is accepted under the unmodified
// default rules; adding the apex to KnownSaaSProductionDomains in a copy
// of Rules (no new Go type, no new branch) is enough to reject it.
func TestCheckHostnameSaaSBlocklistIsDataDriven(t *testing.T) {
	base, err := safety.DefaultRules()
	require.NoError(t, err)

	const target = "https://portal.mycorp-saas.io"

	before, err := safety.NewChecker(base)
	require.NoError(t, err)
	require.NoError(t, before.CheckHostname(target), "expected the default rules to accept an unlisted domain's subdomain")

	extended := base
	extended.KnownSaaSProductionDomains = append(append([]string{}, base.KnownSaaSProductionDomains...), "mycorp-saas.io")

	after, err := safety.NewChecker(extended)
	require.NoError(t, err)
	err = after.CheckHostname(target)
	require.Error(t, err, "adding the apex domain to KnownSaaSProductionDomains should be enough to reject its subdomain, no code change")
	require.ErrorIs(t, err, apperr.ErrProductionHostname)

	var d apperr.Detailer
	require.ErrorAs(t, err, &d)
	require.Equal(t, safety.RuleKnownSaaSDomain, d.Details()["rule"])
}
