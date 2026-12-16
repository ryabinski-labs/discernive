package main

import (
	"context"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/sesv2"

	"github.com/ryabinski-labs/discernive/backend/internal/config"
	"github.com/ryabinski-labs/discernive/backend/internal/monitor"
)

// A monitor that fails to start is at least loud about it on stderr — the
// one channel that exists before the notifier it would otherwise page
// through is even built. Mirrors cmd/dispatcher's identical test for the
// identical reason: a process whose job is noticing failure had better not
// fail silently itself.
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
		t.Fatal("run() returned nil with no configuration at all; the monitor should refuse to start rather than come up half-configured")
	}
	if !strings.Contains(err.Error(), "loading config") {
		t.Errorf("error does not say which stage failed: %v", err)
	}
	if !strings.Contains(err.Error(), "APP_ENV") {
		t.Errorf("error does not name the variable an operator has to fix: %v", err)
	}
}

// Config loads fine here, so run() reaches its own startup-timeout context
// and calls buildNotifier — unlike the test above, which never gets past
// config.LoadWithoutMailDelivery. Recipients are deliberately left unset so
// this fails inside buildNotifier itself, before db.NewClient would need a
// real DynamoDB endpoint.
func TestRunReachesNotifierBuildBeforeTouchingTheDatabase(t *testing.T) {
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
	t.Setenv("APP_ENV", "production")
	t.Setenv("AUTH_ALLOWED_EMAILS", "ops@example.com")
	t.Setenv("MONITOR_ALERT_RECIPIENTS", "")

	err := run()
	if err == nil {
		t.Fatal("run() returned nil with no alert recipients configured in production")
	}
	if !strings.Contains(err.Error(), "MONITOR_ALERT_RECIPIENTS") {
		t.Errorf("error does not name the variable an operator has to fix: %v", err)
	}
}

func TestBuildNotifierRefusesProductionWithNoRecipients(t *testing.T) {
	t.Setenv("MONITOR_ALERT_RECIPIENTS", "")

	_, err := buildNotifier(context.Background(), config.Config{Env: "production"}, slog.Default())
	if err == nil {
		t.Fatal("a production monitor with nowhere to send an alert must refuse to start — that state is indistinguishable at runtime from one whose alerts never fire")
	}
	if !strings.Contains(err.Error(), "MONITOR_ALERT_RECIPIENTS") {
		t.Errorf("error does not name the variable an operator has to fix: %v", err)
	}
}

func TestBuildNotifierFallsBackToLogNotifierOutsideProduction(t *testing.T) {
	t.Setenv("MONITOR_ALERT_RECIPIENTS", "")

	n, err := buildNotifier(context.Background(), config.Config{Env: "local"}, slog.Default())
	if err != nil {
		t.Fatalf("local development must keep working without provisioning alert recipients, got %v", err)
	}
	if _, ok := n.(*monitor.LogNotifier); !ok {
		t.Fatalf("got %T, want *monitor.LogNotifier", n)
	}
}

func TestBuildNotifierUsesSESAPIWhenRecipientsAreConfigured(t *testing.T) {
	t.Setenv("MONITOR_ALERT_RECIPIENTS", "oncall@example.com, second@example.com")

	n, err := buildNotifier(context.Background(), config.Config{
		Env:            "production",
		AWSRegion:      "us-east-1",
		SESFromAddress: "monitor@example.com",
	}, slog.Default())
	if err != nil {
		t.Fatalf("a production config with recipients and a sender must build cleanly, got %v", err)
	}
	if _, ok := n.(*monitor.SESAPINotifier); !ok {
		t.Fatalf("got %T, want *monitor.SESAPINotifier", n)
	}
}

func TestBuildNotifierUsesStaticCredentialsWhenConfigured(t *testing.T) {
	t.Setenv("MONITOR_ALERT_RECIPIENTS", "oncall@example.com")

	// AWSAccessKeyID/AWSSecretAccessKey set: this DOKS cluster has no
	// IRSA/OIDC pod identity, so this is the only credential path the
	// monitor pod actually uses in production — see
	// infra/production/iam.tf's discernive-production-monitor-runtime user.
	n, err := buildNotifier(context.Background(), config.Config{
		Env:                "production",
		AWSRegion:          "us-east-1",
		SESFromAddress:     "monitor@example.com",
		AWSAccessKeyID:     "AKIAEXAMPLE",
		AWSSecretAccessKey: "example-secret",
	}, slog.Default())
	if err != nil {
		t.Fatalf("a production config with static AWS credentials must build cleanly, got %v", err)
	}
	if _, ok := n.(*monitor.SESAPINotifier); !ok {
		t.Fatalf("got %T, want *monitor.SESAPINotifier", n)
	}
}

func TestBuildNotifierPropagatesSESAPIConfigErrors(t *testing.T) {
	t.Setenv("MONITOR_ALERT_RECIPIENTS", "oncall@example.com")

	// SESFromAddress deliberately left empty — NewSESAPINotifier requires a sender.
	_, err := buildNotifier(context.Background(), config.Config{Env: "production", AWSRegion: "us-east-1"}, slog.Default())
	if err == nil {
		t.Fatal("a monitor with no configured sender address must refuse to start, not silently drop it")
	}
}

func TestNotifierKind(t *testing.T) {
	if got := notifierKind(monitor.NewLogNotifier(nil)); got != "log (not delivery)" {
		t.Errorf("got %q, want %q", got, "log (not delivery)")
	}

	awsCfg, err := awsconfig.LoadDefaultConfig(context.Background(), awsconfig.WithRegion("us-east-1"))
	if err != nil {
		t.Fatalf("building the AWS config fixture: %v", err)
	}
	sesNotifier, err := monitor.NewSESAPINotifier(sesv2.NewFromConfig(awsCfg), monitor.SESAPIConfig{
		From:       "monitor@example.com",
		Recipients: []string{"oncall@example.com"},
	})
	if err != nil {
		t.Fatalf("building the SESAPINotifier fixture: %v", err)
	}
	if got := notifierKind(sesNotifier); got != "ses-api" {
		t.Errorf("got %q, want %q", got, "ses-api")
	}
}

func TestSplitAndTrim(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want []string
	}{
		{"empty string", "", nil},
		{"single address", "oncall@example.com", []string{"oncall@example.com"}},
		{"multiple with surrounding whitespace", " a@example.com , b@example.com ", []string{"a@example.com", "b@example.com"}},
		{"blank entries between commas are dropped", "a@example.com,,b@example.com", []string{"a@example.com", "b@example.com"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := splitAndTrim(c.in)
			if len(got) != len(c.want) {
				t.Fatalf("splitAndTrim(%q) = %v, want %v", c.in, got, c.want)
			}
			for i := range got {
				if got[i] != c.want[i] {
					t.Errorf("splitAndTrim(%q)[%d] = %q, want %q", c.in, i, got[i], c.want[i])
				}
			}
		})
	}
}

func TestMustDuration(t *testing.T) {
	const secondsKey = "MONITOR_TEST_INTERVAL_SECONDS"
	const minutesKey = "MONITOR_TEST_GRACE_MINUTES"

	t.Run("unset falls back to default", func(t *testing.T) {
		_ = os.Unsetenv(secondsKey)
		if got := mustDuration(secondsKey, 5*time.Second); got != 5*time.Second {
			t.Errorf("got %v, want 5s", got)
		}
	})

	t.Run("non-numeric falls back to default", func(t *testing.T) {
		t.Setenv(secondsKey, "not-a-number")
		if got := mustDuration(secondsKey, 5*time.Second); got != 5*time.Second {
			t.Errorf("got %v, want 5s", got)
		}
	})

	t.Run("zero or negative falls back to default", func(t *testing.T) {
		t.Setenv(secondsKey, "0")
		if got := mustDuration(secondsKey, 5*time.Second); got != 5*time.Second {
			t.Errorf("got %v, want 5s", got)
		}
	})

	t.Run("_SECONDS suffix is interpreted as seconds", func(t *testing.T) {
		t.Setenv(secondsKey, "30")
		if got := mustDuration(secondsKey, 5*time.Second); got != 30*time.Second {
			t.Errorf("got %v, want 30s", got)
		}
	})

	t.Run("_MINUTES suffix is interpreted as minutes", func(t *testing.T) {
		t.Setenv(minutesKey, "10")
		if got := mustDuration(minutesKey, 5*time.Minute); got != 10*time.Minute {
			t.Errorf("got %v, want 10m", got)
		}
	})
}

// mustRatio differs from mustDuration in exactly one way that matters: zero
// is a setting, not a fallback. Passing "0" restores the alert-on-every-
// dollar-over behaviour the budget check had before it learned the two
// enforcement modes apart, so treating it as "unset" would take that escape
// hatch away silently.
func TestMustRatio(t *testing.T) {
	const key = "MONITOR_TEST_OVERRUN_RATIO"

	t.Run("unset falls back to default", func(t *testing.T) {
		_ = os.Unsetenv(key)
		if got := mustRatio(key, 0.25); got != 0.25 {
			t.Errorf("got %v, want 0.25", got)
		}
	})

	t.Run("non-numeric falls back to default", func(t *testing.T) {
		t.Setenv(key, "a quarter")
		if got := mustRatio(key, 0.25); got != 0.25 {
			t.Errorf("got %v, want 0.25", got)
		}
	})

	// A different default here on purpose: it proves the fallback returns
	// what the caller passed rather than a constant that happens to match
	// DefaultBudgetOverrunRatio.
	t.Run("negative falls back to default", func(t *testing.T) {
		t.Setenv(key, "-0.5")
		if got := mustRatio(key, 0.4); got != 0.4 {
			t.Errorf("got %v, want 0.4", got)
		}
	})

	t.Run("zero is honoured, not treated as unset", func(t *testing.T) {
		t.Setenv(key, "0")
		if got := mustRatio(key, 0.25); got != 0 {
			t.Errorf("got %v, want 0", got)
		}
	})

	t.Run("a fraction is read as given", func(t *testing.T) {
		t.Setenv(key, "0.5")
		if got := mustRatio(key, 0.25); got != 0.5 {
			t.Errorf("got %v, want 0.5", got)
		}
	})
}

func TestGetenvDefault(t *testing.T) {
	const key = "MONITOR_TEST_GETENV_DEFAULT_KEY"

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
		t.Setenv(key, "http://api.default.svc.cluster.local/readyz")
		if got := getenvDefault(key, "fallback"); got != "http://api.default.svc.cluster.local/readyz" {
			t.Errorf("got %q, want the configured value", got)
		}
	})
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
