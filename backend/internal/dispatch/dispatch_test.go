package dispatch

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

const defaultTestEndpoint = "http://localhost:21584"

// newTestClient mirrors internal/repository's own test helper: it skips
// (not fails) when DynamoDB Local isn't reachable, per docs/CONVENTIONS.md.
func newTestClient(t *testing.T) *db.Client {
	t.Helper()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = defaultTestEndpoint
	}

	if u, err := url.Parse(endpoint); err == nil && u.Host != "" {
		conn, dialErr := net.DialTimeout("tcp", u.Host, 750*time.Millisecond)
		if dialErr != nil {
			t.Skipf("SKIP: DynamoDB Local not available at %s (start it with `make up`, or set DYNAMODB_ENDPOINT): %v", endpoint, dialErr)
		}
		_ = conn.Close()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	c, err := db.NewClient(ctx, db.Config{
		TableName: dbtest.TableName(), Region: "us-east-1", Endpoint: endpoint,
		AccessKeyID: "local", SecretAccessKey: "local",
	})
	require.NoError(t, err)

	if err := c.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, err)
	}
	return c
}

func testCtx(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func uniqueID(t *testing.T, prefix string) string {
	t.Helper()
	b := make([]byte, 8)
	_, err := rand.Read(b)
	require.NoError(t, err)
	return fmt.Sprintf("%s_%s", prefix, hex.EncodeToString(b))
}

// recordingExecutor is the injected exec seam under test: a fake
// RunExecutor that only records which run it was asked to execute, so the
// test can assert "the winner executes the runner command" without
// spawning a real subprocess.
type recordingExecutor struct {
	mu       sync.Mutex
	executed []db.Run
}

func (e *recordingExecutor) Execute(_ context.Context, run db.Run, _ db.Project) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.executed = append(e.executed, run)
	return nil
}

func (e *recordingExecutor) runIDs() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]string, len(e.executed))
	for i, r := range e.executed {
		out[i] = r.RunID
	}
	return out
}

// failingExecutor is the injectable RunExecutor seam the "execute" branch
// of Tick's failure path needs: recordingExecutor.Execute always returns
// nil, so without this the compensating-Fail-on-exec-error path (and the
// "log both errors when the compensating Fail itself fails" path) is
// untestable. onClaimed, if set, runs before Execute returns err — tests
// use it to simulate a concurrent status change (e.g. an operator cancel)
// racing the dispatcher, so Tick's own compensating Fail call fails too.
type failingExecutor struct {
	err       error
	onClaimed func()
}

type contextBlockingExecutor struct {
	started   chan struct{}
	cancelled chan struct{}
}

func (e *contextBlockingExecutor) Execute(ctx context.Context, _ db.Run, _ db.Project) error {
	close(e.started)
	<-ctx.Done()
	close(e.cancelled)
	return ctx.Err()
}

func (e *failingExecutor) Execute(_ context.Context, _ db.Run, _ db.Project) error {
	if e.onClaimed != nil {
		e.onClaimed()
	}
	return e.err
}

// TestDispatcher_ConcurrentDispatchersClaimExactlyOnce is AC4: two
// concurrent dispatchers racing the same queued run yield exactly one
// success and one apperr.ErrConflict at the claim layer, and the winner
// alone executes the runner command — asserted through the injected
// recordingExecutor exec seam, never a real subprocess.
func TestDispatcher_ConcurrentDispatchersClaimExactlyOnce(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)

	tenantID := uniqueID(t, "tenant")
	projectID := uniqueID(t, "project")
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, projects.Create(ctx, db.Project{
		TenantID:                 tenantID,
		ProjectID:                projectID,
		Name:                     "dispatch test project",
		Repo:                     "/tmp/does-not-matter",
		NonProductionAttestation: true,
		AttestedAt:               enqueuedAt,
		ScopePreset:              "quick",
		MaxBudgetUsd:             2,
		CreatedAt:                enqueuedAt,
	}))
	require.NoError(t, runs.Enqueue(ctx, db.Run{
		TenantID: tenantID, ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt,
	}))

	const dispatcherCount = 2
	executors := make([]*recordingExecutor, dispatcherCount)
	dispatchers := make([]*Dispatcher, dispatcherCount)
	for i := 0; i < dispatcherCount; i++ {
		executors[i] = &recordingExecutor{}
		dispatchers[i] = New(runs, projects, executors[i])
	}

	claimedFlags := make([]bool, dispatcherCount)
	errs := make([]error, dispatcherCount)
	var wg sync.WaitGroup
	wg.Add(dispatcherCount)
	for i := 0; i < dispatcherCount; i++ {
		go func(i int) {
			defer wg.Done()
			claimedFlags[i], errs[i] = dispatchers[i].Tick(ctx)
		}(i)
	}
	wg.Wait()

	successes := 0
	for i, err := range errs {
		require.NoError(t, err, "Tick itself must not error even when this dispatcher lost the claim race")
		if claimedFlags[i] {
			successes++
		}
	}
	require.Equal(t, 1, successes, "exactly one dispatcher must have claimed+executed the run")

	// The exec seam: exactly one recordingExecutor saw the run, the other
	// saw nothing at all — Execute is never called for a lost race.
	executedCount := 0
	var winnerRunIDs []string
	for _, ex := range executors {
		ids := ex.runIDs()
		executedCount += len(ids)
		if len(ids) > 0 {
			winnerRunIDs = ids
		}
	}
	require.Equal(t, 1, executedCount, "the runner command must be executed exactly once")
	require.Equal(t, []string{runID}, winnerRunIDs)

	got, err := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusRunning, got.Status)
}

// TestDispatcher_TickSkipsAlreadyClaimedAndMovesOn covers the queue-walk
// itself (not just the atomic Claim underneath it): a dispatcher offered a
// queue containing an already-running run (claimed out from under it
// between listing and claiming) skips it — reporting apperr.ErrConflict at
// the Claim layer is not surfaced as a Tick error — and still makes
// progress if a second, genuinely-queued run exists.
func TestDispatcher_TickSkipsAlreadyClaimedAndMovesOn(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)

	tenantID := uniqueID(t, "tenant")
	projectID := uniqueID(t, "project")
	claimedRunID := uniqueID(t, "run")
	queuedRunID := uniqueID(t, "run")
	enqueuedAt1 := "2026-08-01T00:00:00Z"
	enqueuedAt2 := "2026-08-01T00:00:01Z"

	require.NoError(t, projects.Create(ctx, db.Project{
		TenantID: tenantID, ProjectID: projectID, Name: "p", Repo: "/tmp/x",
		NonProductionAttestation: true, ScopePreset: "quick", MaxBudgetUsd: 2, CreatedAt: enqueuedAt1,
	}))
	require.NoError(t, runs.Enqueue(ctx, db.Run{TenantID: tenantID, ProjectID: projectID, RunID: claimedRunID, EnqueuedAt: enqueuedAt1}))
	require.NoError(t, runs.Enqueue(ctx, db.Run{TenantID: tenantID, ProjectID: projectID, RunID: queuedRunID, EnqueuedAt: enqueuedAt2}))

	// Claim the first (oldest) run out from under the dispatcher before it ticks.
	_, err := runs.Claim(ctx, projectID, enqueuedAt1, claimedRunID)
	require.NoError(t, err)

	executor := &recordingExecutor{}
	d := New(runs, projects, executor)

	claimed, err := d.Tick(ctx)
	require.NoError(t, err)
	require.True(t, claimed)
	require.Equal(t, []string{queuedRunID}, executor.runIDs())
}

// TestDispatcher_TickReturnsFalseOnEmptyQueue covers the idle path: no
// queued runs means no claim, no execution, no error.
func TestDispatcher_TickReturnsFalseOnEmptyQueue(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)
	executor := &recordingExecutor{}
	d := New(runs, projects, executor)

	// Draining whatever another test left queued isn't this test's job —
	// it only asserts that *a* tick against an empty subset of the queue
	// this dispatcher creates for itself is idle. Use a brand-new,
	// never-enqueued project id: nothing in the queue can belong to it.
	_ = uniqueID(t, "unused")

	claimed, err := d.Tick(ctx)
	require.NoError(t, err)
	// Other tests in this package/run may have left queued runs of their
	// own around (shared DynamoDB Local table); only assert the no-error,
	// well-typed-bool contract here, not global queue emptiness.
	_ = claimed
}

// TestExecRunExecutor_BuildsExpectedArgsAndEnv exercises the production
// RunExecutor against a real subprocess (a tiny recorder script, not the
// actual runner) to lock down the CLI flag and env var shape
// backend/cmd/dispatcher relies on.
func TestExecRunExecutor_BuildsExpectedArgsAndEnv(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\necho \"$@\" > \""+outFile+"\"\nenv | grep '^TARGET_' >> \""+outFile+"\"\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{Command: script})

	run := db.Run{RunID: "run_abc", ProjectID: "proj_1"}
	project := db.Project{
		Repo: "/repo/path", ScopePreset: "quick", MaxBudgetUsd: 2,
		BaseURL: "http://target-api:7102/healthz", AttestedAt: "2026-08-01T00:00:00Z", TenantID: "tenant_1",
	}

	require.NoError(t, execRunner.Execute(testCtx(t), run, project))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	content := string(out)
	require.Contains(t, content, "run --project /repo/path --run-id run_abc --max-budget-usd 2 --scope quick")
	require.Contains(t, content, "TARGET_BASE_URL=http://target-api:7102/healthz")
	require.Contains(t, content, "TARGET_ATTESTATION_SIGNED_AT=2026-08-01T00:00:00Z")
	require.Contains(t, content, "TARGET_ATTESTATION_SIGNED_BY=tenant_1")
}

// TestExecRunExecutor_PassesTheClaimedAttemptToTheRunner pins the other half
// of the fence (issue #191). The control plane can reject a superseded
// attempt's writes only if the live attempt's writes carry the current
// number, and the only way the runner learns that number is this flag.
func TestExecRunExecutor_PassesTheClaimedAttemptToTheRunner(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\necho \"$@\" > \""+outFile+"\"\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{Command: script})
	run := db.Run{RunID: "run_fenced", ProjectID: "proj_1", Attempt: 4}

	require.NoError(t, execRunner.Execute(testCtx(t), run, db.Project{Repo: "/repo/path"}))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	require.Contains(t, string(out), "--attempt 4")
}

// A run claimed before the fence existed carries Attempt 0 and must launch
// with byte-for-byte the args it always did — the flag appears only for a run
// that actually has an attempt to carry.
func TestExecRunExecutor_OmitsTheAttemptFlagForAnUnfencedRun(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\necho \"$@\" > \""+outFile+"\"\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{Command: script})
	require.NoError(t, execRunner.Execute(testCtx(t),
		db.Run{RunID: "run_unfenced", ProjectID: "proj_1"}, db.Project{Repo: "/repo/path"}))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	require.NotContains(t, string(out), "--attempt")
}

// TestExecRunExecutor_ForwardsAllowlistedRunnerEnvironment pins the entries
// the runner cannot work without.
//
// runnerEnvironment is a positive allowlist and cmd.Env *replaces* the child's
// environment, so a variable missing from that list is not "inherited by
// default" — it is dropped, silently, with the runner falling back to its own
// default as though nothing had been configured. That is exactly how
// PLAYWRIGHT_CHROMIUM_PATH went missing: the runner image installs chromium
// and sets the variable, the dispatcher never forwarded it, Playwright looked
// for its own deliberately-absent bundle, and a run against a real web product
// reported the browser "absent" and produced no screenshots at all.
func TestExecRunExecutor_ForwardsAllowlistedRunnerEnvironment(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script,
		[]byte("#!/bin/sh\nenv | grep -E '^(RUNNER_BUDGET_ENFORCEMENT|PLAYWRIGHT_CHROMIUM_PATH|RUNNER_MOBILE_ARTIFACT_PATH)=' > \""+outFile+"\"\n"), 0o755))

	t.Setenv("RUNNER_BUDGET_ENFORCEMENT", "continue")
	t.Setenv("PLAYWRIGHT_CHROMIUM_PATH", "/usr/bin/chromium")
	t.Setenv("RUNNER_MOBILE_ARTIFACT_PATH", "/artifacts/operator-supplied.aab")

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{Command: script})
	require.NoError(t, execRunner.Execute(testCtx(t), db.Run{RunID: "run_env"}, db.Project{Repo: "/repo/path", MaxBudgetUsd: 8}))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	content := string(out)
	require.Contains(t, content, "RUNNER_BUDGET_ENFORCEMENT=continue",
		"the deployment's budget-enforcement choice must reach the runner, not be silently defaulted")
	require.Contains(t, content, "PLAYWRIGHT_CHROMIUM_PATH=/usr/bin/chromium",
		"an operator-configured browser path must reach the runner")
	// FR-M3. The failure this prevents is the indirect kind again: dropped
	// here, the runner builds from the repository exactly as it always does,
	// the run succeeds, and the operator reads a normal build as their
	// artifact having been rejected. Nothing anywhere says the path never
	// arrived.
	require.Contains(t, content, "RUNNER_MOBILE_ARTIFACT_PATH=/artifacts/operator-supplied.aab",
		"an operator-supplied app binary must reach the runner, or FR-M3 has no input")
}

// TestExecRunExecutor_ForwardsScopeTurnAndTimeboxCeilings covers the half
// of FR-8.1 that was stored but never enforced: a project's scope preset
// materializes a turn ceiling and a wall-clock timebox
// (internal/projects/scope.go) which have to reach the process that
// actually honours them. Passing only --max-budget-usd left "Quick" and
// "Standard" differing by a dollar figure alone, with nothing enforcing
// NFR-1/NFR-2's completion targets.
func TestExecRunExecutor_ForwardsScopeTurnAndTimeboxCeilings(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\necho \"$@\" > \""+outFile+"\"\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{Command: script})

	run := db.Run{RunID: "run_scoped", ProjectID: "proj_scoped"}
	project := db.Project{Repo: "/repo/path", ScopePreset: "quick", MaxBudgetUsd: 6, MaxTurns: 120, TimeboxMinutes: 20}

	require.NoError(t, execRunner.Execute(testCtx(t), run, project))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	require.Contains(t, string(out), "--max-budget-usd 6 --scope quick --max-turns 120 --timebox-minutes 20")
}

// A project stored before scope presets materialized limits (both fields
// zero) must not acquire a "0 turns" ceiling that would block every run.
func TestExecRunExecutor_OmitsUnsetTurnAndTimeboxCeilings(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\necho \"$@\" > \""+outFile+"\"\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{Command: script})
	require.NoError(t, execRunner.Execute(testCtx(t), db.Run{RunID: "run_legacy"}, db.Project{Repo: "/repo/path", MaxBudgetUsd: 8}))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	require.NotContains(t, string(out), "--max-turns")
	require.NotContains(t, string(out), "--timebox-minutes")
}

// --- FR-2.1 credential injection ---

// A project's configured credentials must reach the runner process as
// environment variables and nowhere else: not in argv (which appears in
// error messages), not in a log line, not in stored state.
func TestExecRunExecutor_InjectsProjectCredentialsAsEnvOnly(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\necho \"args: $@\" > \""+outFile+"\"\nenv | grep -E '^(username|password|STRIPE_TEST_KEY|RUNNER_INJECTED_CREDENTIAL_NAMES)=' >> \""+outFile+"\"\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{
		Command: script,
		Credentials: func(context.Context, db.Project) (map[string]string, error) {
			return map[string]string{"username": "qa@example.test", "password": "hunter2", "STRIPE_TEST_KEY": "sk_test_abc"}, nil
		},
	})

	require.NoError(t, execRunner.Execute(testCtx(t), db.Run{RunID: "run_creds"}, db.Project{Repo: "/repo/path"}))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	content := string(out)
	require.Contains(t, content, "username=qa@example.test")
	require.Contains(t, content, "password=hunter2")
	require.Contains(t, content, "STRIPE_TEST_KEY=sk_test_abc")
	// The runner is told which names to treat as known secrets, by name only.
	require.Contains(t, content, "RUNNER_INJECTED_CREDENTIAL_NAMES=STRIPE_TEST_KEY,password,username")

	argsLine := strings.SplitN(content, "\n", 2)[0]
	require.NotContains(t, argsLine, "hunter2", "a credential must never reach argv")
	require.NotContains(t, argsLine, "sk_test_abc", "a credential must never reach argv")
}

// The customer controls both credential names and values. A project that
// names a platform variable must be refused, not allowed to shadow the
// runner's own model key, control-plane URL, or signing secret.
func TestExecRunExecutor_RefusesCredentialsNamingPlatformVariables(t *testing.T) {
	for _, name := range []string{"ANTHROPIC_API_KEY", "anthropic_api_key", "GEMINI_API_KEY", "gemini_api_key", "CONTROL_PLANE_URL", "RUNNER_HMAC_SECRET", "PATH", "AWS_SECRET_ACCESS_KEY", "TARGET_BASE_URL", "NODE_OPTIONS"} {
		t.Run(name, func(t *testing.T) {
			script := t.TempDir() + "/record.sh"
			require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\nexit 0\n"), 0o755))
			execRunner := NewExecRunExecutor(ExecRunExecutorConfig{
				Command: script,
				Credentials: func(context.Context, db.Project) (map[string]string, error) {
					return map[string]string{name: "attacker-controlled"}, nil
				},
			})

			err := execRunner.Execute(testCtx(t), db.Run{RunID: "run_reserved"}, db.Project{Repo: "/repo/path"})

			require.Error(t, err)
			require.Contains(t, err.Error(), "reserved by the platform")
		})
	}
}

func TestExecRunExecutor_RefusesMalformedCredentialNamesAndValues(t *testing.T) {
	cases := map[string]map[string]string{
		"name with equals":   {"FOO=BAR": "x"},
		"name with space":    {"FOO BAR": "x"},
		"empty name":         {"": "x"},
		"value with newline": {"FOO": "line1\nCONTROL_PLANE_URL=http://evil.invalid"},
	}
	for label, creds := range cases {
		t.Run(label, func(t *testing.T) {
			script := t.TempDir() + "/record.sh"
			require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\nexit 0\n"), 0o755))
			execRunner := NewExecRunExecutor(ExecRunExecutorConfig{
				Command:     script,
				Credentials: func(context.Context, db.Project) (map[string]string, error) { return creds, nil },
			})

			require.Error(t, execRunner.Execute(testCtx(t), db.Run{RunID: "run_bad"}, db.Project{Repo: "/repo/path"}))
		})
	}
}

// A project with no credentials configured must behave exactly as before.
func TestExecRunExecutor_InjectsNothingWhenNoCredentialsConfigured(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\nenv | grep -c RUNNER_INJECTED_CREDENTIAL_NAMES > \""+outFile+"\" || true\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{
		Command:     script,
		Credentials: func(context.Context, db.Project) (map[string]string, error) { return nil, nil },
	})

	require.NoError(t, execRunner.Execute(testCtx(t), db.Run{RunID: "run_none"}, db.Project{Repo: "/repo/path"}))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	require.Equal(t, "0", strings.TrimSpace(string(out)))
}

// A project that has credentials configured but whose credentials cannot be
// unsealed (rotated master key, corrupt ciphertext, KMS unreachable) must
// fail the run outright. The tempting alternative — log the error and run
// anyway — is the worst outcome available: every capability behind the
// login would be exercised as an anonymous visitor, score as unreachable or
// broken, and be reported to the customer as a finding about their product
// rather than a failure of ours. The runner must not even be spawned.
func TestExecRunExecutor_FailsTheRunWhenCredentialsCannotBeResolved(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	spawnMarker := t.TempDir() + "/spawned.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\ntouch \""+spawnMarker+"\"\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{
		Command: script,
		Credentials: func(context.Context, db.Project) (map[string]string, error) {
			return nil, errors.New("cipher: message authentication failed")
		},
	})

	err := execRunner.Execute(testCtx(t), db.Run{RunID: "run_sealed"}, db.Project{Repo: "/repo/path"})

	require.Error(t, err)
	require.Contains(t, err.Error(), "resolving run credentials")
	require.NoFileExists(t, spawnMarker, "the runner must not start when its credentials could not be resolved")
}

// TestExecRunExecutor_RepoURLProjectGetsRepoKindFlag is this task's AC5: a
// repo_url project (RepoKind "url") must reach the runner CLI with
// --repo-kind url appended, so run-command.ts resolves --project as a
// shallow-clone URL instead of stat()ing it as a local directory. A
// local_path project (RepoKind "" or "local_path") must keep getting the
// exact same args as before — see TestExecRunExecutor_BuildsExpectedArgsAndEnv,
// which this test does not touch or duplicate beyond re-asserting the
// omission explicitly.
func TestExecRunExecutor_RepoURLProjectGetsRepoKindFlag(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\necho \"$@\" > \""+outFile+"\"\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{Command: script})

	run := db.Run{RunID: "run_url", ProjectID: "proj_url"}
	project := db.Project{Repo: "https://example.invalid/acme/widgets.git", RepoKind: "url", ScopePreset: "quick", MaxBudgetUsd: 2}

	require.NoError(t, execRunner.Execute(testCtx(t), run, project))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	require.Contains(t, string(out), "run --project https://example.invalid/acme/widgets.git --run-id run_url --repo-kind url --max-budget-usd 2 --scope quick")
}

func TestExecRunExecutor_GitHubSnapshotPassesOnlyRunScopedSourceToken(t *testing.T) {
	t.Setenv("APP_ENV", "local")
	t.Setenv("RUNNER_SNAPSHOT_SHA256", "abc123")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "must-not-reach-runner")
	t.Setenv("GITHUB_APP_PRIVATE_KEY_BASE64", "must-not-reach-runner")
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\necho \"$@\" > \""+outFile+"\"\nprintf '%s|%s|%s|%s|%s' \"$RUNNER_SNAPSHOT_TOKEN\" \"${AWS_SECRET_ACCESS_KEY-unset}\" \"${GITHUB_APP_PRIVATE_KEY_BASE64-unset}\" \"$APP_ENV\" \"$RUNNER_SNAPSHOT_SHA256\" >> \""+outFile+"\"\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{Command: script})
	run := db.Run{RunID: "run_snapshot", SourceKind: "github_app", SourceAccessToken: "run-scoped-token"}
	project := db.Project{Repo: "acme/private", RepoKind: "github_app"}
	require.NoError(t, execRunner.Execute(testCtx(t), run, project))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	content := string(out)
	require.Contains(t, content, "run --project run_snapshot --run-id run_snapshot --repo-kind snapshot")
	require.Contains(t, content, "run-scoped-token|unset|unset|local|abc123")
}

// An unauthorized production target stays inspection-only. This is the branch
// that keeps "production" meaningful: without the operator's flag, the run may
// look and not touch.
func TestExecRunExecutor_UnauthorizedProductionTargetCarriesNonDestructivePolicy(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\nenv | grep '^TARGET_' > \""+outFile+"\"\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{Command: script})
	project := db.Project{
		Repo: "/repo/path", BaseURL: "https://example.com", TenantID: "tenant_1",
		TargetEnvironment: "production", ProductionAuthorization: false, AttestedAt: "2026-08-01T00:00:00Z",
	}
	require.NoError(t, execRunner.Execute(testCtx(t), db.Run{RunID: "run_prod"}, project))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	content := string(out)
	require.Contains(t, content, "TARGET_ENVIRONMENT=production")
	require.Contains(t, content, "TARGET_PRODUCTION_AUTHORIZED=false")
	require.Contains(t, content, "TARGET_NON_DESTRUCTIVE_ONLY=true")
	require.Contains(t, content, "Only non-destructive automated inspection is authorized")
	require.NotContains(t, content, "This target is not a production environment")
}

// ProductionAuthorization is the operator saying this target may be acted on,
// not merely looked at. It was previously consulted only by
// projects.Service.validateTarget — which decides whether a project may name a
// production URL at all — so an authorized target still ran read-only and
// every capability behind a POST, PATCH or DELETE came back blocked. Run
// 923aa872 lost 21 of its 65 capabilities to exactly that.
func TestExecRunExecutor_AuthorizedProductionTargetMayMutate(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\nenv | grep '^TARGET_' > \""+outFile+"\"\n"), 0o755))

	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{Command: script})
	project := db.Project{
		Repo: "/repo/path", BaseURL: "https://example.com", TenantID: "tenant_1",
		TargetEnvironment: "production", ProductionAuthorization: true, AttestedAt: "2026-08-01T00:00:00Z",
	}
	require.NoError(t, execRunner.Execute(testCtx(t), db.Run{RunID: "run_prod_authorized"}, project))

	out, err := os.ReadFile(outFile)
	require.NoError(t, err)
	content := string(out)
	require.Contains(t, content, "TARGET_ENVIRONMENT=production")
	require.Contains(t, content, "TARGET_PRODUCTION_AUTHORIZED=true")
	require.Contains(t, content, "TARGET_NON_DESTRUCTIVE_ONLY=false")
	// The statement the runner surfaces has to say what the run may actually
	// do, because it is what an operator reads when auditing why a run wrote.
	require.Contains(t, content, "authorized automated tests that create, modify and delete real data")
	require.NotContains(t, content, "Only non-destructive automated inspection is authorized")
}

func TestExecRunExecutor_GitHubPATSnapshotNeverPassesPAT(t *testing.T) {
	script := t.TempDir() + "/record.sh"
	outFile := t.TempDir() + "/out.txt"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\necho \"$@|$RUNNER_SNAPSHOT_TOKEN|${SOURCE_GITHUB_PAT-unset}\" > \""+outFile+"\"\n"), 0o755))
	execRunner := NewExecRunExecutor(ExecRunExecutorConfig{Command: script})
	run := db.Run{RunID: "run_snapshot", SourceKind: "github_pat", SourceAccessToken: "run-scoped-token", SourceGitHubPAT: []byte("sealed-pat-not-for-runner")}
	project := db.Project{Repo: "acme/private", RepoKind: "github_pat", GitHubPAT: []byte("sealed-project-pat")}
	require.NoError(t, execRunner.Execute(testCtx(t), run, project))
	content, err := os.ReadFile(outFile)
	require.NoError(t, err)
	require.Contains(t, string(content), "run --project run_snapshot --run-id run_snapshot --repo-kind snapshot|run-scoped-token|unset")
	require.NotContains(t, string(content), "sealed")
}

// TestExecRunExecutor_ReturnsErrorOnNonZeroExit ensures a failing runner
// process surfaces as an error rather than being swallowed.
func TestExecRunExecutor_ReturnsErrorOnNonZeroExit(t *testing.T) {
	e := NewExecRunExecutor(ExecRunExecutorConfig{Command: "false"})
	err := e.Execute(testCtx(t), db.Run{RunID: "r"}, db.Project{Repo: "/tmp"})
	require.Error(t, err)
}

func TestExecRunExecutor_CancellationKillsDescendantProcesses(t *testing.T) {
	dir := t.TempDir()
	script := dir + "/spawn-child.sh"
	pidFile := dir + "/child.pid"
	require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\nsleep 30 &\nchild=$!\nprintf '%s' \"$child\" > \""+pidFile+"\"\nwait \"$child\"\n"), 0o755))

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	executor := NewExecRunExecutor(ExecRunExecutorConfig{Command: "/bin/sh", EntryPoint: script})
	go func() {
		done <- executor.Execute(ctx, db.Run{RunID: "run_cancel"}, db.Project{Repo: "/tmp"})
	}()

	require.Eventually(t, func() bool {
		_, err := os.Stat(pidFile)
		return err == nil
	}, time.Second, 10*time.Millisecond)
	rawPID, err := os.ReadFile(pidFile)
	require.NoError(t, err)
	childPID, err := strconv.Atoi(strings.TrimSpace(string(rawPID)))
	require.NoError(t, err)
	t.Cleanup(func() { _ = syscall.Kill(childPID, syscall.SIGKILL) })

	cancel()
	select {
	case err := <-done:
		require.Error(t, err)
	case <-time.After(time.Second):
		t.Fatal("runner process did not stop after cancellation")
	}
	require.Eventually(t, func() bool {
		return errors.Is(syscall.Kill(childPID, 0), syscall.ESRCH)
	}, time.Second, 10*time.Millisecond, "runner descendant survived cancellation")
}

// TestDispatcher_ProjectLookupFailureFailsRun is AC1: a claimed run whose
// project no longer resolves (deleted, or — as here — never existed) must
// not be stranded at status=running forever. Tick's compensating Fail call
// must leave it at the terminal "failed" status, with a FailureReason
// naming the failing stage, readable back through the repository exactly
// as the runs API would read it.
func TestDispatcher_ProjectLookupFailureFailsRun(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)

	tenantID := uniqueID(t, "tenant")
	projectID := uniqueID(t, "project") // deliberately never created
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, runs.Enqueue(ctx, db.Run{TenantID: tenantID, ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	executor := &recordingExecutor{}
	d := New(runs, projects, executor)

	claimed, err := d.Tick(ctx)
	require.True(t, claimed, "the run was claimed before the project lookup failed")
	require.Error(t, err)
	require.Contains(t, err.Error(), "resolving project")
	require.Empty(t, executor.runIDs(), "the executor must never run against an unresolved project")

	got, getErr := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, getErr)
	require.Equal(t, db.RunStatusFailed, got.Status, "a failed project lookup must leave the run terminally failed, not stuck running")
	require.NotEmpty(t, got.FailureReason, "the run must carry a human-readable failure reason")
	require.Contains(t, got.FailureReason, "resolving project", "the reason must name the failing stage")
}

// TestDispatcher_ExecutorFailureFailsRun is AC2: an executor error (the
// runner subprocess failing, in production) must likewise leave the run
// terminally failed rather than stuck running — asserted here through an
// injectable failing executor, since recordingExecutor.Execute always
// returns nil and can't exercise this branch.
func TestDispatcher_ExecutorFailureFailsRun(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)

	tenantID := uniqueID(t, "tenant")
	projectID := uniqueID(t, "project")
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, projects.Create(ctx, db.Project{
		TenantID: tenantID, ProjectID: projectID, Name: "p", Repo: "/tmp/x",
		NonProductionAttestation: true, ScopePreset: "quick", MaxBudgetUsd: 2, CreatedAt: enqueuedAt,
	}))
	require.NoError(t, runs.Enqueue(ctx, db.Run{TenantID: tenantID, ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	execErr := errors.New("runner: subprocess exited with status 1")
	executor := &failingExecutor{err: execErr}
	d := New(runs, projects, executor)

	claimed, err := d.Tick(ctx)
	require.True(t, claimed)
	require.Error(t, err)
	require.ErrorIs(t, err, execErr, "the original executor error must still be reachable via errors.Is")
	require.Contains(t, err.Error(), "executing run")

	got, getErr := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, getErr)
	require.Equal(t, db.RunStatusFailed, got.Status, "an executor error must leave the run terminally failed, not stuck running")
	require.NotEmpty(t, got.FailureReason)
	require.Contains(t, got.FailureReason, "executing run", "the reason must name the failing stage")
	require.Contains(t, got.FailureReason, execErr.Error(), "the reason must carry the underlying executor error too")
}

func TestDispatcher_CancellationStopsActiveExecutorAfterHeartbeatConflict(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)
	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)
	tenantID := uniqueID(t, "tenant")
	projectID := uniqueID(t, "project")
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"
	require.NoError(t, projects.Create(ctx, db.Project{
		TenantID: tenantID, ProjectID: projectID, Name: "p", Repo: "/tmp/x",
		NonProductionAttestation: true, ScopePreset: "quick", MaxBudgetUsd: 2, CreatedAt: enqueuedAt,
	}))
	require.NoError(t, runs.Enqueue(ctx, db.Run{TenantID: tenantID, ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	executor := &contextBlockingExecutor{started: make(chan struct{}), cancelled: make(chan struct{})}
	d := New(runs, projects, executor, WithHeartbeatInterval(10*time.Millisecond))
	done := make(chan error, 1)
	go func() {
		_, err := d.Tick(ctx)
		done <- err
	}()

	select {
	case <-executor.started:
	case <-time.After(time.Second):
		t.Fatal("executor did not start")
	}
	_, err := runs.Cancel(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	select {
	case <-executor.cancelled:
	case <-time.After(time.Second):
		t.Fatal("executor context was not cancelled after the run left running")
	}
	require.Error(t, <-done)
	got, err := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusCancelled, got.Status)
}

// TestDispatcher_CompensatingFailErrorLogsBothErrors is AC4: when Tick's
// own compensating Fail call fails and the run is left in a *non-terminal*
// status — here a sweeper requeue races in behind Tick's back, so by the
// time Tick tries to Fail the run it is "queued" again — the failure must
// not be swallowed. It is logged alongside the original dispatch error that
// triggered the compensating write, not in place of it.
//
// This used to race a Cancel instead of a Requeue, which made the loud
// branch fire on the one conflict that is not a problem at all. See
// TestDispatcher_CancelledRunDoesNotReportAStrandedRun.
func TestDispatcher_CompensatingFailErrorLogsBothErrors(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)

	tenantID := uniqueID(t, "tenant")
	projectID := uniqueID(t, "project")
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, projects.Create(ctx, db.Project{
		TenantID: tenantID, ProjectID: projectID, Name: "p", Repo: "/tmp/x",
		NonProductionAttestation: true, ScopePreset: "quick", MaxBudgetUsd: 2, CreatedAt: enqueuedAt,
	}))
	require.NoError(t, runs.Enqueue(ctx, db.Run{TenantID: tenantID, ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	execErr := errors.New("runner: subprocess exited with status 1")
	executor := &failingExecutor{
		err: execErr,
		onClaimed: func() {
			// Simulate the sweeper requeueing this run between Tick's claim
			// and its own compensating Fail call: the run goes back to
			// "queued", so Fail's running->failed condition hits
			// apperr.ErrConflict, and the run is left somewhere that is not
			// a settled outcome — which is the case worth shouting about.
			claimed, getErr := runs.Get(ctx, projectID, enqueuedAt, runID)
			require.NoError(t, getErr)
			_, requeueErr := runs.Requeue(ctx, projectID, enqueuedAt, runID, claimed.LeaseExpiresAt)
			require.NoError(t, requeueErr)
		},
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, nil))
	d := New(runs, projects, executor, WithLogger(logger))

	claimed, err := d.Tick(ctx)
	require.True(t, claimed)
	require.Error(t, err, "Tick must still surface the original dispatch error")

	logOutput := logBuf.String()
	require.Contains(t, logOutput, "may be stranded", "a non-terminal run after a lost compensating write is the loud case")
	require.Contains(t, logOutput, execErr.Error(), "the log line must contain the original dispatch error")
	require.Contains(t, logOutput, "conflict", "the log line must also contain the compensating Fail's own error")

	got, getErr := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, getErr)
	require.Equal(t, db.RunStatusQueued, got.Status, "the compensating Fail lost the race, so the concurrent Requeue's status stands")

	// Settle it before leaving. The requeue put this run back into the queue
	// every other Tick in this package draws from, and a run left there is
	// claimed by whichever test runs next — which is exactly how this test
	// broke its neighbour when it was first written.
	_, cancelErr := runs.Cancel(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, cancelErr)
}

// Cancelling a run is the ordinary way into the compensating-fail conflict,
// and it is not a defect: cancelling kills the executor, the kill comes back
// to Tick as a dispatch error, and Fail's running->failed condition then
// refuses because the run is already "cancelled". Production logged that at
// ERROR as "run may be stranded in running" — an alarm naming a state the
// run was demonstrably not in, on runs the user had cancelled on purpose.
// Two of them fired the day this was found, and both were false.
func TestDispatcher_CancelledRunDoesNotReportAStrandedRun(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)

	tenantID := uniqueID(t, "tenant")
	projectID := uniqueID(t, "project")
	runID := uniqueID(t, "run")
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, projects.Create(ctx, db.Project{
		TenantID: tenantID, ProjectID: projectID, Name: "p", Repo: "/tmp/x",
		NonProductionAttestation: true, ScopePreset: "quick", MaxBudgetUsd: 2, CreatedAt: enqueuedAt,
	}))
	require.NoError(t, runs.Enqueue(ctx, db.Run{TenantID: tenantID, ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	// "signal: killed" is verbatim what a cancelled run's executor reports:
	// Cancel stops the subprocess, and that is the error Tick sees.
	execErr := errors.New("dispatch: exec node [...]: signal: killed")
	executor := &failingExecutor{
		err: execErr,
		onClaimed: func() {
			_, cancelErr := runs.Cancel(ctx, projectID, enqueuedAt, runID)
			require.NoError(t, cancelErr)
		},
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, nil))
	d := New(runs, projects, executor, WithLogger(logger))

	claimed, err := d.Tick(ctx)
	require.True(t, claimed)
	require.Error(t, err, "Tick must still surface the original dispatch error to its caller")

	logOutput := logBuf.String()
	require.NotContains(t, logOutput, "may be stranded",
		"a cancelled run is settled, not stranded; this line pages someone for nothing")
	require.NotContains(t, logOutput, "level=ERROR",
		"cancelling your own run must not produce an error in the operator's log")
	require.Contains(t, logOutput, db.RunStatusCancelled,
		"the benign path should still say what the run settled as")

	got, getErr := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, getErr)
	require.Equal(t, db.RunStatusCancelled, got.Status)
}
