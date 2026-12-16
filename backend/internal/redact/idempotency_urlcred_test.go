package redact_test

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/redact"
)

// TestRedactIsIdempotent_TokenAsURLUserinfo is acceptance criterion 3
// ("redacting already-redacted text is a no-op") exercised against every
// bare-token shape when that token appears as URL userinfo — the exact
// "https://<token>@host/..." form used for git remotes, npm registries and
// webhook URLs, and identical in shape to the "github personal access
// token" row already in TestRedactScrubsKnownSecretShapes.
//
// The basic-auth-URL pattern's own marker ("[redacted:basic_auth_url]")
// requires only a colon somewhere between "://" and "@" to treat that
// span as a user:pass credential pair. Every marker Redact produces
// contains exactly that colon (the one between "redacted" and the
// label), so once any single-token userinfo shape (github/npm/slack
// token, AWS key, Stripe key, a bare JWT, ...) has been redacted once,
// re-running Redact over its own output matches the marker itself as a
// *new* basic-auth credential and relabels it — changing the text on the
// second pass, which is precisely what idempotence forbids.
func TestRedactIsIdempotent_TokenAsURLUserinfo(t *testing.T) {
	ctx := context.Background()

	slackToken := "xox" + "b-" + "1234567890-abcdefghijklmnop"

	cases := []struct {
		name string
		blob string
	}{
		{
			name: "github token as url userinfo",
			blob: "git remote set-url origin https://ghp_1234567890abcdefghijklmnopqrstuvwxyz@github.com/x/y",
		},
		{
			name: "npm token as url userinfo",
			blob: "fetch https://npm_1234567890abcdefghijklmnopqrstuvwxyz@registry.example.com/pkg",
		},
		{
			name: "slack token as url userinfo",
			blob: "hook at https://" + slackToken + "@example.com/hook",
		},
		{
			name: "aws access key id as url userinfo",
			blob: "https://AKIAIOSFODNN7EXAMPLE@example.com/x",
		},
		{
			name: "stripe key as url userinfo",
			blob: "https://sk_test_51ABCDEFGHijklMNOPqr@example.com/x",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			once := redact.Redact(ctx, tc.blob, nil)
			twice := redact.Redact(ctx, once, nil)
			require.Equal(t, once, twice,
				"redacting already-redacted text must be a no-op: got a different label/text on the second pass")
		})
	}
}
