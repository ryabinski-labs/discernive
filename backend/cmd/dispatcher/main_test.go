package main

import (
	"log/slog"
	"os"
	"strings"
	"testing"

	"github.com/ryabinski-labs/discernive/backend/internal/config"
)

// The dispatcher is the one process in this system whose death is silent. The
// API stays green, the frontend serves, the dashboard looks idle — and every
// queued run simply waits forever, because the thing that claims them is gone.
// Nothing pages, nothing 500s, and the only report is this process's stderr.
//
// So the least it can do is fail loudly and name the reason. A dispatcher that
// exits without saying why turns a one-line misconfiguration into an open-ended
// hunt through a cluster.
func TestRunRefusesToStartOnUnloadableConfigAndSaysWhy(t *testing.T) {
	saved := os.Environ()
	t.Cleanup(func() {
		os.Clearenv()
		for _, entry := range saved {
			if key, value, ok := strings.Cut(entry, "="); ok {
				_ = os.Setenv(key, value)
			}
		}
	})
	os.Clearenv()

	err := run()
	if err == nil {
		t.Fatal("run() returned nil with no configuration at all; the dispatcher should refuse to start rather than come up half-configured")
	}
	if !strings.Contains(err.Error(), "loading config") {
		t.Errorf("error does not say which stage failed: %v", err)
	}
	if !strings.Contains(err.Error(), "APP_ENV") {
		t.Errorf("error does not name the variable an operator has to fix: %v", err)
	}
}

// checkSecretsMasterKey being correct is worth nothing if run() never calls it.
// This drives the real boot path far enough to prove the guard is wired in
// ahead of any I/O: a production config that loads cleanly but carries the
// local-dev default must abort here, before the DynamoDB client is built, so
// the process dies on a misconfiguration rather than on a connection.
func TestRunRefusesToStartOnTheDevMasterKeyBeforeTouchingTheDatabase(t *testing.T) {
	saved := os.Environ()
	t.Cleanup(func() {
		os.Clearenv()
		for _, entry := range saved {
			if key, value, ok := strings.Cut(entry, "="); ok {
				_ = os.Setenv(key, value)
			}
		}
	})
	os.Clearenv()

	// The minimum LoadWithoutMailDelivery accepts for a production env.
	// SECRETS_KEY_PROVIDER and SECRETS_MASTER_KEY_LOCAL are deliberately left
	// unset: their defaults are exactly the silent misconfiguration the guard
	// exists to catch, which is how production came to be running one.
	t.Setenv("APP_ENV", "production")
	t.Setenv("AUTH_ALLOWED_EMAILS", "operator@example.com")

	err := run()
	if err == nil {
		t.Fatal("run() started with the local-dev master key under APP_ENV=production; every credentialed run it dispatches would fail to unwrap")
	}
	if !strings.Contains(err.Error(), "SECRETS_MASTER_KEY_LOCAL") {
		t.Fatalf("run() failed for some other reason before reaching the guard, so the guard's placement is unproven: %v", err)
	}
}

func TestParseLevel(t *testing.T) {
	cases := []struct {
		in   string
		want slog.Level
	}{
		{"debug", slog.LevelDebug},
		{"warn", slog.LevelWarn},
		{"error", slog.LevelError},
		{"info", slog.LevelInfo},
		{"", slog.LevelInfo},
		{"nonsense", slog.LevelInfo},
	}
	for _, c := range cases {
		if got := parseLevel(c.in); got != c.want {
			t.Errorf("parseLevel(%q) = %v, want %v", c.in, got, c.want)
		}
	}
}

func TestGetenvDefault(t *testing.T) {
	const key = "DISPATCHER_TEST_GETENV_DEFAULT_KEY"

	t.Run("unset falls back to default", func(t *testing.T) {
		_ = os.Unsetenv(key)
		if got := getenvDefault(key, "fallback"); got != "fallback" {
			t.Errorf("got %q, want fallback", got)
		}
	})

	t.Run("empty string falls back to default", func(t *testing.T) {
		t.Setenv(key, "")
		if got := getenvDefault(key, "fallback"); got != "fallback" {
			t.Errorf("got %q, want fallback", got)
		}
	})

	t.Run("set value wins", func(t *testing.T) {
		t.Setenv(key, "node")
		if got := getenvDefault(key, "fallback"); got != "node" {
			t.Errorf("got %q, want node", got)
		}
	})
}

// The regression this locks down is not a crash — it is a success. Before the
// guard, a dispatcher with no SECRETS_MASTER_KEY_LOCAL started normally and
// drained the queue; only runs carrying a credential failed, and they failed
// with `cipher: message authentication failed`, which reads as corrupt data
// rather than as a missing setting. The first credentialed run ever dispatched
// in production died that way on 2026-08-14.
func TestCheckSecretsMasterKeyRejectsTheDevDefaultOutsideLocal(t *testing.T) {
	err := checkSecretsMasterKey(config.Config{
		Env:                   "production",
		SecretsKeyProvider:    "local",
		SecretsMasterKeyLocal: config.DefaultSecretsMasterKeyLocal,
	})
	if err == nil {
		t.Fatal("a production dispatcher holding the local-dev master key must refuse to start: it cannot unwrap anything cmd/api sealed, so every credentialed run it claims will fail")
	}
	if !strings.Contains(err.Error(), "SECRETS_MASTER_KEY_LOCAL") {
		t.Fatalf("the error must name the missing variable so an operator can act on it, got %q", err)
	}
}

func TestCheckSecretsMasterKeyAllowsTheDevDefaultLocally(t *testing.T) {
	if err := checkSecretsMasterKey(config.Config{
		Env:                   "local",
		SecretsKeyProvider:    "local",
		SecretsMasterKeyLocal: config.DefaultSecretsMasterKeyLocal,
	}); err != nil {
		t.Fatalf("local development must keep working without provisioning a key out of band, got %v", err)
	}
}

func TestCheckSecretsMasterKeyAcceptsAnExplicitProductionKey(t *testing.T) {
	if err := checkSecretsMasterKey(config.Config{
		Env:                   "production",
		SecretsKeyProvider:    "local",
		SecretsMasterKeyLocal: "a-real-32-byte-production-key!!!",
	}); err != nil {
		t.Fatalf("an explicitly configured key is the supported production posture, got %v", err)
	}
}

// "kms" does not read the local master key at all, so holding the local-dev
// default alongside it is not a misconfiguration and must not block boot.
func TestCheckSecretsMasterKeyIgnoresTheLocalKeyUnderKMS(t *testing.T) {
	if err := checkSecretsMasterKey(config.Config{
		Env:                   "production",
		SecretsKeyProvider:    "kms",
		SecretsMasterKeyLocal: config.DefaultSecretsMasterKeyLocal,
	}); err != nil {
		t.Fatalf("the kms provider does not use SecretsMasterKeyLocal, got %v", err)
	}
}
