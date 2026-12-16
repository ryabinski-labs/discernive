package safety_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/safety"
)

func TestDefaultRulesLoadsEmbeddedData(t *testing.T) {
	rules, err := safety.DefaultRules()

	require.NoError(t, err)
	require.Contains(t, rules.DevHosts, "localhost")
	require.Contains(t, rules.DevHosts, "target-web")
	require.Contains(t, rules.DevHosts, "target-api")
	require.Contains(t, rules.DevHosts, "target-cli")
	require.Contains(t, rules.DevHostSuffixes, ".local")
	require.Contains(t, rules.KnownSaaSProductionDomains, "acme.com")
	require.Contains(t, rules.KnownSaaSProductionDomains, "example.com")
	require.Contains(t, rules.ProductionSubdomainPrefixes, "www")
	require.Contains(t, rules.ProductionSubdomainPrefixes, "api")
	require.NotEmpty(t, rules.DevCIDRs)
}

func TestLoadRulesFromCustomYAML(t *testing.T) {
	yaml := `
dev_hosts:
  - localhost
  - my-custom-dev-box
dev_host_suffixes:
  - .local
dev_cidrs:
  - 127.0.0.0/8
production_subdomain_prefixes:
  - www
production_label_substrings:
  - prod
multi_part_public_suffixes: []
known_saas_production_domains:
  - example.com
`
	rules, err := safety.LoadRules(strings.NewReader(yaml))

	require.NoError(t, err)
	require.Equal(t, []string{"localhost", "my-custom-dev-box"}, rules.DevHosts)
}

func TestLoadRulesFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rules.yaml")
	require.NoError(t, os.WriteFile(path, []byte("dev_hosts:\n  - localhost\n  - a-second-dev-host\n"), 0o600))

	rules, err := safety.LoadRulesFile(path)

	require.NoError(t, err)
	require.Equal(t, []string{"localhost", "a-second-dev-host"}, rules.DevHosts)
}

func TestLoadRulesFileMissingReturnsError(t *testing.T) {
	_, err := safety.LoadRulesFile(filepath.Join(t.TempDir(), "does-not-exist.yaml"))

	require.Error(t, err)
}

func TestLoadRulesRejectsUnknownFields(t *testing.T) {
	_, err := safety.LoadRules(strings.NewReader("dev_hosts: [localhost]\nnot_a_real_field: true\n"))

	require.Error(t, err, "a typo'd field name in the rules file should fail loudly, not be silently ignored")
}
