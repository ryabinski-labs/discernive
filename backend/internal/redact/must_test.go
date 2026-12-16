package redact

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"
)

// TestMustRedactBeforeWrite_HappyPathNeverPanics proves that, for ordinary
// input, MustRedactBeforeWrite's defensive re-scan always passes: Redact's
// known-secret pass (redactKnownSecrets in redact.go) unconditionally
// strips every knownSecrets entry before the shape patterns even run, so
// by construction nothing survives for the assertion to catch.
func TestMustRedactBeforeWrite_HappyPathNeverPanics(t *testing.T) {
	ctx := context.Background()
	knownSecrets := []string{"proj_test_cred_9f8a3d2c1e"}

	require.NotPanics(t, func() {
		got := MustRedactBeforeWrite(ctx, "leaked proj_test_cred_9f8a3d2c1e in output", knownSecrets)
		require.NotContains(t, got, "proj_test_cred_9f8a3d2c1e")
	})
}

// TestAssertNoSurvivingSecret_PanicsWhenASecretSurvives white-box tests the
// safety net in isolation from Redact: given a string that (hypothetically,
// as if a future pattern-set regression let it through) still contains a
// known secret, the assertion must panic rather than let the caller persist
// it. This is what actually gives the "fail closed" claim in must.go
// something to prove — Redact's own tests only show the net is never
// tripped in normal operation, not that it works when it needs to.
func TestAssertNoSurvivingSecret_PanicsWhenASecretSurvives(t *testing.T) {
	require.Panics(t, func() {
		assertNoSurvivingSecret("this still has proj_test_cred_9f8a3d2c1e in it", []string{"proj_test_cred_9f8a3d2c1e"})
	})
}

// TestAssertNoSurvivingSecret_IgnoresTooShortEntries mirrors
// redactKnownSecrets' own minKnownSecretLen guard: a trivially short
// "secret" (below the guard) is never asserted on, matching the fact that
// Redact never redacted it either — otherwise the assertion would panic on
// every blob containing common short substrings.
func TestAssertNoSurvivingSecret_IgnoresTooShortEntries(t *testing.T) {
	require.NotPanics(t, func() {
		assertNoSurvivingSecret("ok", []string{"ok"})
	})
}

// TestAssertNoSurvivingSecret_PassesWhenSecretAbsent is the mirror-image
// happy path, checked directly.
func TestAssertNoSurvivingSecret_PassesWhenSecretAbsent(t *testing.T) {
	require.NotPanics(t, func() {
		assertNoSurvivingSecret("this blob only has [redacted:known_secret] in it", []string{"proj_test_cred_9f8a3d2c1e"})
	})
}
