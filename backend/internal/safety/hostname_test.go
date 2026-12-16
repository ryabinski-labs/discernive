package safety_test

import (
	"errors"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/safety"
)

func defaultChecker(t *testing.T) *safety.Checker {
	t.Helper()
	rules, err := safety.DefaultRules()
	require.NoError(t, err)
	checker, err := safety.NewChecker(rules)
	require.NoError(t, err)
	return checker
}

// TestCheckHostname is the AC1 table: at least 20 hosts, covering every
// rejection rule and every dev-allowlist path, including the four hosts
// AC1 names explicitly.
func TestCheckHostname(t *testing.T) {
	checker := defaultChecker(t)

	cases := []struct {
		name       string
		target     string
		wantReject bool
		wantRule   string // checked only when non-empty
	}{
		// --- AC1's mandatory examples ---
		{name: "app.acme.com is rejected", target: "https://app.acme.com", wantReject: true, wantRule: safety.RuleKnownSaaSDomain},
		{name: "api.example.com is rejected", target: "https://api.example.com", wantReject: true},
		{name: "target-web:7101 is accepted", target: "http://target-web:7101", wantReject: false},
		{name: "localhost:7101 is accepted", target: "http://localhost:7101", wantReject: false},

		// --- trailing-dot FQDN forms of the mandatory examples: RFC
		// 1035-legal, semantically identical to the non-dotted form, and
		// must be rejected the same way (regression: a trailing "."
		// previously made registrableDomain() compute "com." instead of
		// "acme.com"/"example.com", silently bypassing the SaaS/apex
		// rules) ---
		{name: "app.acme.com. (trailing dot) is rejected", target: "https://app.acme.com.", wantReject: true, wantRule: safety.RuleKnownSaaSDomain},
		{name: "api.example.com. (trailing dot) is rejected", target: "https://api.example.com.", wantReject: true},
		{name: "acme.com. bare apex with trailing dot is rejected", target: "https://acme.com.", wantReject: true, wantRule: safety.RuleKnownSaaSDomain},
		{name: "app.acme.com. with explicit port is rejected", target: "app.acme.com.:443", wantReject: true, wantRule: safety.RuleKnownSaaSDomain},
		{name: "trailing dot accepted for dev allowlist too", target: "http://target-web.:7101", wantReject: false},

		// --- known SaaS production domains ---
		{name: "bare acme.com apex", target: "https://acme.com", wantReject: true, wantRule: safety.RuleKnownSaaSDomain},
		{name: "checkout.stripe.com", target: "https://checkout.stripe.com", wantReject: true, wantRule: safety.RuleKnownSaaSDomain},
		{name: "heroku app subdomain", target: "https://my-app.herokuapp.com", wantReject: true, wantRule: safety.RuleKnownSaaSDomain},
		{name: "vercel app subdomain", target: "https://my-app.vercel.app", wantReject: true, wantRule: safety.RuleKnownSaaSDomain},
		{name: "api gateway on amazonaws.com, three subdomains deep", target: "https://svc.execute-api.us-east-1.amazonaws.com", wantReject: true, wantRule: safety.RuleKnownSaaSDomain},
		{name: "workday portal", target: "https://portal.workday.com", wantReject: true, wantRule: safety.RuleKnownSaaSDomain},
		{name: "known domain match is case-insensitive", target: "HTTPS://APP.ACME.COM", wantReject: true, wantRule: safety.RuleKnownSaaSDomain},

		// --- apex domains of (non-blocklisted) registered domains: accepted
		// under the shipped rules. "No subdomain" is not evidence of
		// production the way a "www" prefix or a "prod" label is, and a
		// second registered domain is a normal place to put a whole staging
		// environment. See TestCheckHostnameApexRuleIsOffByDefaultAndOptIn
		// for the rule itself, still available to an operator who wants it. ---
		{name: "bare two-label apex", target: "https://mystartup.io", wantReject: false},
		{name: "bare apex, multi-part public suffix co.uk", target: "https://mycompany.co.uk", wantReject: false},
		{name: "bare apex with explicit port", target: "https://mystartup.io:443", wantReject: false},

		// --- www./api. subdomains of registered domains ---
		{name: "www subdomain", target: "https://www.mystartup.io", wantReject: true, wantRule: safety.RuleProductionSubdomainPrefix},
		{name: "api subdomain", target: "https://api.mystartup.io", wantReject: true, wantRule: safety.RuleProductionSubdomainPrefix},
		{name: "www subdomain of multi-part-suffix domain", target: "https://www.mycompany.co.uk", wantReject: true, wantRule: safety.RuleProductionSubdomainPrefix},

		// --- labels containing prod/production/live ---
		{name: "prod label", target: "https://prod.mystartup.io", wantReject: true, wantRule: safety.RuleProductionLabel},
		{name: "production label", target: "https://production.mystartup.io", wantReject: true, wantRule: safety.RuleProductionLabel},
		{name: "live substring in a compound label", target: "https://app-live.mystartup.io", wantReject: true, wantRule: safety.RuleProductionLabel},
		{name: "prod substring uppercase", target: "https://PROD-EU.mystartup.io", wantReject: true, wantRule: safety.RuleProductionLabel},

		// --- dev allowlist: exact hosts ---
		{name: "target-api accepted", target: "http://target-api:7102", wantReject: false},
		{name: "target-cli accepted", target: "http://target-cli:7103", wantReject: false},
		{name: "bare localhost, no scheme or port", target: "localhost", wantReject: false},

		// --- dev allowlist: *.local suffix ---
		{name: "*.local suffix accepted", target: "http://myhost.local:8080", wantReject: false},

		// --- dev allowlist: loopback / RFC1918 ---
		{name: "127.0.0.1 accepted", target: "http://127.0.0.1:8080", wantReject: false},
		{name: "10.x RFC1918 accepted", target: "http://10.0.5.4:3000", wantReject: false},
		{name: "172.16-31.x RFC1918 accepted", target: "http://172.20.0.5:9000", wantReject: false},
		{name: "192.168.x RFC1918 accepted", target: "http://192.168.1.50", wantReject: false},

		// --- outside RFC1918 is not auto-allowed, but also doesn't
		// necessarily match a rejection heuristic (a genuinely public IP
		// carries no hostname label to inspect) ---
		{name: "bare host, one label, no dots", target: "http://sandboxhost:9000", wantReject: false},

		// --- an unlisted subdomain of an unlisted domain: heuristic
		// silence is not a false positive ---
		{name: "unlisted subdomain of unlisted domain is accepted", target: "https://staging.internal-tool.dev", wantReject: false},
	}

	require.GreaterOrEqual(t, len(cases), 20, "AC1 requires at least 20 hosts")

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := checker.CheckHostname(tc.target)

			if !tc.wantReject {
				require.NoError(t, err, "expected %q to be accepted", tc.target)
				return
			}

			require.Error(t, err, "expected %q to be rejected", tc.target)
			require.ErrorIs(t, err, apperr.ErrProductionHostname)

			var d apperr.Detailer
			require.True(t, errors.As(err, &d))
			details := d.Details()

			if tc.wantRule != "" {
				require.Equal(t, tc.wantRule, details["rule"], "target %q matched the wrong rule", tc.target)
			}
			require.Contains(t, err.Error(), details["rule"])
			require.Contains(t, err.Error(), "target-web")
			require.Contains(t, err.Error(), "sample target")
		})
	}
}

func TestCheckHostnameRejectsUnparseableTargetAsInvalidInput(t *testing.T) {
	checker := defaultChecker(t)

	err := checker.CheckHostname("   ")

	require.Error(t, err)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.NotErrorIs(t, err, apperr.ErrProductionHostname)
}

func TestIsPublicTargetURLRejectsSpecialDestinations(t *testing.T) {
	cases := []struct {
		url  string
		want bool
	}{
		{url: "https://8.8.8.8", want: true},
		{url: "http://127.0.0.1:8080", want: false},
		{url: "http://10.0.0.5", want: false},
		{url: "http://169.254.169.254", want: false},
		{url: "http://100.64.0.1", want: false},
		{url: "https://metadata.google.internal", want: false},
		{url: "https://kubernetes.default.svc", want: false},
		{url: "ftp://8.8.8.8", want: false},
	}

	for _, tc := range cases {
		t.Run(tc.url, func(t *testing.T) {
			require.Equal(t, tc.want, safety.IsPublicTargetURL(t.Context(), tc.url))
		})
	}
}

func TestNewCheckerRejectsInvalidCIDR(t *testing.T) {
	_, err := safety.NewChecker(safety.Rules{DevCIDRs: []string{"not-a-cidr"}})

	require.Error(t, err)
	require.Contains(t, err.Error(), "not-a-cidr")
}

// TestCheckHostnameAllowlistIsDataDriven proves AC4: extending the dev
// allowlist is a Rules edit, not a code change. A host rejected under the
// default rules is accepted once it's added to a custom Rules value built
// entirely from data (no new Go type, no new branch).
func TestCheckHostnameAllowlistIsDataDriven(t *testing.T) {
	base, err := safety.DefaultRules()
	require.NoError(t, err)

	const target = "https://prod.mystartup.io"

	before, err := safety.NewChecker(base)
	require.NoError(t, err)
	require.Error(t, before.CheckHostname(target), "expected the default rules to reject %q", target)

	extended := base
	extended.DevHosts = append(append([]string{}, base.DevHosts...), "prod.mystartup.io")

	after, err := safety.NewChecker(extended)
	require.NoError(t, err)
	require.NoError(t, after.CheckHostname(target), "adding the host to DevHosts should be enough to accept it, no code change")
}

// The apex rule used to fire unconditionally, and it was the one heuristic
// that matched on the absence of a signal rather than on something the host
// said about itself. A team whose staging environment lives at its own
// registered domain had no way past it: not a dev host, not RFC1918, no
// subdomain to rename. It now ships off, and stays a rule an operator can
// switch back on from the same YAML as every other list here — so this
// covers both directions, and keeps the trailing-dot normalization covered
// on the apex path specifically (a bare "mystartup.io." must not compute a
// registrable domain of "io" and slip through a rule that is switched on).
func TestCheckHostnameApexRuleIsOffByDefaultAndOptIn(t *testing.T) {
	base, err := safety.DefaultRules()
	require.NoError(t, err)
	require.False(t, base.RefuseApexDomains, "the shipped rules should not refuse a bare apex domain")

	const target = "https://mystartup.io"

	off, err := safety.NewChecker(base)
	require.NoError(t, err)
	require.NoError(t, off.CheckHostname(target), "expected the default rules to accept a bare apex domain")
	require.NoError(t, off.CheckHostname("https://mycompany.co.uk"))

	strict := base
	strict.RefuseApexDomains = true

	on, err := safety.NewChecker(strict)
	require.NoError(t, err)

	for _, raw := range []string{target, "https://mystartup.io.", "mystartup.io:443", "https://mycompany.co.uk"} {
		err := on.CheckHostname(raw)
		require.Error(t, err, "expected %q to be refused once the apex rule is switched on", raw)
		require.ErrorIs(t, err, apperr.ErrProductionHostname)

		var d apperr.Detailer
		require.ErrorAs(t, err, &d)
		require.Equal(t, safety.RuleApexDomain, d.Details()["rule"], "target %q matched the wrong rule", raw)
	}

	// Switching it on must not reach past the apex: a subdomain of the same
	// domain carries no production signal and is still accepted.
	require.NoError(t, on.CheckHostname("https://staging.mystartup.io"))
}
