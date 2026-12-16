// Command monitor is docs/PRD.md §10.6's watcher: a third process that
// probes the platform from outside and pages a human when it cannot see
// progress, rather than waiting for one to read pod logs and find out.
//
// It shares no process with the API or the dispatcher on purpose — see
// docs/adr/0035-the-watcher-is-a-third-process.md. On 2026-08-10 the API was
// healthy and the dispatcher was alive and heartbeating throughout the
// outage; a watcher embedded in either would have stayed silent for exactly
// as long as it did.
package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/sesv2"

	"github.com/ryabinski-labs/discernive/backend/internal/config"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/monitor"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

// defaultReadyzURL is the API's in-cluster Service address — never the
// public hostname. Probing the public name from inside the cluster is the
// exact mistake (b078941) that caused the 2026-08-10 outage: it hairpins
// into the ingress LoadBalancer's PROXY-protocol listener and the
// connection is dropped for a reason that has nothing to do with
// readiness. infra/kubernetes/production/runner.yml points
// CONTROL_PLANE_URL at this same host for the same reason.
const defaultReadyzURL = "http://discernive-api.default.svc.cluster.local/readyz"

// startupTimeout bounds building the DynamoDB client — see cmd/dispatcher's
// identical constant.
const startupTimeout = 30 * time.Second

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "monitor: fatal:", err)
		os.Exit(1)
	}
}

func run() error {
	// This process delivers alert mail directly through the SES API, not
	// through internal/auth's magic-link Mailer, so the production
	// MAIL_MODE guard (which is a statement about magic-link delivery) has
	// nothing to judge here — the same reasoning cmd/dispatcher's doc
	// comment gives for the same call.
	cfg, err := config.LoadWithoutMailDelivery()
	if err != nil {
		return fmt.Errorf("loading config: %w", err)
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: parseLevel(cfg.LogLevel)}))
	slog.SetDefault(logger)

	startupCtx, cancelStartup := context.WithTimeout(context.Background(), startupTimeout)
	defer cancelStartup()

	notifier, err := buildNotifier(startupCtx, cfg, logger)
	if err != nil {
		return err
	}

	client, err := db.NewClient(startupCtx, db.Config{
		TableName:       cfg.DynamoDBTableName,
		Region:          cfg.AWSRegion,
		Endpoint:        cfg.DynamoDBEndpoint,
		AccessKeyID:     cfg.AWSAccessKeyID,
		SecretAccessKey: cfg.AWSSecretAccessKey,
	})
	if err != nil {
		return fmt.Errorf("building dynamodb client: %w", err)
	}
	if cfg.Env == "local" {
		if err := client.EnsureTable(startupCtx); err != nil {
			return fmt.Errorf("ensuring table: %w", err)
		}
	}

	runs := repository.NewRunRepository(client)
	readyzURL := getenvDefault("MONITOR_READYZ_URL", defaultReadyzURL)

	checks := []monitor.Check{
		monitor.NewRunStalledCheck(runs, monitor.WithStallGrace(mustDuration("MONITOR_STALL_GRACE_MINUTES", monitor.DefaultStallGrace))),
		monitor.NewAPIUnreadyCheck(readyzURL, monitor.WithProbeClient(&http.Client{Timeout: monitor.DefaultProbeTimeout})),
		monitor.NewDispatchFailureCheck(runs),
		monitor.NewBudgetBreachCheck(runs, monitor.WithBudgetOverrunRatio(mustRatio("MONITOR_BUDGET_OVERRUN_RATIO", monitor.DefaultBudgetOverrunRatio))),
	}

	m := monitor.New(notifier, checks,
		monitor.WithLogger(logger),
		monitor.WithRenotify(mustDuration("MONITOR_RENOTIFY_MINUTES", monitor.DefaultRenotify)),
	)

	interval := mustDuration("MONITOR_INTERVAL_SECONDS", monitor.DefaultInterval)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	logger.Info("monitor: starting",
		"interval", interval.String(), "readyz_url", readyzURL, "notifier", notifierKind(notifier))

	err = m.Run(ctx, interval)
	if err != nil && ctx.Err() == nil {
		return fmt.Errorf("monitor loop: %w", err)
	}
	logger.Info("monitor: shutting down (signal received)")
	return nil
}

// buildNotifier chooses delivery. Production with no recipients configured
// is refused at boot rather than falling back to LogNotifier: a monitor
// that silently logs to a stream nobody reads is the 2026-08-10 failure
// mode again — the information existed, it just reached nobody.
func buildNotifier(ctx context.Context, cfg config.Config, logger *slog.Logger) (monitor.Notifier, error) {
	recipients := splitAndTrim(os.Getenv("MONITOR_ALERT_RECIPIENTS"))
	if len(recipients) == 0 {
		if cfg.Env == "production" {
			return nil, fmt.Errorf("monitor: MONITOR_ALERT_RECIPIENTS must be set in production — a monitor with nowhere to send is indistinguishable at runtime from one whose alerts never fire")
		}
		return monitor.NewLogNotifier(logger), nil
	}

	// Mirrors internal/db.NewClient's credential resolution: static
	// AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY when set (the only way a pod
	// gets AWS credentials on this DOKS cluster today — there is no
	// IRSA/OIDC pod identity here), otherwise the SDK's default chain.
	optFns := []func(*awsconfig.LoadOptions) error{awsconfig.WithRegion(cfg.AWSRegion)}
	if cfg.AWSAccessKeyID != "" || cfg.AWSSecretAccessKey != "" {
		optFns = append(optFns, awsconfig.WithCredentialsProvider(
			credentials.NewStaticCredentialsProvider(cfg.AWSAccessKeyID, cfg.AWSSecretAccessKey, ""),
		))
	}
	awsCfg, err := awsconfig.LoadDefaultConfig(ctx, optFns...)
	if err != nil {
		return nil, fmt.Errorf("monitor: loading AWS config for SES: %w", err)
	}

	return monitor.NewSESAPINotifier(sesv2.NewFromConfig(awsCfg), monitor.SESAPIConfig{
		From:             cfg.SESFromAddress,
		Recipients:       recipients,
		ConfigurationSet: cfg.SESConfigurationSet,
	})
}

func notifierKind(n monitor.Notifier) string {
	if _, ok := n.(*monitor.LogNotifier); ok {
		return "log (not delivery)"
	}
	return "ses-api"
}

func splitAndTrim(raw string) []string {
	if raw == "" {
		return nil
	}
	var out []string
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		if part != "" {
			out = append(out, part)
		}
	}
	return out
}

// mustDuration reads key as a count of the unit named by def (minutes for
// renotify/grace, seconds for interval — matching cmd/dispatcher's own
// SWEEP_INTERVAL_SECONDS convention) and falls back to def when unset.
func mustDuration(key string, def time.Duration) time.Duration {
	raw := os.Getenv(key)
	if raw == "" {
		return def
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return def
	}
	if strings.HasSuffix(key, "_SECONDS") {
		return time.Duration(n) * time.Second
	}
	return time.Duration(n) * time.Minute
}

// mustRatio reads key as a fraction (e.g. "0.25") and falls back to def when
// unset or unparseable. Unlike mustDuration it accepts zero, because zero is
// a meaningful setting for the one caller: alert on every dollar over the
// ceiling, which is what this check did before it learned the difference
// between the two enforcement modes.
func mustRatio(key string, def float64) float64 {
	raw := os.Getenv(key)
	if raw == "" {
		return def
	}
	v, err := strconv.ParseFloat(raw, 64)
	if err != nil || v < 0 {
		return def
	}
	return v
}

func getenvDefault(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func parseLevel(level string) slog.Level {
	switch level {
	case "debug":
		return slog.LevelDebug
	case "warn":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}
