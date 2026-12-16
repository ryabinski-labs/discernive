package redact

import "regexp"

// Labels named in the [redacted:<label>] marker. Exported as constants so
// tests (and any future caller that wants to assert on *which* kind of
// secret was found) don't hand-type the strings.
const (
	labelKnownSecret       = "known_secret"
	labelKnownSecretBase64 = "known_secret_base64"

	labelPrivateKeyBlock = "private_key_block"
	labelBasicAuthURL    = "basic_auth_url"
	labelBearerToken     = "bearer_token"
	labelJWT             = "jwt"
	labelAWSAccessKeyID  = "aws_access_key_id"
	labelSlackToken      = "slack_token"
	labelSlackWebhookURL = "slack_webhook_url"
	labelGitHubToken     = "github_token"
	labelGoogleAPIKey    = "google_api_key"
	labelStripeKey       = "stripe_key"
	labelNPMToken        = "npm_token"
	labelKeyValueSecret  = "key_value_secret"
)

// marker builds the fixed "[redacted:<label>]" replacement text.
func marker(label string) string {
	return "[redacted:" + label + "]"
}

// pattern is one secret shape: a regex plus the label its matches are
// replaced with. valueGroup selects which submatch is actually replaced —
// 0 means the whole match, otherwise only that submatch is swapped for the
// marker and everything else the regex matched (e.g. a "Bearer " prefix, or
// a "key=" prefix) is preserved verbatim.
type pattern struct {
	label      string
	re         *regexp.Regexp
	valueGroup int
}

// redact applies p to s, replacing every match (or, if valueGroup is set,
// just that submatch of every match) with p's marker.
func (p pattern) redact(s string) string {
	return p.re.ReplaceAllStringFunc(s, func(match string) string {
		mk := marker(p.label)
		if p.valueGroup == 0 {
			return mk
		}
		loc := p.re.FindStringSubmatchIndex(match)
		gi := p.valueGroup * 2
		if loc == nil || gi+1 >= len(loc) || loc[gi] < 0 {
			return mk
		}
		start, end := loc[gi], loc[gi+1]
		return match[:start] + mk + match[end:]
	})
}

// keyNamePart matches an identifier that contains one of a fixed set of
// secret-looking words (password, token, api_key, ...) anywhere in it, so
// it catches both "password" and "AWS_SECRET_ACCESS_KEY" or
// "stripe_client_secret".
const keyNamePart = `[A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|credential)[A-Za-z0-9_.-]*`

// patterns is applied, in order, after known-secret literal/base64
// substitution. Order matters: more specific shapes run first so a value
// that matches both a specific shape (e.g. an AWS access key ID) and the
// generic key=value catch-all is labeled by the specific, more informative
// shape rather than the generic one.
var patterns = []pattern{
	{
		// -----BEGIN ... PRIVATE KEY----- ... -----END ... PRIVATE KEY-----
		label:      labelPrivateKeyBlock,
		re:         regexp.MustCompile(`(?s)-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----.*?-----END ([A-Z0-9 ]+ )?PRIVATE KEY-----`),
		valueGroup: 0,
	},
	{
		// scheme://user:pass@host — replaces only the "user:pass" credential
		// pair, keeping the scheme and the host that follows "@" intact.
		// '[' and ']' are excluded from the userinfo character class so this
		// can never re-match a "[redacted:<label>]" marker Redact already
		// produced (every marker contains a ':' between "redacted" and the
		// label, which would otherwise satisfy this pattern's colon
		// requirement on a second pass and break idempotence).
		label:      labelBasicAuthURL,
		re:         regexp.MustCompile(`\b[a-zA-Z][a-zA-Z0-9+.-]*://([^\s:@/\[\]]+:[^\s@/\[\]]+)@`),
		valueGroup: 1,
	},
	{
		// Authorization: Bearer <token> — keeps the "Bearer " prefix.
		label:      labelBearerToken,
		re:         regexp.MustCompile(`(?i)\bBearer\s+([A-Za-z0-9\-_.=]+)`),
		valueGroup: 1,
	},
	{
		// A bare JWT (header.payload.signature) not preceded by "Bearer ".
		label:      labelJWT,
		re:         regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`),
		valueGroup: 0,
	},
	{
		// AWS access key ID (permanent AKIA... or temporary ASIA...).
		label:      labelAWSAccessKeyID,
		re:         regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`),
		valueGroup: 0,
	},
	{
		label:      labelSlackToken,
		re:         regexp.MustCompile(`\bxox[baprs]-[0-9A-Za-z-]{10,72}\b`),
		valueGroup: 0,
	},
	{
		label:      labelSlackWebhookURL,
		re:         regexp.MustCompile(`https://hooks\.slack\.com/services/[A-Za-z0-9/]+`),
		valueGroup: 0,
	},
	{
		label:      labelGitHubToken,
		re:         regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[^\s]{1,512})`),
		valueGroup: 0,
	},
	{
		label:      labelGoogleAPIKey,
		re:         regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}\b`),
		valueGroup: 0,
	},
	{
		label:      labelStripeKey,
		re:         regexp.MustCompile(`\b(?:sk|pk|rk)_(?:test|live)_[0-9A-Za-z]{10,99}\b`),
		valueGroup: 0,
	},
	{
		label:      labelNPMToken,
		re:         regexp.MustCompile(`\bnpm_[A-Za-z0-9]{36}\b`),
		valueGroup: 0,
	},
	{
		// Generic catch-all: password=..., api_key: "...", token='...'. Runs
		// last so anything a more specific pattern already handled is gone
		// by the time this one looks.
		label:      labelKeyValueSecret,
		re:         regexp.MustCompile(`(?i)\b(` + keyNamePart + `)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s"'),}\]\[]+)`),
		valueGroup: 2,
	},
}
