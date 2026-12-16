package runs

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

const defaultTestEndpoint = "http://localhost:21584"

// newTestClient mirrors internal/db and internal/repository's own test
// helper: skips (not fails) when DynamoDB Local isn't reachable.
func newTestClient(t *testing.T) *db.Client {
	t.Helper()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = defaultTestEndpoint
	}
	if u, err := url.Parse(endpoint); err == nil && u.Host != "" {
		conn, dialErr := net.DialTimeout("tcp", u.Host, 750*time.Millisecond)
		if dialErr != nil {
			t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, dialErr)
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
	b := make([]byte, 6)
	_, err := rand.Read(b)
	require.NoError(t, err)
	return fmt.Sprintf("%s-%s", prefix, hex.EncodeToString(b))
}

const testTenantID = "tenant-a"

func newTestService(t *testing.T, opts ...Option) (*Service, *db.Client, transport.Transport) {
	t.Helper()
	c := newTestClient(t)
	tp := transport.NewHMACHTTP([]byte("test-shared-hmac-secret-do-not-use-in-prod"))
	svc := NewService(
		repository.NewRunRepository(c),
		repository.NewEventRepository(c),
		repository.NewProjectRepository(c),
		repository.NewCapabilityRepository(c),
		repository.NewRunCapabilityResultRepository(c),
		repository.NewFindingRepository(c),
		tp,
		opts...,
	)
	return svc, c, tp
}

type fakeSnapshotter struct {
	commit     string
	archive    []byte
	resolveErr error
	archiveErr error
	resolved   []string
	opened     []string
}

type fakePATSnapshotter struct {
	commit   string
	archive  []byte
	resolved []string
	opened   []string
}

func (s *fakePATSnapshotter) ResolveCommitWithPAT(_ context.Context, fullName, ref, token string) (string, error) {
	s.resolved = append(s.resolved, fullName+"/"+ref+"/"+token)
	return s.commit, nil
}

func (s *fakePATSnapshotter) OpenArchiveWithPAT(_ context.Context, fullName, commitSHA, token string) (io.ReadCloser, error) {
	s.opened = append(s.opened, fullName+"/"+commitSHA+"/"+token)
	return io.NopCloser(bytes.NewReader(s.archive)), nil
}

func sealedTestPAT(t *testing.T, manager *secrets.Manager, token string) []byte {
	t.Helper()
	sealed, err := manager.Seal(context.Background(), []byte(token))
	require.NoError(t, err)
	stored, err := sealed.MarshalBinary()
	require.NoError(t, err)
	return stored
}

func (s *fakeSnapshotter) ResolveCommit(_ context.Context, installationID string, repositoryID int64, ref string) (string, error) {
	s.resolved = append(s.resolved, fmt.Sprintf("%s/%d/%s", installationID, repositoryID, ref))
	if s.resolveErr != nil {
		return "", s.resolveErr
	}
	return s.commit, nil
}

func (s *fakeSnapshotter) OpenArchive(_ context.Context, installationID string, repositoryID int64, commitSHA string) (io.ReadCloser, error) {
	s.opened = append(s.opened, fmt.Sprintf("%s/%d/%s", installationID, repositoryID, commitSHA))
	if s.archiveErr != nil {
		return nil, s.archiveErr
	}
	return io.NopCloser(bytes.NewReader(s.archive)), nil
}

func mustCreateProject(t *testing.T, ctx context.Context, c *db.Client, tenantID, projectID string) {
	t.Helper()
	require.NoError(t, c.PutProject(ctx, db.Project{TenantID: tenantID, ProjectID: projectID, Repo: "https://example.test/repo"}))
}

// signedIngestRequest builds a signed envelope body + headers for POST
// /internal/runs/{id}/events, exactly as the runner sidecar would.
func signedIngestRequest(t *testing.T, tp transport.Transport, runID string, payload any) (body []byte, signature, timestamp string) {
	t.Helper()
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)

	env := transport.Envelope{
		Version:  transport.Version,
		RunID:    envelopeRunID(runID),
		IssuedAt: time.Now().Unix(),
		Nonce:    uniqueID(t, "nonce"),
		Payload:  payloadJSON,
	}
	sig, ts, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)

	envJSON, err := json.Marshal(env)
	require.NoError(t, err)
	return envJSON, sig, ts
}

func TestEnqueueRun_HappyPathCreatesQueuedRunAndEvent(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusQueued, run.Status)
	require.Equal(t, testTenantID, run.TenantID)

	events, err := svc.ListEventsSince(ctx, testTenantID, run.RunID, 0)
	require.NoError(t, err)
	require.Len(t, events, 1)
	require.Equal(t, EventRunEnqueued, events[0].EventType)
	require.NotEmpty(t, events[0].Message)
}

type fakeSandboxProvisioner struct {
	called atomic.Bool
	err    error
}

func (f *fakeSandboxProvisioner) EnsureSandboxUp(ctx context.Context) error {
	f.called.Store(true)
	return f.err
}

func TestEnqueueRun_TriggersSandboxProvisioner(t *testing.T) {
	prov := &fakeSandboxProvisioner{}
	svc, c, _ := newTestService(t, WithSandboxProvisioner(prov))
	ctx := testCtx(t)
	projectID := uniqueID(t, "project-sandbox")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	_, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		return prov.called.Load()
	}, 2*time.Second, 20*time.Millisecond)
}

func TestEnqueueRun_SandboxProvisionerErrorLogged(t *testing.T) {
	prov := &fakeSandboxProvisioner{err: errors.New("provisioning failed")}
	svc, c, _ := newTestService(t, WithSandboxProvisioner(prov))
	ctx := testCtx(t)
	projectID := uniqueID(t, "project-sandbox-err")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	_, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		return prov.called.Load()
	}, 2*time.Second, 20*time.Millisecond)
}

func TestGitHubSnapshotRunPinsCommitAndOnlyStreamsWhileRunning(t *testing.T) {
	snapshotter := &fakeSnapshotter{commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", archive: []byte("archive-bytes")}
	svc, c, _ := newTestService(t, WithSnapshotter(snapshotter))
	ctx := testCtx(t)
	projectID := uniqueID(t, "github-project")
	require.NoError(t, c.PutProject(ctx, db.Project{
		TenantID: testTenantID, ProjectID: projectID, RepoKind: "github_app", Repo: "acme/private",
		GitHubInstallationID: "installation-12", GitHubRepositoryID: 99, GitHubRef: "feature/test",
	}))

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	require.Equal(t, "github_app", run.SourceKind)
	require.Equal(t, snapshotter.commit, run.SourceGitHubCommitSHA)
	require.NotEmpty(t, run.SourceAccessToken)
	require.Equal(t, []string{"installation-12/99/feature/test"}, snapshotter.resolved)

	_, err = svc.OpenSource(ctx, run.RunID, run.SourceAccessToken)
	require.ErrorIs(t, err, apperr.ErrUnauthorized, "a queued run must not expose its snapshot")

	running, err := c.ClaimRun(ctx, run.ProjectID, run.EnqueuedAt, run.RunID)
	require.NoError(t, err)
	archive, err := svc.OpenSource(ctx, running.RunID, run.SourceAccessToken)
	require.NoError(t, err)
	body, err := io.ReadAll(archive)
	require.NoError(t, err)
	require.NoError(t, archive.Close())
	require.Equal(t, []byte("archive-bytes"), body)
	require.Equal(t, []string{"installation-12/99/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, snapshotter.opened)

	_, err = svc.OpenSource(ctx, running.RunID, "wrong-token")
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
	_, err = svc.OpenSource(ctx, running.RunID, "")
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
	_, err = svc.OpenSource(ctx, "missing-run", run.SourceAccessToken)
	require.ErrorIs(t, err, apperr.ErrNotFound)
	snapshotter.archiveErr = fmt.Errorf("archive unavailable")
	_, err = svc.OpenSource(ctx, running.RunID, run.SourceAccessToken)
	require.ErrorContains(t, err, "opening archive")
}

func TestGitHubSnapshotRunRequiresSnapshotterAndPropagatesFailures(t *testing.T) {
	ctx := testCtx(t)
	projectID := uniqueID(t, "github-project")

	withoutSnapshotter, c, _ := newTestService(t)
	require.NoError(t, c.PutProject(ctx, db.Project{
		TenantID: testTenantID, ProjectID: projectID, RepoKind: "github_app", Repo: "acme/private",
		GitHubInstallationID: "installation-12", GitHubRepositoryID: 99, GitHubRef: "main",
	}))
	_, err := withoutSnapshotter.EnqueueRun(ctx, testTenantID, projectID)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	resolveFailure := &fakeSnapshotter{resolveErr: fmt.Errorf("GitHub unavailable")}
	withFailure, _, _ := newTestService(t, WithSnapshotter(resolveFailure))
	_, err = withFailure.EnqueueRun(ctx, testTenantID, projectID)
	require.ErrorContains(t, err, "resolving GitHub commit")
}

func TestGitHubPATSnapshotRunUsesOnlyRunScopedBearerAndPurgesPATOnCompletion(t *testing.T) {
	provider, err := secrets.NewLocalKeyProvider([]byte("github-pat-run-test-master-key-3"))
	require.NoError(t, err)
	manager, err := secrets.NewManager(provider)
	require.NoError(t, err)
	token := "github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789"
	snapshotter := &fakePATSnapshotter{commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", archive: []byte("archive-bytes")}
	svc, c, _ := newTestService(t, WithPATSnapshotter(snapshotter, manager))
	ctx := testCtx(t)
	projectID := uniqueID(t, "github-pat-project")
	require.NoError(t, c.PutProject(ctx, db.Project{
		TenantID: testTenantID, ProjectID: projectID, RepoKind: "github_pat", Repo: "acme/private-repo", GitHubRef: "feature/test", GitHubPAT: sealedTestPAT(t, manager, token),
	}))

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	require.Equal(t, "github_pat", run.SourceKind)
	require.NotContains(t, string(run.SourceGitHubPAT), token)
	require.Equal(t, []string{"acme/private-repo/feature/test/" + token}, snapshotter.resolved)

	running, err := c.ClaimRun(ctx, run.ProjectID, run.EnqueuedAt, run.RunID)
	require.NoError(t, err)
	archive, err := svc.OpenSource(ctx, running.RunID, run.SourceAccessToken)
	require.NoError(t, err)
	body, err := io.ReadAll(archive)
	require.NoError(t, err)
	require.NoError(t, archive.Close())
	require.Equal(t, []byte("archive-bytes"), body)
	require.Equal(t, []string{"acme/private-repo/" + snapshotter.commit + "/" + token}, snapshotter.opened)

	completed, err := c.CompleteRun(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, 1, 1)
	require.NoError(t, err)
	require.Empty(t, completed.SourceAccessToken)
	require.Empty(t, completed.SourceGitHubPAT)
	stored, err := c.GetRunByID(ctx, run.RunID)
	require.NoError(t, err)
	require.Empty(t, stored.SourceAccessToken)
	require.Empty(t, stored.SourceGitHubPAT)
}

func TestEnqueueRun_UnknownProjectIsNotFound(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := testCtx(t)

	_, err := svc.EnqueueRun(ctx, testTenantID, uniqueID(t, "project-missing"))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestGetRun_WrongTenantIsNotFound(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	_, err = svc.GetRun(ctx, "some-other-tenant", run.RunID)
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// TestIngestEvent_UnsignedRequestIsUnauthorizedAndPersistsNothing covers
// AC1: no signature headers at all.
func TestIngestEvent_UnsignedRequestIsUnauthorizedAndPersistsNothing(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	body := []byte(`{"version":"1","run_id":"RUN#` + run.RunID + `","issued_at":1700000000,"nonce":"n1","payload":{"event_type":"run_started","message":"hi"}}`)

	_, err = svc.IngestEvent(ctx, run.RunID, body, "", "")
	require.ErrorIs(t, err, apperr.ErrUnauthorized)

	events, err := svc.ListEventsSince(ctx, testTenantID, run.RunID, 0)
	require.NoError(t, err)
	require.Len(t, events, 1, "only the synthetic run_enqueued event from EnqueueRun — nothing from the unsigned ingest")
}

// TestIngestEvent_BadSignatureIsUnauthorized covers AC1: signature present
// but wrong.
func TestIngestEvent_BadSignatureIsUnauthorized(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	mutated := []byte(sig)
	mutated[0] ^= 1

	_, err = svc.IngestEvent(ctx, run.RunID, body, string(mutated), ts)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// TestIngestEvent_WrongRunIDEnvelopeIsUnauthorized covers a signature that
// is valid for its own envelope but addressed to a different run.
func TestIngestEvent_WrongRunIDEnvelopeIsUnauthorized(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	runA, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	runB, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	// Envelope genuinely signed for runA...
	body, sig, ts := signedIngestRequest(t, tp, runA.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})

	// ...replayed against runB's URL.
	_, err = svc.IngestEvent(ctx, runB.RunID, body, sig, ts)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// TestIngestEvent_RawToolJSONIsRejected covers the "raw tool JSON is
// rejected at ingest" requirement: an SDKMessage-shaped tool-call payload
// (no message/event_type, extra unknown fields) fails strict decoding.
func TestIngestEvent_RawToolJSONIsRejected(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	rawToolCall := map[string]any{
		"type":        "tool_use",
		"tool_name":   "Bash",
		"tool_use_id": "toolu_01abc",
		"input":       map[string]any{"command": "ls -la"},
	}
	body, sig, ts := signedIngestRequest(t, tp, run.RunID, rawToolCall)

	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestIngestEvent_EmptyMessageIsRejected(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "   "})

	_, err = svc.IngestEvent(ctx, run.RunID, body, sig, ts)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

// TestIngestEvent_StatusTransitionsEnforced covers event ownership: a start
// event may observe/establish running, but completion requires validated
// /results and cannot be driven by a bare event.
func TestIngestEvent_StatusTransitionsEnforced(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	send := func(eventType, message string) error {
		body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: eventType, Message: message})
		_, err := svc.IngestEvent(ctx, run.RunID, body, sig, ts)
		return err
	}

	// queued -> completed directly: invalid.
	require.ErrorIs(t, send(EventRunCompleted, "done"), apperr.ErrConflict)

	// An informational event before run_started: run isn't "running" yet.
	require.ErrorIs(t, send("phase_update", "still queued"), apperr.ErrConflict)

	// queued -> running: valid.
	require.NoError(t, send(EventRunStarted, "starting"))

	// A dispatcher-claimed run may still report its start observation.
	require.NoError(t, send(EventRunStarted, "starting again"))

	// Informational event while running: valid.
	require.NoError(t, send("phase_update", "intake phase"))

	// Bare completion is invalid; only validated /results owns completion.
	require.ErrorIs(t, send(EventRunCompleted, "done"), apperr.ErrConflict)

	got, err := svc.GetRun(ctx, testTenantID, run.RunID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusRunning, got.Status)
}

// TestIngestEvent_RunFailedRecordsFailureReason covers the running->failed
// transition driven by an incoming run_failed event: the event's message
// becomes the run's FailureReason, and — since GetRun returns the same
// db.Run the runs API serializes verbatim — that's exactly what a client
// reading GET /runs/{id} sees.
func TestIngestEvent_RunFailedRecordsFailureReason(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	send := func(eventType, message string) error {
		body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: eventType, Message: message})
		_, err := svc.IngestEvent(ctx, run.RunID, body, sig, ts)
		return err
	}

	require.NoError(t, send(EventRunStarted, "starting"))
	require.NoError(t, send(EventRunFailed, "runner: subprocess exited with status 1"))

	got, err := svc.GetRun(ctx, testTenantID, run.RunID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusFailed, got.Status)
	require.Equal(t, "runner: subprocess exited with status 1", got.FailureReason)
}

// Pure validation, so unlike the ingest tests around it this one runs
// wherever `go test` does — no DynamoDB Local required.
func TestValidateEventBudget(t *testing.T) {
	spent, ceiling := 3.0, 8.0
	negative, notANumber := -0.01, math.NaN()
	infinite := math.Inf(1)

	cases := []struct {
		name    string
		payload ingestPayload
		wantErr string
	}{
		{
			name:    "absent on any event",
			payload: ingestPayload{EventType: "phase_started", Message: "reading"},
		},
		{
			name:    "both present on run_failed",
			payload: ingestPayload{EventType: EventRunFailed, Message: "died", BudgetSpentUsd: &spent, BudgetMaxUsd: &ceiling},
		},
		{
			name:    "zero spend is a real answer, not a missing one",
			payload: ingestPayload{EventType: EventRunFailed, Message: "died in intake", BudgetSpentUsd: new(float64), BudgetMaxUsd: &ceiling},
		},
		{
			// Every other event either precedes any spend or is followed by a
			// hand-off that reports it authoritatively.
			name:    "rejected on a non-failure event",
			payload: ingestPayload{EventType: "phase_completed", Message: "done", BudgetSpentUsd: &spent, BudgetMaxUsd: &ceiling},
			wantErr: "only accepted on run_failed",
		},
		{
			name:    "spend without the ceiling it was measured against",
			payload: ingestPayload{EventType: EventRunFailed, Message: "died", BudgetSpentUsd: &spent},
			wantErr: "must be sent together",
		},
		{
			name:    "ceiling without a spend",
			payload: ingestPayload{EventType: EventRunFailed, Message: "died", BudgetMaxUsd: &ceiling},
			wantErr: "must be sent together",
		},
		{
			name:    "negative spend",
			payload: ingestPayload{EventType: EventRunFailed, Message: "died", BudgetSpentUsd: &negative, BudgetMaxUsd: &ceiling},
			wantErr: "non-negative finite number",
		},
		{
			name:    "NaN",
			payload: ingestPayload{EventType: EventRunFailed, Message: "died", BudgetSpentUsd: &notANumber, BudgetMaxUsd: &ceiling},
			wantErr: "non-negative finite number",
		},
		{
			name:    "infinity",
			payload: ingestPayload{EventType: EventRunFailed, Message: "died", BudgetSpentUsd: &spent, BudgetMaxUsd: &infinite},
			wantErr: "non-negative finite number",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateEventBudget(tc.payload)
			if tc.wantErr == "" {
				require.NoError(t, err)
				return
			}
			require.ErrorContains(t, err, tc.wantErr)
			require.ErrorIs(t, err, apperr.ErrInvalidInput)
		})
	}
}

// A run that fails never posts a hand-off, and the hand-off is the only other
// thing that publishes what a run spent — so before this, every failed run
// reported no spend at all, however much it had burned, and the run screen
// offered its operator a running total that would never arrive.
func TestIngestEvent_RunFailedRecordsWhatTheRunSpent(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	send := func(payload ingestPayload) error {
		body, sig, ts := signedIngestRequest(t, tp, run.RunID, payload)
		_, err := svc.IngestEvent(ctx, run.RunID, body, sig, ts)
		return err
	}

	spent, ceiling := 3.0, 8.0
	require.NoError(t, send(ingestPayload{EventType: EventRunStarted, Message: "starting"}))
	require.NoError(t, send(ingestPayload{
		EventType:      EventRunFailed,
		Message:        "runner run: capability comprehension produced no capabilities",
		BudgetSpentUsd: &spent,
		BudgetMaxUsd:   &ceiling,
	}))

	got, err := svc.GetRun(ctx, testTenantID, run.RunID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusFailed, got.Status)
	// The failure itself still lands — the budget write is supplementary and
	// must never be able to cost the run its terminal status.
	require.Equal(t, "runner run: capability comprehension produced no capabilities", got.FailureReason)
	require.InDelta(t, 3.0, got.BudgetSpentUsd, 1e-9)
	require.InDelta(t, 8.0, got.BudgetMaxUsd, 1e-9)
}

// The runner reports no budget when it fails before the flags are parsed, so
// a run_failed without one has to stay valid and stay a failure.
func TestIngestEvent_RunFailedWithoutABudgetStillFails(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	send := func(payload ingestPayload) error {
		body, sig, ts := signedIngestRequest(t, tp, run.RunID, payload)
		_, err := svc.IngestEvent(ctx, run.RunID, body, sig, ts)
		return err
	}

	require.NoError(t, send(ingestPayload{EventType: EventRunStarted, Message: "starting"}))
	require.NoError(t, send(ingestPayload{EventType: EventRunFailed, Message: "runner run: --run-id must not be empty."}))

	got, err := svc.GetRun(ctx, testTenantID, run.RunID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusFailed, got.Status)
	require.Zero(t, got.BudgetSpentUsd)
}

// A half-reported budget is rejected at the door rather than half-written:
// TestValidateEventBudget proves the rule, this proves IngestEvent enforces
// it, and — the part that matters operationally — that a rejected event
// leaves the run untouched rather than failing it with no numbers.
func TestIngestEvent_RejectsAHalfReportedBudgetWithoutFailingTheRun(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	send := func(payload ingestPayload) error {
		body, sig, ts := signedIngestRequest(t, tp, run.RunID, payload)
		_, err := svc.IngestEvent(ctx, run.RunID, body, sig, ts)
		return err
	}

	spent := 3.0
	require.NoError(t, send(ingestPayload{EventType: EventRunStarted, Message: "starting"}))
	err = send(ingestPayload{EventType: EventRunFailed, Message: "died", BudgetSpentUsd: &spent})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	got, err := svc.GetRun(ctx, testTenantID, run.RunID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusRunning, got.Status)
	require.Zero(t, got.BudgetSpentUsd)
}

// recordFailureBudget is best-effort by design, and this is the case that
// makes that matter: a duplicate or stale run_failed arriving after the run
// is already terminal. The budget write conflicts and is only logged, and
// the numbers the run actually reported the first time must survive it.
func TestIngestEvent_StaleFailureDoesNotOverwriteTheReportedSpend(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	send := func(payload ingestPayload) error {
		body, sig, ts := signedIngestRequest(t, tp, run.RunID, payload)
		_, err := svc.IngestEvent(ctx, run.RunID, body, sig, ts)
		return err
	}

	spent, ceiling := 3.0, 8.0
	require.NoError(t, send(ingestPayload{EventType: EventRunStarted, Message: "starting"}))
	require.NoError(t, send(ingestPayload{
		EventType: EventRunFailed, Message: "comprehension produced no capabilities",
		BudgetSpentUsd: &spent, BudgetMaxUsd: &ceiling,
	}))

	staleSpent := 0.0
	err = send(ingestPayload{
		EventType: EventRunFailed, Message: "comprehension produced no capabilities",
		BudgetSpentUsd: &staleSpent, BudgetMaxUsd: &ceiling,
	})
	require.ErrorIs(t, err, apperr.ErrConflict)

	got, err := svc.GetRun(ctx, testTenantID, run.RunID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusFailed, got.Status)
	require.InDelta(t, 3.0, got.BudgetSpentUsd, 1e-9, "a stale duplicate must not rewrite what the run spent")
	require.Equal(t, "comprehension produced no capabilities", got.FailureReason)
}

// TestCancelRun_FromQueuedAndConflictWhenTerminal covers AC5 for
// cancellation specifically.
func TestCancelRun_FromQueuedAndConflictWhenTerminal(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	cancelled, err := svc.CancelRun(ctx, testTenantID, run.RunID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusCancelled, cancelled.Status)

	_, err = svc.CancelRun(ctx, testTenantID, run.RunID)
	require.ErrorIs(t, err, apperr.ErrConflict)
}

// TestListEventsSince_NoDuplicatesNoGaps covers the storage-replay half of
// AC4: events strictly after afterSeq, in order, none skipped, none
// repeated.
func TestListEventsSince_NoDuplicatesNoGaps(t *testing.T) {
	svc, c, tp := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID) // seq=1: run_enqueued
	require.NoError(t, err)

	body, sig, ts := signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: EventRunStarted, Message: "starting"})
	e2, err := svc.IngestEvent(ctx, run.RunID, body, sig, ts) // seq=2
	require.NoError(t, err)

	body, sig, ts = signedIngestRequest(t, tp, run.RunID, ingestPayload{EventType: "phase_update", Message: "intake"})
	e3, err := svc.IngestEvent(ctx, run.RunID, body, sig, ts) // seq=3
	require.NoError(t, err)

	all, err := svc.ListEventsSince(ctx, testTenantID, run.RunID, 0)
	require.NoError(t, err)
	require.Len(t, all, 3)
	require.Equal(t, []int64{1, 2, 3}, []int64{all[0].Seq, all[1].Seq, all[2].Seq})

	since1, err := svc.ListEventsSince(ctx, testTenantID, run.RunID, 1)
	require.NoError(t, err)
	require.Len(t, since1, 2)
	require.Equal(t, []int64{e2.Seq, e3.Seq}, []int64{since1[0].Seq, since1[1].Seq})

	sinceLast, err := svc.ListEventsSince(ctx, testTenantID, run.RunID, e3.Seq)
	require.NoError(t, err)
	require.Empty(t, sinceLast)
}

// ADR 0043: the runner resolves freshly proposed capability keys against the
// ones the project already uses, and reads them over the same per-run token
// the source snapshot uses. The endpoint must be no more reachable than that
// snapshot is: a queued run, a wrong token and a finished run all get nothing.
func TestCapabilityVocabularyIsRunnerOnlyAndScopedToTheRunsProject(t *testing.T) {
	snapshotter := &fakeSnapshotter{commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", archive: []byte("archive-bytes")}
	svc, c, _ := newTestService(t, WithSnapshotter(snapshotter))
	ctx := testCtx(t)
	projectID := uniqueID(t, "vocab-project")
	require.NoError(t, c.PutProject(ctx, db.Project{
		TenantID: testTenantID, ProjectID: projectID, RepoKind: "github_app", Repo: "acme/private",
		GitHubInstallationID: "installation-12", GitHubRepositoryID: 99, GitHubRef: "main",
	}))
	require.NoError(t, c.PutCapability(ctx, db.Capability{
		ProjectID: projectID, CapabilityKey: "api:auth:log-out", Name: "Log out", Surface: "api",
		EntryPoints: []string{"POST /api/auth/logout"},
	}))
	// A capability with no entry point can never match anything, but the
	// service must still hand it over rather than deciding for the runner.
	require.NoError(t, c.PutCapability(ctx, db.Capability{
		ProjectID: projectID, CapabilityKey: "api:jobs:run-nightly", Name: "Nightly", Surface: "background",
	}))

	// Another project's capabilities must never appear in this run's vocabulary.
	otherProject := uniqueID(t, "vocab-other")
	require.NoError(t, c.PutCapability(ctx, db.Capability{
		ProjectID: otherProject, CapabilityKey: "api:secret:view-secret", Name: "Other", Surface: "api",
		EntryPoints: []string{"GET /other"},
	}))

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	_, err = svc.CapabilityVocabulary(ctx, run.RunID, run.SourceAccessToken)
	require.ErrorIs(t, err, apperr.ErrUnauthorized, "a queued run must not read the project vocabulary")

	running, err := c.ClaimRun(ctx, run.ProjectID, run.EnqueuedAt, run.RunID)
	require.NoError(t, err)

	vocabulary, err := svc.CapabilityVocabulary(ctx, running.RunID, run.SourceAccessToken)
	require.NoError(t, err)
	keys := make([]string, 0, len(vocabulary))
	for _, entry := range vocabulary {
		keys = append(keys, entry.CapabilityKey)
		require.NotNil(t, entry.EntryPoints, "entry_points is never null on the wire")
	}
	require.ElementsMatch(t, []string{"api:auth:log-out", "api:jobs:run-nightly"}, keys)

	_, err = svc.CapabilityVocabulary(ctx, running.RunID, "wrong-token")
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
	_, err = svc.CapabilityVocabulary(ctx, running.RunID, "")
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
	_, err = svc.CapabilityVocabulary(ctx, "missing-run", run.SourceAccessToken)
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// --- Voiding: a result the platform withdraws without unmaking the run ---

// The reason is mandatory and is never defaulted. A void with no reason is
// indistinguishable from a run someone found inconvenient, and the value of
// the mechanism is that a reader can see why the number was disowned and
// disagree with it.
func TestVoidRun_RejectsAnAbsentOrOversizedReason(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	_, err = svc.CancelRun(ctx, testTenantID, run.RunID)
	require.NoError(t, err)

	_, err = svc.VoidRun(ctx, testTenantID, run.RunID, "")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	_, err = svc.VoidRun(ctx, testTenantID, run.RunID, "   \t\n  ")
	require.ErrorIs(t, err, apperr.ErrInvalidInput, "whitespace is not a reason")

	_, err = svc.VoidRun(ctx, testTenantID, run.RunID, strings.Repeat("x", maxVoidReasonLen+1))
	require.ErrorIs(t, err, apperr.ErrInvalidInput, "this field must not become a place to store a report")

	// The boundary itself is accepted, or the message would be lying about
	// where the limit is.
	voided, err := svc.VoidRun(ctx, testTenantID, run.RunID, strings.Repeat("x", maxVoidReasonLen))
	require.NoError(t, err)
	require.Len(t, voided.VoidedReason, maxVoidReasonLen)
}

// Voiding a run nobody's tenant owns must not disclose that it exists.
func TestVoidRun_UnknownRunIsNotFound(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := testCtx(t)

	_, err := svc.VoidRun(ctx, testTenantID, uniqueID(t, "run-missing"), "a reason")
	require.ErrorIs(t, err, apperr.ErrNotFound)

	_, err = svc.UnvoidRun(ctx, testTenantID, uniqueID(t, "run-missing"))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// The void lands on the run's own timeline, not only in a field. The timeline
// is what a reader scrolls to understand what happened to a run, and a result
// that silently stopped counting between two visits erodes trust in every
// other number on the page.
func TestVoidRun_RecordsTheReasonOnTheTimelineAndIsReversible(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	_, err = svc.CancelRun(ctx, testTenantID, run.RunID)
	require.NoError(t, err)

	const reason = "the browser could not decrypt the identity it was handed"
	voided, err := svc.VoidRun(ctx, testTenantID, run.RunID, reason)
	require.NoError(t, err)
	require.Equal(t, reason, voided.VoidedReason)
	require.NotEmpty(t, voided.VoidedAt)
	require.Equal(t, db.RunStatusCancelled, voided.Status, "voiding withdraws a claim; it does not rewrite what happened")

	events, err := svc.ListEventsSince(ctx, testTenantID, run.RunID, 0)
	require.NoError(t, err)
	require.True(t, hasEvent(events, EventRunVoided, reason),
		"the timeline must carry the void and its reason: %+v", events)

	restored, err := svc.UnvoidRun(ctx, testTenantID, run.RunID)
	require.NoError(t, err)
	require.Empty(t, restored.VoidedAt)
	require.Empty(t, restored.VoidedReason)

	events, err = svc.ListEventsSince(ctx, testTenantID, run.RunID, 0)
	require.NoError(t, err)
	require.True(t, hasEvent(events, EventRunUnvoided, ""),
		"restoring is as visible as voiding: %+v", events)

	_, err = svc.UnvoidRun(ctx, testTenantID, run.RunID)
	require.ErrorIs(t, err, apperr.ErrConflict, "a run that is not voided has nothing to restore")
}

// A run still queued or running has no result to disown, and voiding it would
// race the dispatcher writing one.
func TestVoidRun_UnfinishedRunConflicts(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := testCtx(t)
	projectID := uniqueID(t, "project")
	mustCreateProject(t, ctx, c, testTenantID, projectID)
	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	_, err = svc.VoidRun(ctx, testTenantID, run.RunID, "too early to judge")
	require.ErrorIs(t, err, apperr.ErrConflict)
}

func hasEvent(events []db.RunEvent, eventType, containing string) bool {
	for _, e := range events {
		if e.EventType == eventType && strings.Contains(e.Message, containing) {
			return true
		}
	}
	return false
}
