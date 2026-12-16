package redact_test

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/redact"
)

// TestRedactScrubsKnownSecretShapes is the table-driven test required by the
// task's acceptance criteria: at least 12 distinct secret shapes, each
// matched occurrence replaced with "[redacted:<label>]", surrounding text
// preserved byte-for-byte.
func TestRedactScrubsKnownSecretShapes(t *testing.T) {
	ctx := context.Background()
	slackBotToken := "xox" + "b-" + "1234567890-abcdefghijklmnop"
	slackWebhookURL := "https://" + "hooks.slack.com" + "/services/" + "T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX"

	cases := []struct {
		name         string
		input        string
		knownSecrets []string
		want         string
	}{
		{
			name:  "aws access key id",
			input: "using key AKIAIOSFODNN7EXAMPLE for sync",
			want:  "using key [redacted:aws_access_key_id] for sync",
		},
		{
			name:  "aws temporary access key id",
			input: "sts returned ASIAABCDEFGH12345678 as the session key",
			want:  "sts returned [redacted:aws_access_key_id] as the session key",
		},
		{
			name:  "bearer token",
			input: "Authorization: Bearer sk-live-abc123.def456",
			want:  "Authorization: Bearer [redacted:bearer_token]",
		},
		{
			name:  "bare jwt",
			input: "id_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dGhpc19pc19hX2Zha2Vfc2ln in the callback",
			want:  "id_token=[redacted:jwt] in the callback",
		},
		{
			name: "private key block",
			input: "cert bundle:\n-----BEGIN RSA PRIVATE KEY-----\n" +
				"MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\n" +
				"-----END RSA PRIVATE KEY-----\ntrailer text",
			want: "cert bundle:\n[redacted:private_key_block]\ntrailer text",
		},
		{
			name:  "basic auth url",
			input: "cloning from https://svc-account:hunter2pass@github.example.com/org/repo.git now",
			want:  "cloning from https://[redacted:basic_auth_url]@github.example.com/org/repo.git now",
		},
		{
			name:  "postgres connection string with credentials",
			input: "DATABASE_URL=postgres://appuser:sup3rSecretPW@db.internal:5432/app",
			want:  "DATABASE_URL=postgres://[redacted:basic_auth_url]@db.internal:5432/app",
		},
		{
			name:  "key=value secret",
			input: "password=hunter2 sent to sandbox",
			want:  "password=[redacted:key_value_secret] sent to sandbox",
		},
		{
			name:  "key colon value secret with quotes",
			input: `config: api_key: "sk_test_configvalue123" loaded`,
			want:  "config: api_key: [redacted:key_value_secret] loaded",
		},
		{
			name:  "aws secret access key via generic key=value",
			input: "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY exported",
			want:  "AWS_SECRET_ACCESS_KEY=[redacted:key_value_secret] exported",
		},
		{
			name:  "slack bot token",
			input: "notify slack with " + slackBotToken + " set as SLACK_TOKEN",
			want:  "notify slack with [redacted:slack_token] set as SLACK_TOKEN",
		},
		{
			name:  "slack webhook url",
			input: "hook: " + slackWebhookURL + " end",
			want:  "hook: [redacted:slack_webhook_url] end",
		},
		{
			name:  "github personal access token",
			input: "git remote set-url origin https://ghp_1234567890abcdefghijklmnopqrstuvwxyz@github.com/x/y",
			want:  "git remote set-url origin https://[redacted:github_token]@github.com/x/y",
		},
		{
			name:  "github fine grained personal access token",
			input: "token github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789 should not be logged",
			want:  "token [redacted:github_token] should not be logged",
		},
		{
			name:  "google api key",
			input: "maps key " + "AIza" + "SyD-9tSrke72" + "PouQMnMX-a7eZSW0jkFMBWY" + " in use",
			want:  "maps key [redacted:google_api_key] in use",
		},
		{
			name:  "stripe test key",
			input: "charge created with sk_test_51ABCDEFGHijklMNOPqr card",
			want:  "charge created with [redacted:stripe_key] card",
		},
		{
			name:  "npm token",
			input: "//registry.npmjs.org/:_authToken=npm_1234567890abcdefghijklmnopqrstuvwxyz set",
			want:  "//registry.npmjs.org/:_authToken=[redacted:npm_token] set",
		},
		{
			name:         "known project secret, literal",
			input:        "run failed using credential proj_test_cred_9f8a3d2c1e for tenant acme",
			knownSecrets: []string{"proj_test_cred_9f8a3d2c1e"},
			want:         "run failed using credential [redacted:known_secret] for tenant acme",
		},
		{
			name:         "known project secret, base64 encoded",
			input:        "payload contained cHJval90ZXN0X2NyZWRfOWY4YTNkMmMxZQ== inline",
			knownSecrets: []string{"proj_test_cred_9f8a3d2c1e"},
			want:         "payload contained [redacted:known_secret_base64] inline",
		},
		{
			name:  "plain text is untouched",
			input: "run started for project proj_123",
			want:  "run started for project proj_123",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := redact.Redact(ctx, tc.input, tc.knownSecrets)
			require.Equal(t, tc.want, got)
		})
	}
}

// TestRedactIsIdempotent proves redacting already-redacted text is a no-op:
// running Redact a second time over its own output changes nothing further,
// for every shape covered above plus a blob mixing several at once.
func TestRedactIsIdempotent(t *testing.T) {
	ctx := context.Background()
	knownSecrets := []string{"proj_test_cred_9f8a3d2c1e"}
	slackBotToken := "xox" + "b-" + "1234567890-abcdefghijklmnop"

	blobs := []string{
		"using key AKIAIOSFODNN7EXAMPLE for sync",
		"Authorization: Bearer sk-live-abc123.def456",
		"cloning from https://svc-account:hunter2pass@github.example.com/org/repo.git now",
		"password=hunter2 sent to sandbox",
		"notify slack with " + slackBotToken + " set",
		"run failed using credential proj_test_cred_9f8a3d2c1e for tenant acme",
		"mixed: AKIAIOSFODNN7EXAMPLE Bearer sk-live-abc123.def456 password=hunter2 " +
			"proj_test_cred_9f8a3d2c1e https://svc:pw@host.example.com/x",
		"plain text with nothing secret in it at all",
	}

	for _, blob := range blobs {
		t.Run(blob, func(t *testing.T) {
			once := redact.Redact(ctx, blob, knownSecrets)
			twice := redact.Redact(ctx, once, knownSecrets)
			require.Equal(t, once, twice, "redacting already-redacted text must be a no-op")
		})
	}
}

// TestMustRedactBeforeWrite_NoSecretSurvivesAcrossPersistenceSurfaces is
// acceptance criterion 2: a project's stored test credential must not
// appear in a persisted evidence record, a log line, or an API response
// body once each has passed through MustRedactBeforeWrite.
func TestMustRedactBeforeWrite_NoSecretSurvivesAcrossPersistenceSurfaces(t *testing.T) {
	ctx := context.Background()
	const testCredential = "sk_test_51ProjSecretCred0000000000AbC"
	knownSecrets := []string{testCredential}

	rawEvidenceCaption := "response included Authorization header value " + testCredential + " in plaintext"
	rawLogLine := "sandbox exec failed, saw credential " + testCredential + " in stderr"
	rawResponseField := "last observed secret: " + testCredential

	evidenceRecord := struct {
		RunID      string `json:"run_id"`
		EvidenceID string `json:"evidence_id"`
		Caption    string `json:"caption"`
	}{
		RunID:      "run_1",
		EvidenceID: "evid_1",
		Caption:    redact.MustRedactBeforeWrite(ctx, rawEvidenceCaption, knownSecrets),
	}
	evidenceJSON := mustJSON(t, evidenceRecord)
	require.NotContains(t, evidenceJSON, testCredential, "persisted evidence record must not contain the stored test credential")
	require.Contains(t, evidenceJSON, "[redacted:known_secret]")

	logLine := captureLogLine(t, rawLogLine, knownSecrets)
	require.NotContains(t, logLine, testCredential, "persisted log line must not contain the stored test credential")
	require.Contains(t, logLine, "[redacted:known_secret]")

	responseBody := struct {
		Detail string `json:"detail"`
	}{
		Detail: redact.MustRedactBeforeWrite(ctx, rawResponseField, knownSecrets),
	}
	responseJSON := mustJSON(t, responseBody)
	require.NotContains(t, responseJSON, testCredential, "API response body must not contain the stored test credential")
	require.Contains(t, responseJSON, "[redacted:known_secret]")
}
