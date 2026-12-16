package safety

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strings"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Rule names a heuristic this package matched, returned in a rejection
// error's details so a caller (and a test) can assert on exactly which
// heuristic fired.
const (
	// RuleKnownSaaSDomain: the host's registrable domain is on the
	// known-SaaS-production-domain blocklist.
	RuleKnownSaaSDomain = "known_saas_production_domain"

	// RuleApexDomain: the host is the bare apex of a registered domain —
	// no subdomain at all. Off by default; see Rules.RefuseApexDomains.
	RuleApexDomain = "apex_domain"

	// RuleProductionSubdomainPrefix: the host's leftmost label is a
	// conventional production entry point ("www", "api").
	RuleProductionSubdomainPrefix = "production_subdomain_prefix"

	// RuleProductionLabel: some label of the host contains a
	// production-looking substring ("prod", "production", "live").
	RuleProductionLabel = "production_label"
)

// sampleTargetHint is appended to every hostname rejection: how to point
// this project at a sample target instead, per AC2.
const sampleTargetHint = "point this project at a sample target instead " +
	"(http://target-web:7101, http://target-api:7102, http://target-cli:7103, " +
	"or http://localhost:<port>), or, if this host genuinely is a " +
	"non-production environment, add it to the dev allowlist in " +
	"backend/internal/safety/rulesdata/default_rules.yaml"

// Checker evaluates targets against a fixed Rules set. Build one with
// NewChecker; it is safe for concurrent use (it never mutates its rules
// after construction).
type Checker struct {
	rules Rules
	cidrs []*net.IPNet
}

// NewChecker builds a Checker from rules, pre-parsing its CIDR list once.
// It returns an error if any DevCIDRs entry is not a valid CIDR.
func NewChecker(rules Rules) (*Checker, error) {
	cidrs := make([]*net.IPNet, 0, len(rules.DevCIDRs))
	for _, c := range rules.DevCIDRs {
		_, n, err := net.ParseCIDR(c)
		if err != nil {
			return nil, fmt.Errorf("safety: invalid dev CIDR %q: %w", c, err)
		}
		cidrs = append(cidrs, n)
	}
	return &Checker{rules: rules, cidrs: cidrs}, nil
}

// CheckHostname refuses raw (a bare host, a "host:port" pair, or a full
// URL) when it looks like a production target and is not on the dev
// allowlist. It returns nil when raw is acceptable.
//
// A raw value that cannot be parsed as a host at all returns an error
// wrapping apperr.ErrInvalidInput — that is a malformed-input problem, not
// a production-hostname one, and gets a different error code.
//
// A rejection returns an error wrapping apperr.ErrProductionHostname whose
// message names the matched rule (see the Rule* constants) and explains
// how to point at a sample target instead (AC2).
func (c *Checker) CheckHostname(raw string) error {
	host, err := hostnameOf(raw)
	if err != nil {
		return apperr.WithDetails(
			fmt.Errorf("safety: %w: cannot parse %q as a target host", apperr.ErrInvalidInput, raw),
			map[string]any{"target": raw},
		)
	}

	if c.isDevAllowed(host) {
		return nil
	}

	if rule, matched, ok := c.matchProductionRule(host); ok {
		return newHostnameError(host, rule, matched)
	}

	return nil
}

// hostnameOf extracts and lowercases the host from raw, which may be a
// bare host, a "host:port" pair, or a full URL. It deliberately accepts
// inputs without a scheme (net/url otherwise treats "host:port" as
// scheme "host") by defaulting to "//" so url.Parse always treats the
// input as authority, never as a scheme+opaque pair.
func hostnameOf(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("empty target")
	}

	candidate := trimmed
	if !strings.Contains(candidate, "//") {
		candidate = "//" + candidate
	}

	u, err := url.Parse(candidate)
	if err != nil {
		return "", err
	}
	host := u.Hostname()
	if host == "" {
		return "", fmt.Errorf("no host in %q", raw)
	}

	// A trailing "." (or several) makes an FQDN like "acme.com." — an
	// RFC 1035-legal, semantically identical form of "acme.com" that DNS
	// resolvers treat the same way. Strip it before any rule evaluation so
	// it can never be used to slip a production host past the apex/SaaS
	// domain checks, which split on "." and would otherwise see a
	// trailing empty label (or, worse, silently compute the wrong
	// registrable domain).
	host = strings.TrimRight(host, ".")

	return strings.ToLower(host), nil
}

// Hostname returns the normalized hostname from a target URL. It is shared by
// the production-target allowlist so its exact-host comparison cannot disagree
// with CheckHostname's URL parsing or trailing-dot handling.
func Hostname(raw string) (string, error) {
	return hostnameOf(raw)
}

// IsPublicTargetURL reports whether raw is an HTTP(S) URL for a host safe to accept for an
// operator-authorized production target. It rejects literal private, loopback,
// link-local, multicast, carrier-grade NAT, cluster, and metadata names.
func IsPublicTargetURL(ctx context.Context, raw string) bool {
	parsed, err := url.ParseRequestURI(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil {
		return false
	}
	host := parsed.Hostname()
	if _, err := netip.ParseAddr(host); err == nil {
		return IsPublicTargetHost(host)
	}
	if !IsPublicTargetHost(host) {
		return false
	}
	addresses, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(addresses) == 0 {
		return false
	}
	for _, address := range addresses {
		if !IsPublicTargetHost(address.String()) {
			return false
		}
	}
	return true
}

// IsPublicTargetHost evaluates a normalized hostname. It is exposed separately
// so network callers can validate a resolved or parsed host without reparsing.
func IsPublicTargetHost(host string) bool {
	if addr, err := netip.ParseAddr(host); err == nil {
		carrierGradeNAT := netip.MustParsePrefix("100.64.0.0/10")
		return addr.IsGlobalUnicast() && !addr.IsPrivate() && !addr.IsLoopback() && !addr.IsLinkLocalUnicast() && !carrierGradeNAT.Contains(addr)
	}

	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if host == "localhost" || host == "metadata.google.internal" || !strings.Contains(host, ".") {
		return false
	}
	return !strings.HasSuffix(host, ".local") && !strings.HasSuffix(host, ".localhost") && !strings.HasSuffix(host, ".internal") && !strings.HasSuffix(host, ".svc") && !strings.HasSuffix(host, ".cluster.local")
}

// isDevAllowed reports whether host is on the dev allowlist: an exact
// DevHosts entry, a DevHostSuffixes match, or an address inside a
// DevCIDRs range.
func (c *Checker) isDevAllowed(host string) bool {
	for _, h := range c.rules.DevHosts {
		if strings.EqualFold(host, h) {
			return true
		}
	}
	for _, suffix := range c.rules.DevHostSuffixes {
		if strings.HasSuffix(host, strings.ToLower(suffix)) {
			return true
		}
	}
	if ip := net.ParseIP(host); ip != nil {
		for _, n := range c.cidrs {
			if n.Contains(ip) {
				return true
			}
		}
	}
	return false
}

// matchProductionRule checks host against every production heuristic, in
// priority order (most specific/informative first), and reports the first
// rule that matches along with the fragment of host that triggered it.
func (c *Checker) matchProductionRule(host string) (rule, matched string, ok bool) {
	if domain, saas := c.knownSaaSDomain(host); saas {
		return RuleKnownSaaSDomain, domain, true
	}

	if c.rules.RefuseApexDomains {
		if domain, isDomain := c.registrableDomain(host); isDomain && domain == host {
			return RuleApexDomain, domain, true
		}
	}

	labels := strings.Split(host, ".")
	if len(labels) >= 2 {
		for _, prefix := range c.rules.ProductionSubdomainPrefixes {
			if strings.EqualFold(labels[0], prefix) {
				return RuleProductionSubdomainPrefix, labels[0], true
			}
		}
	}

	for _, label := range labels {
		for _, substr := range c.rules.ProductionLabelSubstrings {
			if substr != "" && strings.Contains(label, strings.ToLower(substr)) {
				return RuleProductionLabel, label, true
			}
		}
	}

	return "", "", false
}

// knownSaaSDomain reports whether host's registrable domain is on the
// KnownSaaSProductionDomains blocklist.
func (c *Checker) knownSaaSDomain(host string) (domain string, ok bool) {
	reg, isDomain := c.registrableDomain(host)
	if !isDomain {
		return "", false
	}
	for _, d := range c.rules.KnownSaaSProductionDomains {
		if strings.EqualFold(reg, d) {
			return reg, true
		}
	}
	return "", false
}

// registrableDomain computes host's registrable ("apex") domain: normally
// its last two labels, or its last three when the last two match a
// MultiPartPublicSuffixes entry (e.g. "co.uk"). It reports false for IP
// addresses and single-label hosts, which have no registrable domain.
func (c *Checker) registrableDomain(host string) (domain string, ok bool) {
	if net.ParseIP(host) != nil {
		return "", false
	}

	labels := strings.Split(host, ".")
	if len(labels) < 2 {
		return "", false
	}

	n := 2
	if len(labels) >= 3 {
		lastTwo := strings.Join(labels[len(labels)-2:], ".")
		for _, suffix := range c.rules.MultiPartPublicSuffixes {
			if strings.EqualFold(lastTwo, suffix) {
				n = 3
				break
			}
		}
	}

	return strings.Join(labels[len(labels)-n:], "."), true
}

// newHostnameError builds the AC2 rejection error: apperr.ErrProductionHostname,
// wrapped with a message naming host, the matched rule, and the matched
// fragment, plus the sample-target remediation hint, and structured
// details for a programmatic caller.
func newHostnameError(host, rule, matched string) error {
	msg := fmt.Sprintf(
		"refusing production-looking target %q (matched rule %q on %q); %s",
		host, rule, matched, sampleTargetHint,
	)
	// WithMessage, not just the wrap: this text is the whole point of the
	// refusal — an operator who is told only "that looks like production"
	// cannot tell which rule fired or what to change, and internal/routes
	// shows a mapped error's own message only when one was attached for a
	// reader. Nothing in it is sensitive: host and matched fragment came from
	// the caller's own request, and the rule name is in the checked-in rule
	// set.
	return apperr.WithDetails(
		apperr.WithMessage(fmt.Errorf("%w: %s", apperr.ErrProductionHostname, msg), msg),
		map[string]any{
			"host":  host,
			"rule":  rule,
			"match": matched,
		},
	)
}
