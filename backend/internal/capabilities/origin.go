package capabilities

import (
	"fmt"
	"net/url"
	"strings"
)

// ResolveOrigin decides which origin a capability is probed at.
//
// Before this existed, the answer was "the project's one api_base_url", for
// every capability, always. Run e315b7bb probed Example's discovery, relay,
// blog and invite services at https://mbx.example.dev on that rule and filed
// High-severity findings against four services it never reached. See
// docs/adr/0051-a-capability-is-served-somewhere-in-particular.md.
//
// claimed is the capability's own Origin, written by the comprehension
// phase from repository evidence — so it is model-authored, and treated the
// way this codebase treats every model-authored field. Empty means "the
// project default", which is the single-origin product and the common case.
//
// A claim outside allowed is *demoted*, not rejected: origin falls back to
// defaultOrigin, demoted is true, and reason names what was refused so the
// run can disclose it (the same shape as scoring's RewrittenApplicability).
// Two rules meet here and both matter. A model must never be able to point
// the runner at a host the operator did not attest — that is the SSRF
// boundary, and it is why the allowlist is the authority rather than the
// claim. And a model-authored field must never fail a run, which is why an
// unauthorized claim costs the capability its origin and nothing more.
func ResolveOrigin(claimed string, allowed []string, defaultOrigin string) (origin string, demoted bool, reason string) {
	if strings.TrimSpace(claimed) == "" {
		return defaultOrigin, false, ""
	}

	normalizedClaim, err := normalizeOrigin(claimed)
	if err != nil {
		return defaultOrigin, true, fmt.Sprintf("capability origin %q is not an absolute http(s) origin; probing the project default instead", claimed)
	}

	for _, candidate := range allowed {
		normalizedCandidate, err := normalizeOrigin(candidate)
		if err != nil {
			// An unparseable allowlist entry admits nothing. It cannot widen
			// what this function permits, so it is skipped rather than
			// treated as a wildcard.
			continue
		}
		if normalizedClaim == normalizedCandidate {
			return normalizedClaim, false, ""
		}
	}

	return defaultOrigin, true, fmt.Sprintf("capability origin %q is not among the origins attested for this project; probing the project default instead", claimed)
}

// normalizeOrigin reduces a URL to scheme://host[:port] so that a trailing
// slash, an uppercase host, or an explicitly-written default port all
// compare equal — an allowlist that misses on "https://x.io/" vs
// "https://x.io" is an allowlist that demotes correct origins.
//
// Anything that is not an absolute http(s) URL with a host is an error, not
// a best guess: a bare "mbx.example.dev" or a path like "/v1/params" must not
// be silently promoted into an origin, because the promotion is where a
// wrong host would come from.
func normalizeOrigin(raw string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return "", err
	}

	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("origin %q: scheme must be http or https", raw)
	}
	if parsed.Host == "" {
		return "", fmt.Errorf("origin %q: no host", raw)
	}

	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return "", fmt.Errorf("origin %q: no host", raw)
	}

	port := parsed.Port()
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		port = ""
	}
	if port != "" {
		return fmt.Sprintf("%s://%s:%s", scheme, host, port), nil
	}
	return fmt.Sprintf("%s://%s", scheme, host), nil
}
