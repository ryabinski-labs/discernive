package dispatch

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// ExecRunExecutorConfig configures the production RunExecutor: what
// process to spawn per claimed run. The runner receives an explicit allowlist
// of execution settings, never this process's complete ambient environment.
type ExecRunExecutorConfig struct {
	// Command is the executable to run — e.g. "node" when the runner CLI
	// is invoked as `node <EntryPoint> run ...`, or the path to a
	// self-contained `runner` binary/wrapper script.
	Command string
	// EntryPoint is prepended to the "run"/--project/... arguments when
	// non-empty (the compiled runner CLI's dist/index.js). Left empty when
	// Command is itself the full entrypoint (e.g. a "runner" shim on PATH).
	EntryPoint string
	// Stdout/Stderr default to os.Stdout/os.Stderr — overridable so a test
	// can capture output without a real subprocess (most tests instead
	// inject a fake RunExecutor and never construct this type at all).
	Stdout io.Writer
	Stderr io.Writer
	// Credentials resolves the project's configured env vars and test
	// credentials to plaintext, immediately before the runner is spawned
	// (PRD FR-2.1). Nil means no credential is ever injected, which is the
	// behavior every caller had before this existed.
	Credentials CredentialResolver
}

// CredentialResolver returns the plaintext credential env vars to inject
// into one run's runner process.
//
// It is a function on the config rather than a concrete type so this
// package never imports internal/secrets: decryption stays behind
// secrets.Manager.DecryptForRunDispatch, whose whole contract is that the
// run-dispatch path is the only caller (see internal/secrets/doc.go), and
// this package only ever sees the resolved result for the length of one
// Execute call.
type CredentialResolver func(ctx context.Context, project db.Project) (map[string]string, error)

// reservedEnvNames are the names a project's credentials may never define.
//
// A customer controls both the names and the values in their project
// config. Without this, a project could set GEMINI_API_KEY and have the
// runner bill the model call to it, set CONTROL_PLANE_URL and redirect
// every event and result hand-off to a host they control, or set
// RUNNER_HMAC_SECRET and sign envelopes as the platform. Injection appends
// to the environment runnerEnvironment built, so a collision would win on
// most platforms — the refusal has to happen here.
//
// ANTHROPIC_API_KEY stays reserved even though runnerEnvironment no longer
// forwards it and the runner no longer reads it. Un-reserving a name is a
// widening of what a customer may define, and this list is cheap to keep
// broad and expensive to get wrong; the name also comes back the moment a
// second provider does.
var reservedEnvNames = map[string]struct{}{
	"ANTHROPIC_API_KEY":      {},
	"GEMINI_API_KEY":         {},
	"AWS_ACCESS_KEY_ID":      {},
	"AWS_SECRET_ACCESS_KEY":  {},
	"AWS_SESSION_TOKEN":      {},
	"AWS_REGION":             {},
	"CONTROL_PLANE_URL":      {},
	"HOME":                   {},
	"LD_PRELOAD":             {},
	"NODE_OPTIONS":           {},
	"PATH":                   {},
	"RUNNER_HMAC_SECRET":     {},
	"RUNNER_SNAPSHOT_SHA256": {},
	"RUNNER_SNAPSHOT_TOKEN":  {},
	"TABLE_NAME":             {},
}

// platformEnvNames is every name runnerEnvironment can set, as a set, so
// credentialEnv refuses them without restating the list. Built once at
// package init from the allowlist itself.
var platformEnvNames = func() map[string]struct{} {
	names := make(map[string]struct{})
	for _, key := range runnerEnvKeys() {
		names[strings.ToUpper(key)] = struct{}{}
	}
	return names
}()

// validEnvName matches the POSIX-portable env var name shape. Anything else
// — a name carrying "=", whitespace, or a newline — could split one entry
// into two once joined into cmd.Env, which is an injection primitive, not a
// naming preference.
var validEnvName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// credentialEnv turns resolved credentials into cmd.Env entries, refusing
// any name that is reserved, malformed, or targets the platform's own
// configuration. A refusal fails the run rather than dropping the offending
// entry silently: a project configured with a credential the platform will
// not inject would otherwise be tested as if it had no credential at all,
// and report the resulting blocked capabilities as if that were the
// product's fault.
func credentialEnv(creds map[string]string) ([]string, error) {
	names := make([]string, 0, len(creds))
	for name := range creds {
		names = append(names, name)
	}
	sort.Strings(names) // deterministic order, so a failure names the same entry every time

	env := make([]string, 0, len(names))
	for _, name := range names {
		if !validEnvName.MatchString(name) {
			return nil, fmt.Errorf("dispatch: credential %q is not a valid environment variable name", name)
		}
		if _, reserved := reservedEnvNames[strings.ToUpper(name)]; reserved {
			return nil, fmt.Errorf("dispatch: credential %q is reserved by the platform and must not be set by a project", name)
		}
		upper := strings.ToUpper(name)
		// The TARGET_ rule, and the RUNNER_ rule it was always missing. A
		// prefix refuses a variable added to the runner later without a second
		// edit here — which is the failure mode the explicit list already had.
		if strings.HasPrefix(upper, "TARGET_") || strings.HasPrefix(upper, "RUNNER_") {
			return nil, fmt.Errorf("dispatch: credential %q is reserved by the platform and must not be set by a project", name)
		}
		// And everything else runnerEnvironment sets, derived from the
		// allowlist rather than restated, so the two cannot drift apart again.
		if _, platform := platformEnvNames[upper]; platform {
			return nil, fmt.Errorf("dispatch: credential %q is reserved by the platform and must not be set by a project", name)
		}
		if strings.ContainsAny(creds[name], "\x00\n") {
			return nil, fmt.Errorf("dispatch: credential %q has a value containing a NUL or newline", name)
		}
		env = append(env, name+"="+creds[name])
	}
	return env, nil
}

// ExecRunExecutor is the production RunExecutor: it shells out to the
// runner CLI's `run` command exactly as a human operator would from the
// shell, passing the four CLI flags run-command.ts accepts
// (--project/--run-id/--max-budget-usd/--scope) plus the Mode B
// provisioning env vars (TARGET_BASE_URL/TARGET_ATTESTATION_*) resolved
// from the claimed run's project — see run-command.ts's
// buildEnvironmentProvider. Every other env var the runner needs
// (CONTROL_PLANE_URL, RUNNER_HMAC_SECRET, ANTHROPIC_API_KEY if set,
// RUNNER_FIXTURES_DIR, ...) is selected by runnerEnvironment below. In
// particular, AWS credentials and GitHub App credentials can never leak from
// a dispatcher pod into a child runner process.
type ExecRunExecutor struct {
	config ExecRunExecutorConfig
}

// NewExecRunExecutor builds the production RunExecutor.
func NewExecRunExecutor(config ExecRunExecutorConfig) *ExecRunExecutor {
	if config.Stdout == nil {
		config.Stdout = os.Stdout
	}
	if config.Stderr == nil {
		config.Stderr = os.Stderr
	}
	return &ExecRunExecutor{config: config}
}

// Execute runs `<Command> [EntryPoint] run --project <project.Repo>
// --run-id <run.RunID> --max-budget-usd <project.MaxBudgetUsd> --scope
// <project.ScopePreset>` to completion, returning its exit error (if any).
// It never edits run/project state itself — a non-zero exit here means the
// process backend/internal/runs.Service.IngestResults never received a
// hand-off. The caller, Dispatcher.Tick, is responsible for the
// compensating write that fails the run rather than leaving it stranded at
// "running" (see Dispatcher.failRun).
func (e *ExecRunExecutor) Execute(ctx context.Context, run db.Run, project db.Project) error {
	args := make([]string, 0, 9)
	if e.config.EntryPoint != "" {
		args = append(args, e.config.EntryPoint)
	}
	projectArg := project.Repo
	repoKind := project.RepoKind
	if run.SourceKind == "github_app" || run.SourceKind == "github_pat" {
		projectArg = run.RunID
		repoKind = "snapshot"
	}
	args = append(args,
		"run",
		"--project", projectArg,
		"--run-id", run.RunID,
	)
	// project.RepoKind is the wire vocabulary run-command.ts's --repo-kind
	// flag speaks directly ("local_path"/"url" — see resolveRepoSource in
	// runner/src/cli/commands/run-command.ts). Omitted entirely for
	// "local_path"/empty so the args this task's existing test
	// (TestExecRunExecutor_BuildsExpectedArgsAndEnv) asserts stay byte-for-
	// byte unchanged for a local_path project — only a repo_url project (kind
	// "url") gets the extra flag, which is what makes run-command.ts resolve
	// --project as a shallow-clone URL instead of stat()ing it as a
	// directory.
	if repoKind == "url" || repoKind == "snapshot" {
		args = append(args, "--repo-kind", repoKind)
	}
	// The attempt this dispatcher claimed the run with (issue #191). The
	// runner carries it in every signed envelope, and the control plane
	// rejects any write whose attempt is not the run's current one -- which
	// is how a process that has already lost the run stops being able to
	// write to it. Omitted when zero so a run claimed by a dispatcher
	// predating the fence still launches with the exact args it did before.
	if run.Attempt > 0 {
		args = append(args, "--attempt", strconv.FormatInt(run.Attempt, 10))
	}
	if project.MaxBudgetUsd > 0 {
		args = append(args, "--max-budget-usd", strconv.FormatFloat(project.MaxBudgetUsd, 'f', -1, 64))
	}
	if project.ScopePreset != "" {
		args = append(args, "--scope", project.ScopePreset)
	}
	// The turn ceiling and wall-clock timebox the scope preset materialized
	// onto this project (internal/projects/scope.go). Without them the
	// runner enforced only the cost ceiling, so "Quick" and "Standard"
	// differed by a dollar figure alone and NFR-1/NFR-2's 20/90-minute
	// completion targets had nothing enforcing them — a preset the UI
	// presents as a real choice must reach the process that honours it.
	if project.MaxTurns > 0 {
		args = append(args, "--max-turns", strconv.Itoa(project.MaxTurns))
	}
	if project.TimeboxMinutes > 0 {
		args = append(args, "--timebox-minutes", strconv.Itoa(project.TimeboxMinutes))
	}

	cmd := exec.CommandContext(ctx, e.config.Command, args...) //nolint:gosec // G204: e.config.Command is the dispatcher's own operator-set RUNNER_COMMAND config (default "node"), never request/user input; args are built above from typed project/run fields, not raw external strings
	// The runner launches model-provider subprocesses. Put the whole tree in
	// its own process group so cancelling a run cannot leave a billable child
	// alive after exec.CommandContext kills only the direct runner process.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return os.ErrProcessDone
		}
		err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		if errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		}
		return err
	}
	cmd.Stdout = e.config.Stdout
	cmd.Stderr = e.config.Stderr
	additionalEnv := targetEnvVars(project)
	if run.SourceKind == "github_app" || run.SourceKind == "github_pat" {
		additionalEnv = append(additionalEnv, "RUNNER_SNAPSHOT_TOKEN="+run.SourceAccessToken)
	}

	// FR-2.1: the project's configured env vars and test credentials are
	// decrypted here, at the last possible moment, and exist only as this
	// child process's environment for the length of the run. They are never
	// written to args (which appear in error messages), never logged, and
	// never persisted — and RUNNER_INJECTED_CREDENTIAL_NAMES tells the
	// runner which values to register as known secrets for redaction
	// without the names themselves carrying any value.
	if e.config.Credentials != nil {
		creds, err := e.config.Credentials(ctx, project)
		if err != nil {
			return fmt.Errorf("dispatch: resolving run credentials: %w", err)
		}
		if len(creds) > 0 {
			credEnv, credErr := credentialEnv(creds)
			if credErr != nil {
				return credErr
			}
			names := make([]string, 0, len(creds))
			for _, entry := range credEnv {
				names = append(names, entry[:strings.IndexByte(entry, '=')])
			}
			additionalEnv = append(additionalEnv, credEnv...)
			additionalEnv = append(additionalEnv, "RUNNER_INJECTED_CREDENTIAL_NAMES="+strings.Join(names, ","))
		}
	}

	cmd.Env = append(runnerEnvironment(), additionalEnv...)

	if err := cmd.Run(); err != nil {
		return fmt.Errorf("dispatch: exec %s %v: %w", e.config.Command, args, err)
	}
	return nil
}

// runnerEnvironment is deliberately a positive allowlist. Adding a secret to
// the dispatcher deployment must not silently make it observable from model-
// driven runner code. Keep this limited to runner functionality, and pass
// one-run source credentials separately from db.Run only when required.
// runnerEnvKeys is the allowlist itself, split out from runnerEnvironment so
// credentialEnv can refuse exactly what this sets. The two used to be
// maintained separately: reservedEnvNames restated five of these by hand, and
// every variable added here since — RUNNER_REQUIRE_LIVE_MODEL among them —
// was absent from the refusal. cmd.Env is assembled as
// `append(runnerEnvironment(), additionalEnv...)` and os/exec keeps the last
// value for a duplicate key, so a name the platform sets and a project also
// defines is not a collision the platform wins; it is an override the project
// wins.
func runnerEnvKeys() []string {
	return []string{
		"PATH", "HOME", "TMPDIR", "TZ", "NODE_ENV", "APP_ENV",
		"CONTROL_PLANE_URL", "RUNNER_HMAC_SECRET", "RUNNER_LOG_LEVEL", "RUNNER_FIXTURES_DIR", "RUNNER_MAX_BUDGET_USD",
		// Without this the runner falls back to its own default and the
		// deployment's choice of what to do at the ceiling silently never
		// arrives — the allowlist is exhaustive, so an env var absent from
		// it is not "inherited by default", it is dropped.
		"RUNNER_BUDGET_ENFORCEMENT",
		// Not a secret, and not optional either. cmd.Env *replaces* the
		// environment, so an image-level ENV that is missing here never
		// reaches the runner at all. That is what happened to
		// PLAYWRIGHT_CHROMIUM_PATH: the runner image installs chromium and
		// sets this variable, the dispatcher dropped it, Playwright fell back
		// to looking for its own (deliberately never downloaded) bundle, and
		// a run against a real web product reported the browser "absent" and
		// produced no screenshots and no JavaScript-rendered observations.
		// tools/browser.ts now probes the filesystem so it no longer depends
		// on this arriving; the entry stays so an operator pointing at a
		// non-standard browser path still works.
		"PLAYWRIGHT_CHROMIUM_PATH",
		"RUNNER_SNAPSHOT_SHA256", "GEMINI_API_KEY",
		// Production's declaration that a run must drive a live model rather
		// than fall back to fixture replay (runner/src/config/env.ts). It has
		// to be forwarded here for the same reason the guard exists: this
		// allowlist silently drops anything not named in it, so a var set on
		// the pod but missing from this list never reaches the runner — and
		// the failure would be the runner replaying happily, which is exactly
		// what the guard is meant to make impossible.
		"RUNNER_REQUIRE_LIVE_MODEL",
		// FR-M3's secondary input: an app binary an operator placed on this
		// host, installed instead of one built from the repository. Set on
		// the pod only when a host cannot run the build, and unset on every
		// ordinary deployment — but it has to be named here or it would be
		// dropped exactly as PLAYWRIGHT_CHROMIUM_PATH was, with a symptom
		// just as indirect: the runner would build as usual and the operator
		// would read that as the artifact having been rejected.
		"RUNNER_MOBILE_ARTIFACT_PATH",
	}
}

func runnerEnvironment() []string {
	keys := runnerEnvKeys()
	env := make([]string, 0, len(keys))
	for _, key := range keys {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	return env
}

// targetEnvVars resolves the Mode B provisioning env vars run-command.ts
// reads (config/env.ts) from project — empty/unset when the project has no
// base_url configured yet (Mode B not set up), in which case the runner
// falls back to its existing no-environment-provider behavior (every
// capability blocked, never fatal).
func targetEnvVars(project db.Project) []string {
	if project.BaseURL == "" {
		return nil
	}
	env := []string{"TARGET_BASE_URL=" + project.BaseURL}
	// The API's own origin, when it differs. Omitted entirely when unset, so
	// the runner's "same origin as the target" default stands rather than
	// being overridden with an empty string.
	if project.APIBaseURL != "" {
		env = append(env, "TARGET_API_BASE_URL="+project.APIBaseURL)
	}
	// Every other origin this project's capabilities may be probed at
	// (ADR 0051). The runner cannot ask the control plane what an operator
	// attested — it gets one env block at exec — so an allowlist that does
	// not travel here leaves a capability's model-authored origin with
	// nothing to check it against, and the runner correctly ignores every
	// one of them. Omitted entirely when empty, for the same reason
	// TARGET_API_BASE_URL is: an empty value overrides a default with a
	// blank, which silently narrows a run rather than failing loudly.
	//
	// A comma separates entries, so an origin containing one is dropped
	// rather than sent: it would arrive at the runner as two origins nobody
	// attested. No legal origin contains a comma today, and "no legal value
	// contains the separator" is precisely the assumption that stops being
	// true later.
	attested := make([]string, 0, len(project.AllowedOrigins))
	for _, origin := range project.AllowedOrigins {
		if origin == "" || strings.Contains(origin, ",") {
			continue
		}
		attested = append(attested, origin)
	}
	if len(attested) > 0 {
		env = append(env, "TARGET_ALLOWED_ORIGINS="+strings.Join(attested, ","))
	}
	if project.TargetEnvironment == "production" {
		// ProductionAuthorization is what the operator sets to say this
		// production target may be acted on, not merely looked at. Until it was
		// threaded through here it was consulted only by
		// projects.Service.validateTarget, which decides whether a project may
		// name a production URL at all — so an explicitly authorized target
		// still ran read-only, and every capability behind a POST, PATCH or
		// DELETE came back blocked. Run 923aa872 lost 21 of its 65 capabilities
		// that way.
		//
		// The unauthorized branch is unchanged: absent the flag a production
		// target is still inspection-only, so the permissive path is reachable
		// only by an operator who asked for it.
		nonDestructive := "true"
		statement := "This target is a production environment. Only non-destructive automated inspection is authorized."
		if project.ProductionAuthorization {
			nonDestructive = "false"
			statement = "This target is a production environment and its operator has authorized automated tests that create, modify and delete real data."
		}
		env = append(env,
			"TARGET_ENVIRONMENT=production",
			"TARGET_PRODUCTION_AUTHORIZED="+strconv.FormatBool(project.ProductionAuthorization),
			"TARGET_NON_DESTRUCTIVE_ONLY="+nonDestructive,
			"TARGET_ATTESTATION_STATEMENT="+statement,
		)
	} else {
		env = append(env,
			"TARGET_ENVIRONMENT=non_production",
			"TARGET_PRODUCTION_AUTHORIZED=false",
			"TARGET_NON_DESTRUCTIVE_ONLY=false",
			"TARGET_ATTESTATION_STATEMENT=This target is not a production environment and running automated tests against it is authorized.",
		)
	}
	// AttestedAt/TenantID stand in for the richer signed_by/signed_at/
	// statement triple runner/src/env/mode-b.ts's NonProductionAttestation
	// wants — backend/internal/db.Project only stores a bool + a
	// timestamp (see that struct's doc comment), never a full statement,
	// so the dispatcher is the single place that bridges the two shapes.
	if project.AttestedAt != "" {
		env = append(env, "TARGET_ATTESTATION_SIGNED_AT="+project.AttestedAt)
		env = append(env, "TARGET_ATTESTATION_SIGNED_BY="+project.TenantID)
	}
	return env
}
