package safety

import (
	"embed"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"gopkg.in/yaml.v3"
)

//go:embed rulesdata/default_rules.yaml
var defaultRulesFS embed.FS

// Rules is the data-driven configuration for the hostname heuristics in
// this package. Every field is plain data loaded from YAML — see
// DefaultRules and LoadRules — so extending any list (allowlisting a new
// dev host, blocking a new SaaS domain) is a config edit, never a code
// change.
type Rules struct {
	// DevHosts are exact hostnames (case-insensitive, port ignored) that
	// are always treated as non-production.
	DevHosts []string `yaml:"dev_hosts"`

	// DevHostSuffixes are hostname suffixes (e.g. ".local") that are
	// always treated as non-production.
	DevHostSuffixes []string `yaml:"dev_host_suffixes"`

	// DevCIDRs are IP ranges that are always treated as non-production
	// (loopback, RFC1918).
	DevCIDRs []string `yaml:"dev_cidrs"`

	// ProductionSubdomainPrefixes are leftmost host labels (e.g. "www",
	// "api") that mark a host as production-looking.
	ProductionSubdomainPrefixes []string `yaml:"production_subdomain_prefixes"`

	// ProductionLabelSubstrings are substrings (e.g. "prod", "live") that,
	// found in any host label, mark the host as production-looking.
	ProductionLabelSubstrings []string `yaml:"production_label_substrings"`

	// MultiPartPublicSuffixes are two-label public suffixes (e.g.
	// "co.uk") used to compute a three-label registrable/apex domain
	// instead of the usual two.
	MultiPartPublicSuffixes []string `yaml:"multi_part_public_suffixes"`

	// KnownSaaSProductionDomains are registrable domains that are always
	// treated as production, at the apex or at any subdomain.
	KnownSaaSProductionDomains []string `yaml:"known_saas_production_domains"`

	// RefuseApexDomains turns the apex-domain heuristic on: when true, the
	// bare apex of any registered domain is treated as production purely
	// because it carries no subdomain.
	//
	// It defaults to false — including for an operator's existing rules
	// file that predates this field — because unlike every other rule
	// here, this one matches on the absence of evidence. The SaaS
	// blocklist names domains known to be production; the prefix and label
	// rules match something the host actually says about itself. "It has
	// no subdomain" says nothing: a company's whole staging environment
	// can live at a second registered domain, and that shape is refused
	// with no way to proceed, while the operator has already declared the
	// environment on the project itself. Leave that declaration to the
	// operator and keep the heuristics to hosts that advertise production.
	RefuseApexDomains bool `yaml:"refuse_apex_domains"`
}

// DefaultRules returns the built-in rule set embedded from
// rulesdata/default_rules.yaml at build time.
func DefaultRules() (Rules, error) {
	f, err := defaultRulesFS.Open("rulesdata/default_rules.yaml")
	if err != nil {
		return Rules{}, fmt.Errorf("safety: opening embedded default rules: %w", err)
	}
	defer func() { _ = f.Close() }()

	return LoadRules(f)
}

// LoadRules parses Rules from r (YAML). It does not merge with
// DefaultRules — a caller who wants "the defaults plus one extra host"
// starts from a copy of rulesdata/default_rules.yaml and edits it, so the
// full rule set is always visible in one file.
func LoadRules(r io.Reader) (Rules, error) {
	var rules Rules
	dec := yaml.NewDecoder(r)
	dec.KnownFields(true)
	if err := dec.Decode(&rules); err != nil {
		return Rules{}, fmt.Errorf("safety: parsing rules: %w", err)
	}
	return rules, nil
}

// LoadRulesFile reads and parses Rules from a file on disk — the override
// path for an operator (or a future config-wired env var) who wants a
// different dev allowlist / SaaS blocklist than the built-in default,
// without touching this package's Go code.
func LoadRulesFile(path string) (Rules, error) {
	f, err := os.Open(filepath.Clean(path)) //nolint:gosec // G304: path is an operator-supplied local config file path (CLI flag/future env var), never request/user input; filepath.Clean neutralizes traversal artifacts
	if err != nil {
		return Rules{}, fmt.Errorf("safety: opening rules file %s: %w", path, err)
	}
	defer func() { _ = f.Close() }()

	return LoadRules(f)
}
