// Command api is the control plane's HTTP entrypoint.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/go-webauthn/webauthn/webauthn"

	"github.com/ryabinski-labs/discernive/backend/internal/artifacts"
	"github.com/ryabinski-labs/discernive/backend/internal/auth"
	"github.com/ryabinski-labs/discernive/backend/internal/capabilities"
	"github.com/ryabinski-labs/discernive/backend/internal/config"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/github"
	"github.com/ryabinski-labs/discernive/backend/internal/integrations"
	"github.com/ryabinski-labs/discernive/backend/internal/projects"
	"github.com/ryabinski-labs/discernive/backend/internal/redact"
	"github.com/ryabinski-labs/discernive/backend/internal/reports"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
	"github.com/ryabinski-labs/discernive/backend/internal/runs"
	"github.com/ryabinski-labs/discernive/backend/internal/safety"
	"github.com/ryabinski-labs/discernive/backend/internal/sandbox"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
	"github.com/ryabinski-labs/discernive/backend/internal/skills"
	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

const (
	shutdownTimeout = 10 * time.Second
	// startupTimeout bounds building the DynamoDB client and (in "local"
	// env only) ensuring the table exists — generous headroom for
	// DynamoDB Local on a cold `make up`, short enough that a genuinely
	// unreachable database fails startup instead of hanging.
	startupTimeout = 30 * time.Second

	// healthcheckTimeout bounds the self-check HTTP round trip
	// --healthcheck makes against its own listener — short, since a
	// process healthy enough to answer at all answers near-instantly.
	healthcheckTimeout = 3 * time.Second

	// healthcheckFlag is the exec-form argv[1] docker-compose's healthcheck
	// invokes: `["CMD", "/app/api", "--healthcheck"]`. The run image is
	// gcr.io/distroless/static (no shell, no curl, no wget — see
	// backend/Dockerfile's doc comment on why), so a HEALTHCHECK can't shell
	// out to a probe tool the way dynamodb-local's or mailhog's can; the
	// binary probes itself instead. Exec form calls the binary directly
	// (no shell needed to parse `[]`), so this works without one.
	healthcheckFlag = "--healthcheck"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == healthcheckFlag {
		if err := runHealthcheck(); err != nil {
			fmt.Fprintln(os.Stderr, "api: healthcheck failed:", err)
			os.Exit(1)
		}
		os.Exit(0)
	}

	// No logger exists until config.Load succeeds (log level comes from
	// config), so a startup failure — including the missing-required-var
	// case — is reported on stderr with a clear, named reason and a non-zero
	// exit code rather than a panic or a silent no-op.
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "api: fatal:", err)
		os.Exit(1)
	}
}

// runHealthcheck implements `--healthcheck`: a liveness probe the running
// process makes against its own `GET /healthz`, over loopback, using only
// the standard library — no external tool required in the container. It
// reads PORT directly from the environment rather than going through
// config.Load so a probe never fails on an unrelated required-var check;
// it only ever reports what docker-compose's HEALTHCHECK cares about,
// whether this process is accepting and answering HTTP requests.
// healthcheckPort resolves the port the probe dials: PORT, or the same
// default config.Load applies when it is unset.
//
// Split out from runHealthcheck so the defaulting can be asserted without a
// network call. It used to be tested by unsetting PORT and requiring an
// error, which quietly assumed nothing on the machine was listening on 8080
// — and inverted the moment something healthy was, because a probe that
// reaches a healthy server correctly returns nil.
func healthcheckPort() string {
	if port := os.Getenv("PORT"); port != "" {
		return port
	}
	return defaultHealthcheckPort
}

// defaultHealthcheckPort must match config.defaultPort, which is unexported.
const defaultHealthcheckPort = "8080"

func runHealthcheck() error {
	port := healthcheckPort()

	ctx, cancel := context.WithTimeout(context.Background(), healthcheckTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:"+port+"/healthz", nil) //nolint:gosec // G704: fixed loopback host, port is this process's own PORT env var (or its own hardcoded default) — never external/network input
	if err != nil {
		return fmt.Errorf("building healthcheck request: %w", err)
	}

	resp, err := http.DefaultClient.Do(req) //nolint:gosec // G704: same fixed-loopback request built above
	if err != nil {
		return fmt.Errorf("GET /healthz: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET /healthz: unexpected status %d", resp.StatusCode)
	}
	return nil
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("api: loading config: %w", err)
	}

	logger := newLogger(cfg)
	slog.SetDefault(logger)

	// RunnerHMACSecret's local-dev default is fine for Env == "local" only
	// (see config.DefaultRunnerHMACSecretLocal's doc comment) — anywhere
	// else it must be set explicitly, or the internal event-ingest channel
	// would be "secured" by a value published in this repo's source.
	if cfg.Env != "local" && cfg.RunnerHMACSecret == config.DefaultRunnerHMACSecretLocal {
		return fmt.Errorf("api: RUNNER_HMAC_SECRET must be set explicitly outside Env=local")
	}

	// Same rule for the secrets-at-rest master key (internal/secrets): the
	// in-source local-dev default is fine only for Env == "local". This
	// only bites when SecretsKeyProvider is "local" — "kms" doesn't use
	// this value at all, see internal/secrets/provider.go.
	if cfg.Env != "local" && cfg.SecretsKeyProvider == "local" && cfg.SecretsMasterKeyLocal == config.DefaultSecretsMasterKeyLocal {
		return fmt.Errorf("api: SECRETS_MASTER_KEY_LOCAL must be set explicitly outside Env=local when SECRETS_KEY_PROVIDER=local")
	}

	startupCtx, processCtx, stopContexts := runContexts(context.Background())
	defer stopContexts()

	dbClient, err := newDBClient(startupCtx, cfg)
	if err != nil {
		return fmt.Errorf("api: %w", err)
	}
	secretsMgr, err := newSecretsManager(cfg)
	if err != nil {
		return fmt.Errorf("api: building secrets manager: %w", err)
	}
	patClient, err := github.NewPATClient(cfg.GitHubAPIBaseURL)
	if err != nil {
		return fmt.Errorf("api: building GitHub PAT client: %w", err)
	}

	// GET /readyz answers "can this replica serve real traffic", which for
	// this process means "can it reach its single table". /healthz stays a
	// dependency-free liveness probe.
	routes.ConfigureReadiness(map[string]routes.ReadinessChecker{"dynamodb": dbClient})

	wireAuth(cfg, logger, dbClient)
	var githubSvc *github.Service
	var snapshotter runs.Snapshotter
	if cfg.GitHubAppEnabled {
		client, clientErr := github.NewClient(github.Config{AppID: cfg.GitHubAppID, PrivateKeyBase64: cfg.GitHubAppPrivateKeyBase64, APIBaseURL: cfg.GitHubAPIBaseURL})
		if clientErr != nil {
			return fmt.Errorf("api: building GitHub App client: %w", clientErr)
		}
		snapshotter = client
		githubSvc = github.NewService(client, repository.NewGitHubIntegrationRepository(dbClient))
	}
	routes.ConfigureGitHub(githubSvc)
	// Wired first because both wireRuns and wireProjects take it: the
	// tenant's account-wide GitHub token is what a project inherits when it
	// carries none of its own, and both the "must this project supply one?"
	// question and the "which token does this run clone with?" question are
	// answered from this one service.
	tenantGitHubPAT := wireIntegrations(dbClient, secretsMgr, patClient)
	runsSvc, err := wireRuns(startupCtx, processCtx, cfg, dbClient, snapshotter, patClient, secretsMgr, tenantGitHubPAT)
	if err != nil {
		return fmt.Errorf("api: wiring runs: %w", err)
	}
	if err := wireProjects(cfg, dbClient, secretsMgr, tenantGitHubPAT, githubSvc); err != nil {
		return fmt.Errorf("api: wiring projects: %w", err)
	}
	wireReports(dbClient, runsSvc)
	if err := wireCapabilities(dbClient); err != nil {
		return fmt.Errorf("api: wiring capabilities: %w", err)
	}

	srv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           withRequestLogging(logger)(withCORS(cfg.CORSAllowedOrigins)(routes.NewRouter())),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	serveErr := make(chan error, 1)
	go func() {
		logger.Info("api: listening", "addr", srv.Addr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErr <- err
		}
	}()

	select {
	case err := <-serveErr:
		return fmt.Errorf("api: serve: %w", err)
	case <-processCtx.Done():
		logger.Info("api: shutdown signal received")
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()

	if err := srv.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("api: graceful shutdown: %w", err)
	}
	logger.Info("api: shutdown complete")
	return nil
}

// runContexts builds the two contexts run() needs and, more to the point,
// keeps them apart.
//
// startupCtx bounds *construction* — dialling DynamoDB, creating the local
// dev table — and carries startupTimeout as its deadline. processCtx has no
// deadline at all: it lives until the process is asked to stop, and it is
// the only context a background goroutine may be given.
//
// Conflating the two cost the ephemeral sandbox its entire reason to exist.
// The idle reaper was started on the startup context, so it returned from
// its first select within 30 seconds of every boot and never once ticked;
// nothing tore the sandbox down, and the only symptom was a node pool that
// stayed up and billed. The invariant that was violated — cancelling the
// startup context must not cancel the process context — is what
// TestRunContexts_StartupDeadlineDoesNotReachTheProcessContext pins.
//
// parent is a parameter so this is testable without installing signal
// handlers on the real process.
func runContexts(parent context.Context) (startupCtx, processCtx context.Context, stop func()) {
	processCtx, stopSignals := signal.NotifyContext(parent, os.Interrupt, syscall.SIGTERM)
	startupCtx, cancelStartup := context.WithTimeout(parent, startupTimeout)
	return startupCtx, processCtx, func() {
		cancelStartup()
		stopSignals()
	}
}

// newDBClient builds the single DynamoDB client every service in this
// process shares, ensuring the local-dev table exists first if
// Env == "local" (a deployed table is provisioned by infra/terraform, so
// this never runs outside local dev — docker-compose sets APP_ENV=local).
func newDBClient(ctx context.Context, cfg config.Config) (*db.Client, error) {
	dbClient, err := db.NewClient(ctx, db.Config{
		TableName:       cfg.DynamoDBTableName,
		Region:          cfg.AWSRegion,
		Endpoint:        cfg.DynamoDBEndpoint,
		AccessKeyID:     cfg.AWSAccessKeyID,
		SecretAccessKey: cfg.AWSSecretAccessKey,
	})
	if err != nil {
		return nil, fmt.Errorf("building dynamodb client: %w", err)
	}

	if cfg.Env == "local" {
		if err := dbClient.EnsureTable(ctx); err != nil {
			return nil, fmt.Errorf("ensuring local dynamodb table: %w", err)
		}
	}
	return dbClient, nil
}

// wireAuth builds the Mailer cfg.MailMode selects and the auth.Service,
// then registers the service with internal/routes so /auth/magic-link,
// /auth/verify and /auth/me (session-middleware-guarded) become reachable.
// It is the only place cmd/api constructs auth's dependencies — every other
// package that needs the running service reads it back through
// routes.Configure's package-level var.
func wireAuth(cfg config.Config, logger *slog.Logger, dbClient *db.Client) {
	mailer := newMailer(cfg, logger)

	options := []auth.Option{
		auth.WithMagicLinkTTL(time.Duration(cfg.MagicLinkTTLMinutes) * time.Minute),
		auth.WithSessionTTL(time.Duration(cfg.SessionTTLHours) * time.Hour),
		auth.WithAllowedEmails(cfg.AuthAllowedEmails),
		// Without this the allowlist is silent everywhere: a refused
		// magic-link request returns the same 200 as a real one by design,
		// and used to leave no trace at all for the operator who mistyped
		// their own address. See Service.logAttempt.
		auth.WithLogger(logger),
	}

	// Passkeys are opt-in per deployment. A misconfigured relying party is
	// worse than no passkeys at all — every registered credential stops
	// verifying — so a bad config is logged and passkeys stay off rather
	// than being wired up wrong. Magic link is unaffected either way.
	if rp := newRelyingParty(cfg, logger); rp != nil {
		options = append(options, auth.WithWebAuthn(rp))
	}

	svc := auth.NewService(dbClient, mailer, cfg.AuthTenantID, cfg.AppBaseURL, options...)
	routes.Configure(svc)
}

// newRelyingParty builds the passkey relying party, or nil when this
// deployment has not configured one.
func newRelyingParty(cfg config.Config, logger *slog.Logger) *webauthn.WebAuthn {
	if strings.TrimSpace(cfg.WebAuthnRPID) == "" || len(cfg.WebAuthnRPOrigins) == 0 {
		logger.Info("passkey sign-in disabled: set WEBAUTHN_RP_ID and WEBAUTHN_RP_ORIGINS to enable it")
		return nil
	}
	rp, err := webauthn.New(&webauthn.Config{
		RPID:          cfg.WebAuthnRPID,
		RPDisplayName: "Discernive",
		RPOrigins:     cfg.WebAuthnRPOrigins,
	})
	if err != nil {
		logger.Error("passkey sign-in disabled: invalid WebAuthn configuration", "error", err)
		return nil
	}
	logger.Info("passkey sign-in enabled", "rp_id", cfg.WebAuthnRPID, "rp_origins", cfg.WebAuthnRPOrigins)
	return rp
}

// wireRuns builds the run/event repositories, the "hmac-http"
// internal/transport.Transport POST /internal/runs/{id}/events is verified
// against, and the runs.Service, then registers it with internal/routes so
// the run lifecycle and SSE endpoints become reachable. It returns the
// built *runs.Service so wireReports can reuse its tenant-scoped run
// lookup (runs.Service.GetRun) rather than reimplementing it.
//
// Evidence storage is wired only when a bucket is configured. Its absence
// is not an error — locally there is no bucket, and a run there honestly
// reports no artifacts. A misconfigured bucket *is* an error, though: if
// EVIDENCE_BUCKET_NAME is set and the client cannot be built, starting
// anyway would silently discard every artifact a paid run captured.
// wireRuns takes both of run's contexts and keeps them apart on purpose.
// startupCtx carries a deadline and is only for construction; processCtx has
// none and lives until shutdown. Anything started with `go` here must be
// given processCtx — see runContexts for what that cost when it was not.
func wireRuns(startupCtx, processCtx context.Context, cfg config.Config, dbClient *db.Client, snapshotter runs.Snapshotter, patSnapshotter runs.PATSnapshotter, secretsMgr *secrets.Manager, tenantGitHubPAT runs.TenantGitHubPATSource) (*runs.Service, error) {
	runRepo := repository.NewRunRepository(dbClient)
	eventRepo := repository.NewEventRepository(dbClient)
	projectRepo := repository.NewProjectRepository(dbClient)
	capabilityRepo := repository.NewCapabilityRepository(dbClient)
	dimensionRepo := repository.NewRunCapabilityResultRepository(dbClient)
	findingRepo := repository.NewFindingRepository(dbClient)

	tp := transport.NewHMACHTTP([]byte(cfg.RunnerHMACSecret))

	options := make([]runs.Option, 0, 2)
	if snapshotter != nil {
		options = append(options, runs.WithSnapshotter(snapshotter))
	}
	if patSnapshotter != nil && secretsMgr != nil {
		options = append(options, runs.WithPATSnapshotter(patSnapshotter, secretsMgr))
	}
	if tenantGitHubPAT != nil {
		options = append(options, runs.WithTenantGitHubPATSource(tenantGitHubPAT))
	}
	if cfg.EvidenceBucketName != "" {
		store, err := artifacts.NewStore(startupCtx, artifacts.Config{
			Bucket:          cfg.EvidenceBucketName,
			Region:          cfg.AWSRegion,
			AccessKeyID:     cfg.AWSAccessKeyID,
			SecretAccessKey: cfg.AWSSecretAccessKey,
			Endpoint:        cfg.EvidenceEndpoint,
		})
		if err != nil {
			return nil, fmt.Errorf("building evidence store: %w", err)
		}
		options = append(options, runs.WithEvidence(store, repository.NewEvidenceRepository(dbClient)))
	} else {
		slog.Warn("api: EVIDENCE_BUCKET_NAME is unset; captured evidence will not be stored and runs will report no artifacts")
	}

	if cfg.DigitalOceanAPIToken != "" {
		// Provisioning a node pool without also scaling the runner Deployment
		// leaves an empty node and a queue nothing drains, so a scaler that
		// cannot be built is reported at the volume of the outage it causes
		// rather than swallowed into a silent no-op.
		var scaler sandbox.DeploymentScaler = sandbox.NoopScaler{}
		kubeScaler, scalerErr := sandbox.NewKubeDeploymentScaler(
			sandbox.WithScalerNamespace(cfg.SandboxNamespace),
			sandbox.WithScalerDeployment(cfg.SandboxRunnerDeployment),
		)
		if scalerErr != nil {
			slog.Error("api: ephemeral sandbox runner scaling unavailable; node pools will be provisioned but no runner will be scheduled onto them and queued runs will not start",
				"error", scalerErr,
				"deployment", cfg.SandboxRunnerDeployment,
			)
		} else {
			scaler = kubeScaler
		}

		provisioner := sandbox.NewDigitalOceanProvisioner(
			cfg.DigitalOceanAPIToken,
			cfg.DigitalOceanClusterID,
			sandbox.WithPoolName(cfg.SandboxPoolName),
			sandbox.WithNodeSize(cfg.SandboxNodeSize),
			sandbox.WithDeploymentScaler(scaler),
		)
		options = append(options, runs.WithSandboxProvisioner(provisioner))

		// Start background idle reaper to automatically shut down sandbox when queue is empty
		idleThreshold := time.Duration(cfg.SandboxIdleMinutes) * time.Minute
		queueChecker := sandbox.NewRepositoryRunQueueChecker(runRepo)
		reaper := sandbox.NewIdleReaper(provisioner, queueChecker, sandbox.WithIdleThreshold(idleThreshold))
		go reaper.Run(processCtx)
		slog.Info("api: ephemeral sandbox provisioning enabled with DigitalOcean",
			"cluster_id", cfg.DigitalOceanClusterID,
			"pool_name", cfg.SandboxPoolName,
			"idle_threshold", idleThreshold.String(),
			"runner_deployment", cfg.SandboxRunnerDeployment,
			"runner_scaling", scalerErr == nil,
		)
	} else {
		slog.Info("api: DIGITALOCEAN_TOKEN unset; ephemeral sandbox provisioning disabled (noop)")
	}

	svc := runs.NewService(runRepo, eventRepo, projectRepo, capabilityRepo, dimensionRepo, findingRepo, tp, options...)
	routes.ConfigureRuns(svc)
	routes.ConfigureAgentEmails(cfg.AuthAgentEmails)
	return svc, nil
}

// wireReports builds the capability/dimension-result/finding/project
// repositories and the reports.Service that assembles a run's
// internal/scoring.Report from them, then registers it with internal/routes
// so GET /runs/{id}/report, GET /runs/{id}/report.json, GET
// /runs/{id}/findings and GET /findings/{id} become reachable
// (api-report-findings). skills.Load() failing is non-fatal here — a
// missing/corrupt skills bundle blocks running skills, not reading past
// reports, so this falls back to an empty bundle version (a run's own
// stored skill_bundle_version, if any, still wins — see
// reports.Service.BuildReport) rather than refusing to start the API.
func wireReports(dbClient *db.Client, runsSvc *runs.Service) {
	skillsVersion := ""
	if bundle, err := skills.Load(); err != nil {
		slog.Warn("api: failed to load skills bundle; report exports will omit skills_bundle_version unless a run recorded its own", "error", err)
	} else {
		skillsVersion = bundle.Version()
	}

	svc := reports.NewService(
		runsSvc,
		repository.NewRunRepository(dbClient),
		repository.NewCapabilityRepository(dbClient),
		repository.NewRunCapabilityResultRepository(dbClient),
		repository.NewFindingRepository(dbClient),
		repository.NewProjectRepository(dbClient),
		skillsVersion,
	)
	routes.ConfigureReports(svc)
}

// wireProjects builds the safety.Checker (production-hostname refusal) and
// projects.Service around the API's shared secrets.Manager, then registers it with internal/routes so
// POST/GET/PATCH /projects and GET /projects/{id} become reachable.
//
// The hostname rule set is always internal/safety's embedded default
// (safety.DefaultRules) — this milestone has no config knob to override it
// with a file on disk; see internal/safety.LoadRulesFile for the seam a
// later task can wire up if that becomes necessary.
func wireProjects(cfg config.Config, dbClient *db.Client, secretsMgr *secrets.Manager, tenantGitHubPAT projects.TenantGitHubPATSource, githubAuthorizers ...projects.GitHubRepositoryAuthorizer) error {
	var githubAuthorizer projects.GitHubRepositoryAuthorizer
	if len(githubAuthorizers) > 0 {
		githubAuthorizer = githubAuthorizers[0]
	}
	rules, err := safety.DefaultRules()
	if err != nil {
		return fmt.Errorf("loading default safety rules: %w", err)
	}
	checker, err := safety.NewChecker(rules)
	if err != nil {
		return fmt.Errorf("building safety checker: %w", err)
	}

	projectRepo := repository.NewProjectRepository(dbClient)
	policy, err := projects.NewProductionTargetPolicy(cfg.ProductionTargetTestingEnabled, cfg.ProductionTargetAllowedHosts, cfg.ProductionTargetAllowPublicHosts)
	if err != nil {
		return fmt.Errorf("building production target policy: %w", err)
	}
	repoPolicy := projects.NewURLRepoSourcePolicy(cfg.Env != "production", cfg.ProductionRepositoryAllowedURLs)
	svc := projects.NewService(
		projectRepo,
		checker,
		secretsMgr,
		projects.WithProductionTargetPolicy(policy),
		projects.WithURLRepoSourcePolicy(repoPolicy),
		projects.WithGitHubRepositoryAuthorizer(githubAuthorizer),
		projects.WithTenantGitHubPATSource(tenantGitHubPAT),
	)
	routes.ConfigureProjects(svc)
	return nil
}

// wireIntegrations builds the tenant-scoped AgentDraft integration service
// so GET/PUT/DELETE /integrations/agentdraft become reachable.
//
// Saving an integration proves the key is live against GET /v1/mailbox/me
// before anything is stored, so a mistyped or revoked key fails in the
// settings screen rather than minutes into a run as an unreachable capability
// behind a login.
//
// This is integrations' own verifier, not internal/auth's. The login verifier
// answers "who is signing in" and treats a response with no address as a
// failure; the live API returns 200 with a null address for a valid key, so
// reusing it here rejected working keys.
func wireIntegrations(dbClient *db.Client, secretsMgr *secrets.Manager, patClient *github.PATClient) *integrations.GitHubPATService {
	svc := integrations.NewAgentDraftService(
		repository.NewAgentDraftIntegrationRepository(dbClient),
		secretsMgr,
		integrations.NewHTTPMailboxVerifier(nil),
	)
	routes.ConfigureAgentDraft(svc)

	// The same *github.PATClient the run path snapshots repositories with,
	// so a token is proven against the API origin it will actually be used
	// at rather than against a second client configured separately.
	githubPAT := integrations.NewGitHubPATService(
		repository.NewGitHubPATIntegrationRepository(dbClient),
		secretsMgr,
		patClient,
	)
	routes.ConfigureGitHubPAT(githubPAT)
	return githubPAT
}

// newSecretsManager is intentionally the single constructor for the API's
// shared envelope manager. The KMS provider remains the documented,
// unimplemented seam in internal/secrets; local encryption is used in tests.
func newSecretsManager(cfg config.Config) (*secrets.Manager, error) {
	keyProvider, err := secrets.NewKeyProvider(cfg.SecretsKeyProvider, []byte(cfg.SecretsMasterKeyLocal), cfg.SecretsKMSKeyID)
	if err != nil {
		return nil, fmt.Errorf("building secrets key provider: %w", err)
	}
	manager, err := secrets.NewManager(keyProvider)
	if err != nil {
		return nil, fmt.Errorf("building secrets manager: %w", err)
	}
	return manager, nil
}

// wireCapabilities builds the capability repository and the
// capabilities.Service (compiling the embedded capability_map.schema.json
// once, at startup — see capabilities.NewService), then registers it with
// internal/routes so GET/POST /projects/{id}/capabilities, PATCH/DELETE
// /capabilities/{capId}, POST /capabilities/{capId}/restore and GET
// /capabilities/{capId}/history become reachable (api-capabilities).
func wireCapabilities(dbClient *db.Client) error {
	svc, err := capabilities.NewService(
		repository.NewCapabilityRepository(dbClient),
		repository.NewProjectRepository(dbClient),
	)
	if err != nil {
		return fmt.Errorf("building capabilities service: %w", err)
	}
	routes.ConfigureCapabilities(svc)
	return nil
}

// newMailer selects the Mailer implementation cfg.MailMode names.
// config.MailModeConsole (the default) never sends real mail — see
// docs/adr/0005-console-mailer-bypasses-redaction.md — and is only
// appropriate for local development; any unrecognized mode also falls back
// to it rather than failing startup, since a typo here should degrade to
// "link printed to stdout," not "process won't start."
//
// That forgiving fallback is safe only because config.load refuses to build
// a Config at all when APP_ENV=production names anything but
// config.MailModeSMTP. Without that guard this function is where a dropped
// env var turns into silently undelivered mail, so the two must keep
// comparing against the same constant.
func newMailer(cfg config.Config, logger *slog.Logger) auth.Mailer {
	if cfg.MailMode == config.MailModeSMTP {
		logger.Info("api: sending magic links via SMTP",
			"host", cfg.SMTPHost, "port", cfg.SMTPPort, "ses_configuration_set", cfg.SESConfigurationSet)
		return auth.NewSMTPMailer(auth.SMTPConfig{
			Host:             cfg.SMTPHost,
			Port:             cfg.SMTPPort,
			From:             cfg.SMTPFrom,
			Username:         cfg.SMTPUsername,
			Password:         cfg.SMTPPassword,
			ConfigurationSet: cfg.SESConfigurationSet,
		})
	}
	logger.Info("api: sending magic links via the console mailer — never use this in production", "mail_mode", cfg.MailMode)
	return auth.NewConsoleMailer(os.Stdout)
}

// newLogger builds the process-wide structured logger. Every log record
// passes through the redact.Handler seam before it reaches stdout, so a
// secret accidentally logged by any call site downstream is scrubbed here
// rather than at each call site (see docs/CONVENTIONS.md invariant 8).
func newLogger(cfg config.Config) *slog.Logger {
	base := slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: parseLevel(cfg.LogLevel)})
	return slog.New(redact.NewHandler(base, cfg.RunnerHMACSecret, cfg.GitHubAppPrivateKeyBase64)).With("env", cfg.Env)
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

// withRequestLogging emits one structured log line per request: method,
// path, resulting status and duration.
func withRequestLogging(logger *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			sw := &statusWriter{ResponseWriter: w, status: http.StatusOK}

			next.ServeHTTP(sw, r)

			logger.Info("http request",
				"method", r.Method,
				"path", r.URL.Path,
				"status", sw.status,
				"duration_ms", time.Since(start).Milliseconds(),
			)
		})
	}
}

// withCORS permits only the configured browser origins. API authentication is
// bearer-token based, so credentials are intentionally never enabled.
func withCORS(allowedOrigins []string) func(http.Handler) http.Handler {
	allowed := make(map[string]struct{}, len(allowedOrigins))
	for _, origin := range allowedOrigins {
		allowed[origin] = struct{}{}
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origin := r.Header.Get("Origin")
			if _, ok := allowed[origin]; !ok {
				next.ServeHTTP(w, r)
				return
			}

			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS")
			w.Header().Add("Vary", "Origin")
			if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// statusWriter captures the status code written by the wrapped handler so
// the logging middleware can report it — http.ResponseWriter has no getter.
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(status int) {
	w.status = status
	w.ResponseWriter.WriteHeader(status)
}

// Flush forwards to the wrapped ResponseWriter's http.Flusher, if it has
// one (net/http's server-side ResponseWriter always does). Without this,
// *statusWriter would not itself satisfy http.Flusher — Go's embedding
// only promotes the methods declared on the embedded *interface*
// (Header/Write/WriteHeader), not extra methods the concrete value behind
// it happens to implement — and every request passes through this
// wrapper (withRequestLogging), so GET /runs/{id}/events' SSE handler
// would silently never be able to flush a chunk to the client.
func (w *statusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}
