// Command dispatcher is the long-lived run-execution worker: it polls the
// GSI2 run queue (docs/PRD.md §8.5), atomically claims one queued run at a
// time (internal/dispatch.Dispatcher — repository.RunRepository.Claim
// under the hood, queued->running, apperr.ErrConflict absorbed as "another
// dispatcher won"), and executes it by shelling out to the runner CLI's
// `run` command (internal/dispatch.ExecRunExecutor). Alongside that, on the
// same worker loop (a second goroutine in this same process, started and
// torn down together with the dispatcher below), it runs
// internal/dispatch.Sweeper: the compensation path for a dispatcher killed
// mid-Execute, which Dispatcher.Tick's own in-process compensating Fail
// call can never reach because the goroutine that would run it is the one
// that got killed. See ADR 0010.
//
// This is docker-compose.yml's `runner` service's entrypoint — replacing
// the one-shot `heartbeat` smoke test with a real, restart-policy-backed
// worker that actually drains the queue POST /projects/{id}/runs fills.
// Never exits on its own in normal operation; SIGINT/SIGTERM (compose
// stop/down) triggers a graceful shutdown that lets an in-flight Execute
// finish before the process exits.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/config"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dispatch"
	"github.com/ryabinski-labs/discernive/backend/internal/procenv"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

// checkSecretsMasterKey applies the same master-key guard cmd/api applies to
// itself, for the same reason and with more urgency: this process is the only
// one that *unwraps* what the API sealed, so a key it does not share with the
// API is not a weaker secret, it is the wrong secret.
//
// Without this guard the failure is silent and deferred. config's optionalEnv
// falls back to DefaultSecretsMasterKeyLocal when SECRETS_MASTER_KEY_LOCAL is
// unset, so the dispatcher boots clean, reports healthy, drains the queue, and
// fails only the runs that actually carry a credential — with `cipher: message
// authentication failed`, which reads like corrupt data rather than a missing
// setting. Every uncredentialed run keeps passing, because
// projects.OpenCredentialsForRunDispatch returns early on an empty credential
// and never touches the key at all.
//
// That is exactly what happened on 2026-08-14: the deployed
// discernive-runner-runtime secret carried four keys and not this one
// (infra/production/README.md documented it that way), so the first
// credentialed run ever dispatched in production died 15 seconds after enqueue,
// and the credential feature was revealed to have never worked there at all.
// Failing at boot converts that into a crash-loop the deploy catches —
// infra/kubernetes/production/runner.yml's minReadySeconds already makes a
// boot-crash fail the rollout rather than ship behind it.
//
// This cannot verify that the two processes hold the *same* key — nothing
// short of a trial decrypt could — so it catches the one mismatch that is
// silent and systematic (unset here, set there) rather than every possible one.
func checkSecretsMasterKey(cfg config.Config) error {
	if cfg.Env != "local" && cfg.SecretsKeyProvider == "local" && cfg.SecretsMasterKeyLocal == config.DefaultSecretsMasterKeyLocal {
		return fmt.Errorf("dispatcher: SECRETS_MASTER_KEY_LOCAL must be set explicitly outside Env=local when SECRETS_KEY_PROVIDER=local, and must match the value cmd/api seals with")
	}
	return nil
}

// DefaultSweepIntervalSeconds is how often the sweeper checks for runs with
// an expired lease when SWEEP_INTERVAL_SECONDS isn't set.
const DefaultSweepIntervalSeconds = 30

// startupTimeout bounds building the DynamoDB client and ensuring the
// table exists — generous headroom for DynamoDB Local on a cold `docker
// compose up`, short enough that a genuinely unreachable database fails
// the process (and, with it, its restart-policy-driven retries) instead of
// hanging forever.
const startupTimeout = 30 * time.Second

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "dispatcher: fatal:", err)
		os.Exit(1)
	}
}

func run() error {
	// Not config.Load: the dispatcher sends no mail, so the production
	// MAIL_MODE guard has nothing to judge here. See the doc comment on
	// LoadWithoutMailDelivery for what happened when it was held to it anyway.
	cfg, err := config.LoadWithoutMailDelivery()
	if err != nil {
		return fmt.Errorf("loading config: %w", err)
	}

	if err := checkSecretsMasterKey(cfg); err != nil {
		return err
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: parseLevel(cfg.LogLevel)}))
	slog.SetDefault(logger)

	// #278: take the platform's secrets out of this process's exec-time environ
	// block, before the worker loop can start a run.
	//
	// The allowlists that were supposed to hold this line — runnerEnvironment
	// here and buildChildEnv in the runner — both work, and both are the wrong
	// place. A repository command runs as a descendant of this process under the
	// same uid, so `cat /proc/1/environ` handed it AWS_SECRET_ACCESS_KEY and
	// GEMINI_API_KEY whatever the child's own environment said. Config is loaded
	// by now, so every value this process needs is already in Go's copy; what
	// remains in the block is only readable, never read.
	//
	// Ordering is the requirement, not the call: this must happen before
	// anything that can execute repository-supplied code exists. It is also the
	// reason this is not deferred to a later, tidier place in run().
	//
	// Advisory on purpose. A dispatcher that cannot scrub is still a working
	// dispatcher carrying a documented exposure; failing the boot would turn
	// defence in depth into a new way for the platform to be down, and
	// minReadySeconds would then fail the deploy on top of it.
	if result, err := procenv.Scrub(procenv.DefaultKeep); err != nil {
		if errors.Is(err, procenv.ErrUnsupported) {
			slog.Debug("environ scrub not applicable on this platform")
		} else {
			slog.Warn("environ scrub failed; platform secrets remain readable via /proc to any process running as this uid", "error", err)
		}
	} else if !result.Verified {
		slog.Warn("environ scrub reported success but its own re-read still found a scrubbed value", "result", result.String())
	} else {
		slog.Info("environ scrubbed", "scrubbed", result.Scrubbed, "kept", result.Kept)
	}

	startupCtx, cancelStartup := context.WithTimeout(context.Background(), startupTimeout)
	defer cancelStartup()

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

	// Mirrors cmd/api's own local-only auto-bootstrap: in every other env
	// the table is provisioned out of band (infra/terraform), and a
	// missing table there should fail loudly, not silently create one.
	if cfg.Env == "local" {
		if err := client.EnsureTable(startupCtx); err != nil {
			return fmt.Errorf("ensuring table: %w", err)
		}
	}

	runs := repository.NewRunRepository(client)
	projectRepo := repository.NewProjectRepository(client)

	// FR-2.1. The dispatcher is the run-dispatch path, and therefore the one
	// process in the system that is allowed to recover a project's
	// credentials as plaintext (internal/secrets/doc.go). It holds the key
	// provider so the API never has to, and each value exists only as one
	// child process's environment for the length of one run.
	// The tenant's AgentDraft account is merged over each project's own
	// credentials here rather than stored per project, so rotating the key
	// once in Settings -> Integrations reaches every project the tenant owns
	// on its next run. See internal/dispatch.mergeAgentDraftCredentials.
	agentDraftRepo := repository.NewAgentDraftIntegrationRepository(client)
	credentials, err := dispatch.NewSecretsCredentialResolver(cfg.SecretsKeyProvider, []byte(cfg.SecretsMasterKeyLocal), cfg.SecretsKMSKeyID, agentDraftRepo.Get)
	if err != nil {
		return fmt.Errorf("building run credential resolver: %w", err)
	}

	runnerCommand := getenvDefault("RUNNER_COMMAND", "node")
	runnerEntryPoint := getenvDefault("RUNNER_ENTRYPOINT", "/app/runner/dist/index.js")
	executor := dispatch.NewExecRunExecutor(dispatch.ExecRunExecutorConfig{
		Command:     runnerCommand,
		EntryPoint:  runnerEntryPoint,
		Credentials: credentials,
	})

	d := dispatch.New(runs, projectRepo, executor, dispatch.WithLogger(logger))
	sweeper := dispatch.NewSweeper(runs, dispatch.WithSweeperLogger(logger))

	pollInterval := dispatch.DefaultPollInterval
	if raw := os.Getenv("DISPATCH_POLL_INTERVAL_SECONDS"); raw != "" {
		seconds, parseErr := strconv.Atoi(raw)
		if parseErr != nil || seconds <= 0 {
			return fmt.Errorf("DISPATCH_POLL_INTERVAL_SECONDS must be a positive integer; got %q", raw)
		}
		pollInterval = time.Duration(seconds) * time.Second
	}

	sweepInterval := time.Duration(DefaultSweepIntervalSeconds) * time.Second
	if raw := os.Getenv("SWEEP_INTERVAL_SECONDS"); raw != "" {
		seconds, parseErr := strconv.Atoi(raw)
		if parseErr != nil || seconds <= 0 {
			return fmt.Errorf("SWEEP_INTERVAL_SECONDS must be a positive integer; got %q", raw)
		}
		sweepInterval = time.Duration(seconds) * time.Second
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	logger.Info("dispatcher: starting",
		"poll_interval", pollInterval.String(), "sweep_interval", sweepInterval.String(),
		"runner_command", runnerCommand, "runner_entrypoint", runnerEntryPoint)

	// The dispatcher and the sweeper run as two goroutines of this one
	// worker process/loop — not two separate deployables — so a single
	// `runner` service (docker-compose.yml) both claims+executes runs and
	// recovers ones a dead sibling instance abandoned mid-Execute. Either
	// loop returning (context cancelled, or — Tick/Sweep errors are
	// already absorbed internally and logged, never propagated — an
	// unexpected fatal error) triggers shutdown of both via ctx/stop.
	var wg sync.WaitGroup
	var dispatchErr, sweepErr error

	wg.Add(2)
	go func() {
		defer wg.Done()
		defer stop()
		dispatchErr = d.Run(ctx, pollInterval)
	}()
	go func() {
		defer wg.Done()
		defer stop()
		sweepErr = sweeper.Run(ctx, sweepInterval)
	}()
	wg.Wait()

	if dispatchErr != nil && ctx.Err() == nil {
		return fmt.Errorf("dispatcher loop: %w", dispatchErr)
	}
	if sweepErr != nil && ctx.Err() == nil {
		return fmt.Errorf("sweeper loop: %w", sweepErr)
	}
	logger.Info("dispatcher: shutting down (signal received)")
	return nil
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

func getenvDefault(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}
