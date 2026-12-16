package capabilities

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// Run e315b7bb probed Example's discovery, relay, blog and invite services
// at https://mbx.example.dev, because that was the project's one api_base_url
// and a capability had nowhere to say otherwise. Four of the six claims
// Example disproved are that. ResolveOrigin is where a capability finally
// gets to say otherwise — and where a model saying it is checked.
func TestResolveOrigin(t *testing.T) {
	const dflt = "https://app.example.dev"
	allowed := []string{"https://app.example.dev", "https://mbx.example.dev", "https://bootstrap.example.dev"}

	t.Run("no claim is the project default", func(t *testing.T) {
		// The single-origin product, which is most of them. Byte-identical
		// behaviour to before this field existed.
		origin, demoted, reason := ResolveOrigin("", allowed, dflt)
		require.Equal(t, dflt, origin)
		require.False(t, demoted)
		require.Empty(t, reason)
	})

	t.Run("an authorized claim is honored", func(t *testing.T) {
		origin, demoted, _ := ResolveOrigin("https://bootstrap.example.dev", allowed, dflt)
		require.Equal(t, "https://bootstrap.example.dev", origin)
		require.False(t, demoted)
	})

	t.Run("a trailing slash, uppercase host or default port is the same origin", func(t *testing.T) {
		for _, claimed := range []string{
			"https://bootstrap.example.dev/",
			"https://BOOTSTRAP.example.dev",
			"https://bootstrap.example.dev:443",
		} {
			origin, demoted, _ := ResolveOrigin(claimed, allowed, dflt)
			require.False(t, demoted, "%q should match the allowlist entry", claimed)
			require.Equal(t, "https://bootstrap.example.dev", origin)
		}
	})

	t.Run("an unauthorized origin is demoted, never dialed", func(t *testing.T) {
		// The SSRF case. A model that writes an origin the operator never
		// attested must not be able to send the runner there — and must not
		// be able to fail the run either (a model-authored field is demoted,
		// not rejected). The reason names what was refused so the report can
		// disclose it rather than silently probing the wrong host, which is
		// the exact failure this whole change exists to end.
		origin, demoted, reason := ResolveOrigin("http://169.254.169.254", allowed, dflt)
		require.Equal(t, dflt, origin)
		require.True(t, demoted)
		require.Contains(t, reason, "169.254.169.254")
	})

	t.Run("a non-origin string is demoted rather than parsed into one", func(t *testing.T) {
		for _, claimed := range []string{"mbx.example.dev", "not a url", "/v1/params"} {
			origin, demoted, _ := ResolveOrigin(claimed, allowed, dflt)
			require.Equal(t, dflt, origin, "%q", claimed)
			require.True(t, demoted, "%q", claimed)
		}
	})

	// Covered here rather than in the shared conformance cases, and the reason
	// is worth writing down. Both implementations demote every one of these;
	// what differs is the echoed text, because %q escapes a control character
	// into the reason (\x7f) where a TypeScript template literal embeds it
	// raw. That is a language convention, not a disagreement about the rule,
	// and the shared file asserts reason text verbatim — so putting it there
	// would make a real conformance suite fail over punctuation.
	t.Run("a string that is not a parseable origin is demoted, whatever shape it takes", func(t *testing.T) {
		for _, claimed := range []string{
			"http://" + string(rune(127)), // a control character url.Parse refuses outright
			"https:///v1",                 // an empty authority: no host, and the path must not become one
			"http://:8080",                // a port with no host in front of it
			"https://",                    // a bare scheme
		} {
			origin, demoted, reason := ResolveOrigin(claimed, allowed, dflt)
			require.Equal(t, dflt, origin, "%q", claimed)
			require.True(t, demoted, "%q", claimed)
			require.Contains(t, reason, "is not an absolute http(s) origin", "%q", claimed)
		}
	})

	t.Run("an empty allowlist admits nothing but the default", func(t *testing.T) {
		origin, demoted, _ := ResolveOrigin("https://mbx.example.dev", nil, dflt)
		require.Equal(t, dflt, origin)
		require.True(t, demoted)
	})
}
