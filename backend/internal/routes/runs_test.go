package routes_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/auth"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
	"github.com/ryabinski-labs/discernive/backend/internal/runs"
	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// newRunsTestStack builds a full, real stack for the 5 run/event routes —
// DynamoDB Local-backed auth.Service and runs.Service, both wired into
// internal/routes exactly as cmd/api's run() does — plus a valid session
// bearer token and the HMAC secret internal event ingest is verified
// against. Skips (not fails) if DynamoDB Local isn't reachable, per
// docs/CONVENTIONS.md.
func newRunsTestStack(t *testing.T, opts ...runs.Option) (dbClient *db.Client, tenantID, sessionToken string, hmacSecret []byte) {
	t.Helper()
	return newRunsTestStackAs(t, uniqueTestEmail(t), opts...)
}

// newRunsTestStackAs is newRunsTestStack for a test that has to know which
// address the session belongs to — the agent-session withholding is keyed on
// exactly that, so a random address would leave nothing to configure it with.
func newRunsTestStackAs(t *testing.T, email string, opts ...runs.Option) (dbClient *db.Client, tenantID, sessionToken string, hmacSecret []byte) {
	t.Helper()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = defaultAuthTestEndpoint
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

	dbClient, err := db.NewClient(ctx, db.Config{
		TableName: dbtest.TableName(), Region: "us-east-1", Endpoint: endpoint,
		AccessKeyID: "local", SecretAccessKey: "local",
	})
	require.NoError(t, err)
	if err := dbClient.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, err)
	}

	tenantID = "runs-test-tenant-" + randHex(t)

	mailer := &capturingMailer{}
	authSvc := auth.NewService(dbClient, mailer, tenantID, "http://localhost:21587")
	routes.Configure(authSvc)

	hmacSecret = []byte("runs-test-hmac-secret-" + randHex(t))
	tp := transport.NewHMACHTTP(hmacSecret)
	runSvc := runs.NewService(
		repository.NewRunRepository(dbClient),
		repository.NewEventRepository(dbClient),
		repository.NewProjectRepository(dbClient),
		repository.NewCapabilityRepository(dbClient),
		repository.NewRunCapabilityResultRepository(dbClient),
		repository.NewFindingRepository(dbClient),
		tp,
		opts...,
	)
	routes.ConfigureRuns(runSvc)

	t.Cleanup(func() {
		routes.Configure(nil)
		routes.ConfigureRuns(nil)
	})

	// Obtain a real session token via the auth service directly (the HTTP
	// magic-link/verify flow itself is covered by auth_test.go — here it's
	// just test setup for the runs endpoints under test).
	require.NoError(t, authSvc.RequestMagicLink(context.Background(), email))
	token := mailer.lastToken(t)
	_, sessionToken, err = authSvc.VerifyMagicLink(context.Background(), token)
	require.NoError(t, err)

	return dbClient, tenantID, sessionToken, hmacSecret
}

type sourceSnapshotter struct{ archive []byte }

func (s sourceSnapshotter) ResolveCommit(_ context.Context, _ string, _ int64, _ string) (string, error) {
	return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", nil
}

func (s sourceSnapshotter) OpenArchive(_ context.Context, _ string, _ int64, _ string) (io.ReadCloser, error) {
	return io.NopCloser(bytes.NewReader(s.archive)), nil
}

func randHex(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	_, err := rand.Read(b)
	require.NoError(t, err)
	return hex.EncodeToString(b)
}

func createTestProject(t *testing.T, dbClient *db.Client, tenantID string) string {
	t.Helper()
	projectID := "proj-" + randHex(t)
	require.NoError(t, dbClient.PutProject(context.Background(), db.Project{
		TenantID: tenantID, ProjectID: projectID, Repo: "https://example.test/repo",
	}))
	return projectID
}

type runResponse struct {
	RunID         string `json:"run_id"`
	Status        string `json:"status"`
	FailureReason string `json:"failure_reason"`
}

func createRunHTTP(t *testing.T, client *http.Client, baseURL, sessionToken, projectID string) runResponse {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, baseURL+"/projects/"+projectID+"/runs", nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+sessionToken)
	resp, err := client.Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	require.Equal(t, http.StatusCreated, resp.StatusCode, "create run: %s", body)
	var run runResponse
	require.NoError(t, json.Unmarshal(body, &run))
	return run
}

func getRunHTTP(t *testing.T, client *http.Client, baseURL, sessionToken, runID string) (runResponse, int) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, baseURL+"/runs/"+runID, nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+sessionToken)
	resp, err := client.Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	var run runResponse
	_ = json.Unmarshal(body, &run)
	return run, resp.StatusCode
}

// postSignedEvent posts a well-formed, correctly signed internal event —
// exactly what the runner sidecar sends — and requires it to succeed.
func postSignedEvent(t *testing.T, client *http.Client, baseURL string, tp transport.Transport, runID, eventType, message string) {
	t.Helper()
	resp := postEventEnvelope(t, client, baseURL, tp, runID, eventType, message, true)
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	require.Equal(t, http.StatusCreated, resp.StatusCode, "postSignedEvent: %s", body)
}

func postEventEnvelope(t *testing.T, client *http.Client, baseURL string, tp transport.Transport, runID, eventType, message string, sign bool) *http.Response {
	t.Helper()
	payload, err := json.Marshal(map[string]string{"event_type": eventType, "message": message})
	require.NoError(t, err)

	env := transport.Envelope{
		Version:  transport.Version,
		RunID:    "RUN#" + runID,
		IssuedAt: time.Now().Unix(),
		Nonce:    "nonce-" + randHex(t),
		Payload:  payload,
	}
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	req, err := http.NewRequest(http.MethodPost, baseURL+"/internal/runs/"+runID+"/events", bytes.NewReader(envJSON))
	require.NoError(t, err)
	if sign {
		sig, ts, err := tp.Sign(context.Background(), env)
		require.NoError(t, err)
		req.Header.Set(transport.HeaderSignature, sig)
		req.Header.Set(transport.HeaderTimestamp, ts)
	}
	resp, err := client.Do(req)
	require.NoError(t, err)
	return resp
}

// --- SSE frame reading ---

type sseFrame struct {
	id      string
	event   string
	data    string
	comment bool
}

// newSSEReader streams frames from an *open* SSE response body onto a
// channel as they arrive, so a test can assert delivery latency with a
// real deadline (time.After) rather than a fixed sleep. stop closes the
// body and stops the reader goroutine.
func newSSEReader(body io.ReadCloser) (frames <-chan sseFrame, stop func()) {
	out := make(chan sseFrame, 64)
	doneCh := make(chan struct{})
	var stopOnce sync.Once

	go func() {
		defer close(out)
		scanner := bufio.NewScanner(body)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		var cur sseFrame
		flush := func() {
			if cur.event != "" || cur.data != "" || cur.comment {
				select {
				case out <- cur:
				case <-doneCh:
				}
			}
			cur = sseFrame{}
		}
		for scanner.Scan() {
			select {
			case <-doneCh:
				return
			default:
			}
			line := scanner.Text()
			switch {
			case line == "":
				flush()
			case strings.HasPrefix(line, ":"):
				cur.comment = true
			case strings.HasPrefix(line, "id: "):
				cur.id = strings.TrimPrefix(line, "id: ")
			case strings.HasPrefix(line, "event: "):
				cur.event = strings.TrimPrefix(line, "event: ")
			case strings.HasPrefix(line, "data: "):
				cur.data = strings.TrimPrefix(line, "data: ")
			}
		}
	}()

	stop = func() {
		stopOnce.Do(func() {
			close(doneCh)
			_ = body.Close()
		})
	}
	return out, stop
}

// waitForFrame blocks until a frame matching pred arrives or timeout
// elapses — a real wall-clock deadline via time.After, never a fixed sleep.
func waitForFrame(t *testing.T, frames <-chan sseFrame, timeout time.Duration, pred func(sseFrame) bool) sseFrame {
	t.Helper()
	deadline := time.After(timeout)
	for {
		select {
		case f, ok := <-frames:
			if !ok {
				t.Fatalf("SSE stream closed before a matching frame arrived")
			}
			if pred(f) {
				return f
			}
		case <-deadline:
			t.Fatalf("timed out after %s waiting for a matching SSE frame", timeout)
		}
	}
}

func openSSE(t *testing.T, client *http.Client, baseURL, sessionToken, runID string, lastEventID string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, baseURL+"/runs/"+runID+"/events", nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+sessionToken)
	if lastEventID != "" {
		req.Header.Set("Last-Event-ID", lastEventID)
	}
	resp, err := client.Do(req)
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Equal(t, "text/event-stream", resp.Header.Get("Content-Type"))
	return resp
}

func TestRunsHTTP_OpenSourceRequiresRunTokenAndStreamsOnlyForRunningGitHubRun(t *testing.T) {
	archive := []byte("compressed-archive")
	dbClient, tenantID, sessionToken, _ := newRunsTestStack(t, runs.WithSnapshotter(sourceSnapshotter{archive: archive}))
	projectID := "github-project-" + randHex(t)
	require.NoError(t, dbClient.PutProject(context.Background(), db.Project{
		TenantID: tenantID, ProjectID: projectID, RepoKind: "github_app", Repo: "acme/private",
		GitHubInstallationID: "installation-12", GitHubRepositoryID: 99, GitHubRef: "main",
	}))

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()
	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)
	stored, err := dbClient.GetRunByID(context.Background(), run.RunID)
	require.NoError(t, err)

	request := func(token string) *http.Response {
		req, err := http.NewRequest(http.MethodGet, srv.URL+"/internal/runs/"+run.RunID+"/source", nil)
		require.NoError(t, err)
		if token != "" {
			req.Header.Set("Authorization", token)
		}
		resp, err := client.Do(req)
		require.NoError(t, err)
		return resp
	}

	missing := request("")
	require.Equal(t, http.StatusUnauthorized, missing.StatusCode)
	require.NoError(t, missing.Body.Close())

	queued := request("Bearer " + stored.SourceAccessToken)
	require.Equal(t, http.StatusUnauthorized, queued.StatusCode)
	require.NoError(t, queued.Body.Close())

	_, err = dbClient.ClaimRun(context.Background(), stored.ProjectID, stored.EnqueuedAt, stored.RunID)
	require.NoError(t, err)
	valid := request("Bearer " + stored.SourceAccessToken)
	body, err := io.ReadAll(valid.Body)
	require.NoError(t, err)
	require.NoError(t, valid.Body.Close())
	require.Equal(t, http.StatusOK, valid.StatusCode)
	require.Equal(t, "application/gzip", valid.Header.Get("Content-Type"))
	require.Equal(t, "no-store", valid.Header.Get("Cache-Control"))
	require.Equal(t, "nosniff", valid.Header.Get("X-Content-Type-Options"))
	require.Equal(t, archive, body)
}

// --- AC1: unsigned/badly-signed internal ingest, at the real HTTP layer ---

func TestRunsHTTP_IngestEventUnauthorizedPersistsNothing(t *testing.T) {
	dbClient, tenantID, sessionToken, hmacSecret := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)
	tp := transport.NewHMACHTTP(hmacSecret)

	// (a) No signature headers at all.
	resp := postEventEnvelope(t, client, srv.URL, tp, run.RunID, "run_started", "hi", false)
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	require.Equal(t, http.StatusUnauthorized, resp.StatusCode, "unsigned request: %s", body)

	// (b) Present but corrupted signature.
	env := transport.Envelope{
		Version: transport.Version, RunID: "RUN#" + run.RunID, IssuedAt: time.Now().Unix(),
		Nonce: "nonce-" + randHex(t), Payload: json.RawMessage(`{"event_type":"run_started","message":"hi"}`),
	}
	sig, ts, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	badSig := []byte(sig)
	badSig[0] ^= 1
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	req, err := http.NewRequest(http.MethodPost, srv.URL+"/internal/runs/"+run.RunID+"/events", bytes.NewReader(envJSON))
	require.NoError(t, err)
	req.Header.Set(transport.HeaderSignature, string(badSig))
	req.Header.Set(transport.HeaderTimestamp, ts)
	resp2, err := client.Do(req)
	require.NoError(t, err)
	body2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	require.Equal(t, http.StatusUnauthorized, resp2.StatusCode, "badly signed request: %s", body2)

	// Neither attempt transitioned the run or persisted an event: status
	// is still "queued" (a successful run_started would have flipped it to
	// "running"), and the only event on the stream is the synthetic
	// run_enqueued one from EnqueueRun.
	got, status := getRunHTTP(t, client, srv.URL, sessionToken, run.RunID)
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, db.RunStatusQueued, got.Status)

	sseResp := openSSE(t, client, srv.URL, sessionToken, run.RunID, "")
	defer func() { _ = sseResp.Body.Close() }()
	frames, stop := newSSEReader(sseResp.Body)
	defer stop()
	f := waitForFrame(t, frames, 2*time.Second, func(f sseFrame) bool { return !f.comment })
	require.Equal(t, runs.EventRunEnqueued, f.event)
	select {
	case extra := <-frames:
		if !extra.comment {
			t.Fatalf("unexpected persisted event beyond run_enqueued: %+v", extra)
		}
	case <-time.After(300 * time.Millisecond):
	}
}

// --- AC2: a live event appears on an open SSE stream within 1 second ---

func TestRunsHTTP_SSE_LiveEventArrivesWithinOneSecond(t *testing.T) {
	dbClient, tenantID, sessionToken, hmacSecret := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()
	tp := transport.NewHMACHTTP(hmacSecret)

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)

	resp := openSSE(t, client, srv.URL, sessionToken, run.RunID, "")
	defer func() { _ = resp.Body.Close() }()
	frames, stop := newSSEReader(resp.Body)
	defer stop()

	// Drain the initial replay (the synthetic run_enqueued event).
	waitForFrame(t, frames, 2*time.Second, func(f sseFrame) bool { return f.event == runs.EventRunEnqueued })

	// Post a signed event from a second, independent client — simulating
	// the runner sidecar — and require it to appear on the open stream
	// within 1 second of wall-clock time.
	go postSignedEvent(t, srv.Client(), srv.URL, tp, run.RunID, "run_started", "Run has started.")

	f := waitForFrame(t, frames, 1*time.Second, func(f sseFrame) bool { return f.event == "run_started" })
	require.NotEmpty(t, f.event)
	require.NotEmpty(t, f.id)

	var payload struct {
		Message string `json:"message"`
	}
	require.NoError(t, json.Unmarshal([]byte(f.data), &payload))
	require.NotEmpty(t, payload.Message, "AC2: SSE data must carry a non-empty human-readable message")
}

// --- AC3: heartbeat comment at least every 15s ---

// TestRunsHTTP_SSE_HeartbeatFiresPeriodically shrinks
// routes.HeartbeatInterval for the duration of this test so it proves the
// heartbeat mechanism fires on a real, short period without every test run
// paying a real 15s wait. Production behavior (the 15s default) is
// unchanged — see HeartbeatInterval's doc comment.
func TestRunsHTTP_SSE_HeartbeatFiresPeriodically(t *testing.T) {
	dbClient, tenantID, sessionToken, _ := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	prev := routes.HeartbeatInterval
	routes.HeartbeatInterval = 150 * time.Millisecond
	t.Cleanup(func() { routes.HeartbeatInterval = prev })

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)

	resp := openSSE(t, client, srv.URL, sessionToken, run.RunID, "")
	defer func() { _ = resp.Body.Close() }()
	frames, stop := newSSEReader(resp.Body)
	defer stop()

	waitForFrame(t, frames, 2*time.Second, func(f sseFrame) bool { return f.event == runs.EventRunEnqueued })

	// With no further events posted, the only frames possible are
	// heartbeat comments — require at least two, proving periodicity
	// rather than a single fluke frame.
	start := time.Now()
	waitForFrame(t, frames, time.Second, func(f sseFrame) bool { return f.comment })
	waitForFrame(t, frames, time.Second, func(f sseFrame) bool { return f.comment })
	require.WithinDuration(t, time.Now(), start, time.Second, "two heartbeats must arrive well within the shrunk interval's slack")
}

// TestRunsHTTP_SSE_DeliversEventIngestedByAnotherReplica writes an event
// straight to storage, bypassing this process's Hub entirely — which is
// exactly what an event ingested by the *other* API replica looks like from
// here. Production runs two replicas (infra/kubernetes/production/api.yml),
// so without the durable poll in handleRunEvents such an event never
// reaches a connected client and the live-run view sits on its first frame
// while heartbeats keep the connection looking healthy.
func TestRunsHTTP_SSE_DeliversEventIngestedByAnotherReplica(t *testing.T) {
	dbClient, tenantID, sessionToken, _ := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	prev := routes.StorePollInterval
	routes.StorePollInterval = 50 * time.Millisecond
	t.Cleanup(func() { routes.StorePollInterval = prev })

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)

	resp := openSSE(t, client, srv.URL, sessionToken, run.RunID, "")
	defer func() { _ = resp.Body.Close() }()
	frames, stop := newSSEReader(resp.Body)
	defer stop()

	waitForFrame(t, frames, 2*time.Second, func(f sseFrame) bool { return f.event == runs.EventRunEnqueued })

	require.NoError(t, dbClient.PutRunEvent(context.Background(), db.RunEvent{
		RunID:     run.RunID,
		Seq:       2,
		Phase:     "comprehension",
		EventType: "phase_started",
		Message:   "Reading the repository to build a Capability Map.",
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
	}))

	f := waitForFrame(t, frames, 2*time.Second, func(f sseFrame) bool { return f.event == "phase_started" })
	require.Equal(t, "2", f.id)

	// And it is sent exactly once — the poll's watermark must not redeliver
	// what it has already written.
	select {
	case dup := <-frames:
		require.NotEqual(t, "phase_started", dup.event, "a polled event must never be delivered twice")
	case <-time.After(300 * time.Millisecond):
	}
}

// --- AC4: reconnect with Last-Event-ID replays with no dup / no gap ---

func TestRunsHTTP_SSE_ReconnectWithLastEventIDNoDuplicatesNoGaps(t *testing.T) {
	dbClient, tenantID, sessionToken, hmacSecret := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()
	tp := transport.NewHMACHTTP(hmacSecret)

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)

	// First connection: observe run_enqueued (seq=1), then run_started (seq=2).
	resp1 := openSSE(t, client, srv.URL, sessionToken, run.RunID, "")
	defer func() { _ = resp1.Body.Close() }()
	frames1, stop1 := newSSEReader(resp1.Body)

	f1 := waitForFrame(t, frames1, 2*time.Second, func(f sseFrame) bool { return f.event == runs.EventRunEnqueued })
	require.Equal(t, "1", f1.id)

	postSignedEvent(t, client, srv.URL, tp, run.RunID, "run_started", "starting")
	f2 := waitForFrame(t, frames1, 1*time.Second, func(f sseFrame) bool { return f.event == "run_started" })
	require.Equal(t, "2", f2.id)

	// Disconnect.
	stop1()

	// While disconnected, a third event is ingested (seq=3) that this
	// connection never saw.
	postSignedEvent(t, client, srv.URL, tp, run.RunID, "phase_update", "intake phase")

	// Reconnect with Last-Event-ID = 2 (the last id this client actually
	// received) — it must replay starting at seq=3, nothing earlier, and
	// nothing missing.
	resp2 := openSSE(t, client, srv.URL, sessionToken, run.RunID, "2")
	defer func() { _ = resp2.Body.Close() }()
	frames2, stop2 := newSSEReader(resp2.Body)
	defer stop2()

	f3 := waitForFrame(t, frames2, 2*time.Second, func(f sseFrame) bool { return !f.comment })
	require.Equal(t, "3", f3.id, "reconnect must resume exactly after Last-Event-ID, with no gap")
	require.Equal(t, "phase_update", f3.event)

	// No duplicate of seq 1 or 2 must ever arrive on the reconnected stream.
	select {
	case dup := <-frames2:
		if !dup.comment {
			t.Fatalf("unexpected extra frame after reconnect replay (duplicate?): %+v", dup)
		}
	case <-time.After(300 * time.Millisecond):
	}
}

// --- AC5 at the HTTP layer: invalid transitions return 409 ---

func TestRunsHTTP_CancelTwiceConflicts(t *testing.T) {
	dbClient, tenantID, sessionToken, _ := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)

	cancel := func() int {
		req, err := http.NewRequest(http.MethodPost, srv.URL+"/runs/"+run.RunID+"/cancel", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+sessionToken)
		resp, err := client.Do(req)
		require.NoError(t, err)
		defer func() { _ = resp.Body.Close() }()
		return resp.StatusCode
	}

	require.Equal(t, http.StatusOK, cancel())
	require.Equal(t, http.StatusConflict, cancel())
}

// --- A run pointed at this platform must not be able to start another one ---

// The tenant is single, so a magic-link run signs in as a full member of the
// real tenant and "start a run" is an ordinary capability of the product it is
// testing. Nothing stopped it from starting itself, recursively, each round
// claiming a runner pod.
//
// The test creates the run *before* naming the session an agent, so the 403s
// that follow are the withholding and not some unrelated refusal — the same
// session, the same project, allowed a moment earlier.
func TestRunsHTTP_AgentSessionMayNotStartOrCancelRuns(t *testing.T) {
	email := uniqueTestEmail(t)
	dbClient, tenantID, sessionToken, _ := newRunsTestStackAs(t, email)
	projectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)

	// Upper-cased on the way in: an operator types the address by hand into a
	// manifest, and a casing difference must not silently disarm the guard.
	routes.ConfigureAgentEmails([]string{strings.ToUpper(email)})
	t.Cleanup(func() { routes.ConfigureAgentEmails(nil) })

	post := func(path string) (int, string) {
		req, err := http.NewRequest(http.MethodPost, srv.URL+path, nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+sessionToken)
		resp, err := client.Do(req)
		require.NoError(t, err)
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(body)
	}

	status, body := post("/projects/" + projectID + "/runs")
	require.Equal(t, http.StatusForbidden, status, "starting a run: %s", body)
	require.Contains(t, body, "A run may not start runs",
		"the reason has to name the policy, or the run files a finding that the endpoint is broken")

	status, body = post("/runs/" + run.RunID + "/cancel")
	require.Equal(t, http.StatusForbidden, status, "cancelling a run: %s", body)

	// Reads stay open. A run that cannot read the product it was pointed at
	// measures nothing, and reads are what its findings are made of — the
	// withholding is scoped to writes (see agent_session_test.go).
	_, readStatus := getRunHTTP(t, client, srv.URL, sessionToken, run.RunID)
	require.Equal(t, http.StatusOK, readStatus)
}

// An address nobody named must keep working, or the guard would take the
// platform down for every ordinary operator rather than only refusing runs.
func TestRunsHTTP_OrdinarySessionStillControlsRunsWhileAnAgentIsConfigured(t *testing.T) {
	dbClient, tenantID, sessionToken, _ := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	routes.ConfigureAgentEmails([]string{"someone-else@example.com"})
	t.Cleanup(func() { routes.ConfigureAgentEmails(nil) })

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	run := createRunHTTP(t, srv.Client(), srv.URL, sessionToken, projectID)
	require.NotEmpty(t, run.RunID)
}

func TestRunsHTTP_IngestInvalidTransitionConflicts(t *testing.T) {
	dbClient, tenantID, sessionToken, hmacSecret := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()
	tp := transport.NewHMACHTTP(hmacSecret)

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)

	// queued -> completed directly, skipping running: invalid.
	resp := postEventEnvelope(t, client, srv.URL, tp, run.RunID, "run_completed", "done", true)
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	require.Equal(t, http.StatusConflict, resp.StatusCode, "%s", body)
}

// TestRunsHTTP_IngestEvent_RunFailedReachesTerminalFailedWithReason covers
// this task's AC4: `runner run`'s new run_failed emission
// (runner/src/cli/commands/run-command.ts's reportRunFailed) posts exactly
// this envelope shape — event_type "run_failed", a human-readable message
// naming what went wrong — to the same POST /internal/runs/{id}/events
// endpoint every other pipeline event goes through. `db.FailRun`/
// `RunRepository.Fail` (internal/runs.Service.applyTransition's
// RunStatusFailed case) are reachable in production only through this
// path, so this test drives it at the real HTTP layer — signed envelope in,
// terminal run out — rather than only at internal/runs.Service's Go API
// (see TestIngestEvent_RunFailedRecordsFailureReason in service_test.go for
// that narrower, non-HTTP coverage).
func TestRunsHTTP_IngestEvent_RunFailedReachesTerminalFailedWithReason(t *testing.T) {
	dbClient, tenantID, sessionToken, hmacSecret := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()
	tp := transport.NewHMACHTTP(hmacSecret)

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)

	// A dispatcher always claims a run (queued->running, via a run_started
	// event) before the runner subprocess it execs can ever emit anything —
	// see backend/internal/dispatch.Dispatcher.Tick and
	// runner/src/cli/commands/run-command.ts's doc comment. FailRun's own
	// conditional transition requires "running", matching that reality.
	postSignedEvent(t, client, srv.URL, tp, run.RunID, "run_started", "starting")

	const reason = "runner run: --project \"/tmp/does-not-exist\" does not exist or is not readable."
	resp := postEventEnvelope(t, client, srv.URL, tp, run.RunID, "run_failed", reason, true)
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	require.Equal(t, http.StatusCreated, resp.StatusCode, "%s", body)

	got, status := getRunHTTP(t, client, srv.URL, sessionToken, run.RunID)
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, db.RunStatusFailed, got.Status)
	require.Equal(t, reason, got.FailureReason)

	// The event itself is on the run's timeline too, not just the status
	// transition — GET /runs/{id}/events must show *why* it failed, not
	// only *that* it did.
	sseResp := openSSE(t, client, srv.URL, sessionToken, run.RunID, "")
	defer func() { _ = sseResp.Body.Close() }()
	frames, stop := newSSEReader(sseResp.Body)
	defer stop()
	f := waitForFrame(t, frames, 2*time.Second, func(f sseFrame) bool { return f.event == "run_failed" })
	var frameData struct {
		Message string `json:"message"`
	}
	require.NoError(t, json.Unmarshal([]byte(f.data), &frameData))
	require.Equal(t, reason, frameData.Message)
}

// --- POST /internal/runs/{id}/results — same envelope/headers as /events ---

// minimalResultsPayload builds the exact wire shape POST
// /internal/runs/{id}/results accepts: one capability, one clean
// (0-finding) dimension result, one scored finding — everything
// finding.schema.json/capability_map.schema.json/dimension_result.schema.json
// require, built as a bare map (not a Go model type) so this test speaks
// only the wire contract, the same way a real runner payload would arrive.
func minimalResultsPayload(runID, capKey string) map[string]any {
	return map[string]any{
		"run_id": runID,
		"status": "completed",
		"capability_map": map[string]any{"capabilities": []map[string]any{
			{
				"capability_key": capKey, "name": capKey, "surface": "web", "criticality": "high",
				"entry_points":      []string{"GET /" + capKey},
				"intended_behavior": "does the thing", "acceptance_criteria": []string{"it happens"},
				"provenance": "auto", "provenance_actor": "system",
			},
		}},
		"dimension_results": []map[string]any{
			{"capability_key": capKey, "dimension": "functional", "score": 0, "confidence": "tested", "rationale": "ok"},
		},
		"findings": []map[string]any{
			{
				"capability_key": capKey, "dimension": "functional", "finding_type": "test-finding",
				"severity": "high", "title": "a defect", "user_impact": "impact",
				"location":           map[string]any{"kind": "route", "value": "/" + capKey},
				"expected_behavior":  "expected",
				"observed_behavior":  "observed",
				"evidence":           []map[string]any{{"kind": "log", "ref": "evidence/1.log"}},
				"recommendation":     map[string]any{"summary": "fix it", "location": "/" + capKey},
				"source":             "reproduced",
				"confidence":         "tested",
				"reproduction_steps": []string{"do it"},
			},
		},
		"unconfirmed_observations": []map[string]any{},
		"run_mode":                 "replay",
	}
}

// postResultsEnvelope posts payload to POST /internal/runs/{id}/results,
// optionally signed (sign=false omits both X-Tp-Signature/X-Tp-Timestamp
// entirely, mirroring postEventEnvelope's shape for /events).
func postResultsEnvelope(t *testing.T, client *http.Client, baseURL string, tp transport.Transport, runID string, payload any, sign bool) *http.Response {
	t.Helper()
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)

	env := transport.Envelope{
		Version:  transport.Version,
		RunID:    "RUN#" + runID,
		IssuedAt: time.Now().Unix(),
		Nonce:    "nonce-" + randHex(t),
		Payload:  payloadJSON,
	}
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	req, err := http.NewRequest(http.MethodPost, baseURL+"/internal/runs/"+runID+"/results", bytes.NewReader(envJSON))
	require.NoError(t, err)
	if sign {
		sig, ts, err := tp.Sign(context.Background(), env)
		require.NoError(t, err)
		req.Header.Set(transport.HeaderSignature, sig)
		req.Header.Set(transport.HeaderTimestamp, ts)
	}
	resp, err := client.Do(req)
	require.NoError(t, err)
	return resp
}

// TestRunsHTTP_IngestResultsUnauthorizedPersistsNothing mirrors
// TestRunsHTTP_IngestEventUnauthorizedPersistsNothing for
// POST /internal/runs/{id}/results: a missing signature, a malformed
// envelope, and a mutated/tampered signature each return 401 and persist
// nothing — no capability, no finding, no dimension result, and the run's
// status never moves (it was driven to "running" before any of these
// attempts, so "still running" proves a rejected /results call doesn't
// even reach "completed").
func TestRunsHTTP_IngestResultsUnauthorizedPersistsNothing(t *testing.T) {
	dbClient, tenantID, sessionToken, hmacSecret := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()
	tp := transport.NewHMACHTTP(hmacSecret)

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)
	postSignedEvent(t, client, srv.URL, tp, run.RunID, "run_started", "starting")

	payload := minimalResultsPayload(run.RunID, "cap-http-unauthorized")

	// (a) No signature headers at all.
	resp := postResultsEnvelope(t, client, srv.URL, tp, run.RunID, payload, false)
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	require.Equal(t, http.StatusUnauthorized, resp.StatusCode, "unsigned request: %s", body)

	// (b) Malformed envelope: not even valid JSON.
	req, err := http.NewRequest(http.MethodPost, srv.URL+"/internal/runs/"+run.RunID+"/results", bytes.NewReader([]byte("{not valid json")))
	require.NoError(t, err)
	req.Header.Set(transport.HeaderSignature, "irrelevant-because-envelope-parse-fails-first")
	req.Header.Set(transport.HeaderTimestamp, "1700000000")
	respMalformed, err := client.Do(req)
	require.NoError(t, err)
	bodyMalformed, _ := io.ReadAll(respMalformed.Body)
	_ = respMalformed.Body.Close()
	require.Equal(t, http.StatusUnauthorized, respMalformed.StatusCode, "malformed envelope: %s", bodyMalformed)

	// (c) Present but corrupted signature.
	payloadJSON, err := json.Marshal(payload)
	require.NoError(t, err)
	env := transport.Envelope{
		Version: transport.Version, RunID: "RUN#" + run.RunID, IssuedAt: time.Now().Unix(),
		Nonce: "nonce-" + randHex(t), Payload: payloadJSON,
	}
	sig, ts, err := tp.Sign(context.Background(), env)
	require.NoError(t, err)
	badSig := []byte(sig)
	badSig[0] ^= 1
	envJSON, err := json.Marshal(env)
	require.NoError(t, err)

	req3, err := http.NewRequest(http.MethodPost, srv.URL+"/internal/runs/"+run.RunID+"/results", bytes.NewReader(envJSON))
	require.NoError(t, err)
	req3.Header.Set(transport.HeaderSignature, string(badSig))
	req3.Header.Set(transport.HeaderTimestamp, ts)
	resp3, err := client.Do(req3)
	require.NoError(t, err)
	body3, _ := io.ReadAll(resp3.Body)
	_ = resp3.Body.Close()
	require.Equal(t, http.StatusUnauthorized, resp3.StatusCode, "badly signed request: %s", body3)

	// Nothing persisted, and the run never reached "completed".
	got, status := getRunHTTP(t, client, srv.URL, sessionToken, run.RunID)
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, db.RunStatusRunning, got.Status)

	ctx := context.Background()
	caps, err := repository.NewCapabilityRepository(dbClient).List(ctx, projectID)
	require.NoError(t, err)
	require.Empty(t, caps, "no capability may be persisted by a rejected /results call")

	findings, err := repository.NewFindingRepository(dbClient).List(ctx, projectID)
	require.NoError(t, err)
	require.Empty(t, findings, "no finding may be persisted by a rejected /results call")

	dims, err := repository.NewRunCapabilityResultRepository(dbClient).ListDimensionResults(ctx, run.RunID)
	require.NoError(t, err)
	require.Empty(t, dims, "no dimension result may be persisted by a rejected /results call")
}

// TestRunsHTTP_IngestResultsValidPersistsFindingsAndDimensionResults covers
// the happy path at the real HTTP layer: a validly-signed envelope returns
// 2xx, and every capability/finding/dimension-result in the payload is
// readable back through FindingRepository/CapabilityRepository/
// RunCapabilityResultRepository — the same repositories
// internal/reports.Service reads a report from.
func TestRunsHTTP_IngestResultsValidPersistsFindingsAndDimensionResults(t *testing.T) {
	dbClient, tenantID, sessionToken, hmacSecret := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()
	tp := transport.NewHMACHTTP(hmacSecret)

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)
	postSignedEvent(t, client, srv.URL, tp, run.RunID, "run_started", "starting")

	capKey := "cap-http-valid"
	payload := minimalResultsPayload(run.RunID, capKey)

	resp := postResultsEnvelope(t, client, srv.URL, tp, run.RunID, payload, true)
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	require.True(t, resp.StatusCode >= 200 && resp.StatusCode < 300, "valid results envelope must return 2xx: got %d: %s", resp.StatusCode, body)

	got, status := getRunHTTP(t, client, srv.URL, sessionToken, run.RunID)
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, db.RunStatusCompleted, got.Status)

	// Completion is an observation after validated results, not a second
	// state transition. It must be retained on the timeline.
	postSignedEvent(t, client, srv.URL, tp, run.RunID, "run_completed", "completed with validated results")
	sseResp := openSSE(t, client, srv.URL, sessionToken, run.RunID, "")
	defer func() { _ = sseResp.Body.Close() }()
	frames, stop := newSSEReader(sseResp.Body)
	defer stop()
	terminal := waitForFrame(t, frames, 2*time.Second, func(f sseFrame) bool { return f.event == "run_completed" })
	require.NotEmpty(t, terminal.id)

	ctx := context.Background()
	caps, err := repository.NewCapabilityRepository(dbClient).List(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, caps, 1)
	require.Equal(t, capKey, caps[0].CapabilityKey)

	findings, err := repository.NewFindingRepository(dbClient).List(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, findings, 1, "the one scored finding in the payload must be persisted via FindingRepository.Put")
	require.Equal(t, capKey, findings[0].CapabilityKey)

	dims, err := repository.NewRunCapabilityResultRepository(dbClient).ListDimensionResults(ctx, run.RunID)
	require.NoError(t, err)
	require.Len(t, dims, 1, "the one dimension result in the payload must be persisted via the capability-result repository")
	require.Equal(t, capKey, dims[0].CapabilityKey)
	require.Len(t, dims[0].FindingFingerprints, 1, "the scored finding's fingerprint must be attached to its dimension result")
	snapshotCaps, err := repository.NewRunCapabilityResultRepository(dbClient).ListCapabilitySnapshots(ctx, run.RunID)
	require.NoError(t, err)
	require.Len(t, snapshotCaps, 1)
	require.Equal(t, capKey, snapshotCaps[0].CapabilityKey)
}

// --- GET /projects/{id}/runs — the dashboard's per-project run history ---

func TestRunsHTTP_ListRuns(t *testing.T) {
	dbClient, tenantID, sessionToken, _ := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)
	otherProjectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	runA := createRunHTTP(t, client, srv.URL, sessionToken, projectID)
	runB := createRunHTTP(t, client, srv.URL, sessionToken, projectID)
	_ = createRunHTTP(t, client, srv.URL, sessionToken, otherProjectID)

	req, err := http.NewRequest(http.MethodGet, srv.URL+"/projects/"+projectID+"/runs", nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+sessionToken)
	resp, err := client.Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	require.Equal(t, http.StatusOK, resp.StatusCode, "list runs: %s", body)

	var list []runResponse
	require.NoError(t, json.Unmarshal(body, &list))
	require.Len(t, list, 2, "only projectID's own runs, never otherProjectID's")
	gotIDs := []string{list[0].RunID, list[1].RunID}
	require.ElementsMatch(t, []string{runA.RunID, runB.RunID}, gotIDs)
}

func TestRunsHTTP_ListRunsUnknownProjectNotFound(t *testing.T) {
	_, _, sessionToken, _ := newRunsTestStack(t)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	req, err := http.NewRequest(http.MethodGet, srv.URL+"/projects/does-not-exist/runs", nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+sessionToken)
	resp, err := client.Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusNotFound, resp.StatusCode)
}

// ADR 0043: GET /internal/runs/{id}/capability-vocabulary is runner-only, on
// the same per-run token the source endpoint takes, and returns nothing but
// keys and entry points.
func TestRunsHTTP_CapabilityVocabularyRequiresRunTokenAndReturnsOnlyKeysAndEntryPoints(t *testing.T) {
	dbClient, tenantID, sessionToken, _ := newRunsTestStack(t, runs.WithSnapshotter(sourceSnapshotter{archive: []byte("a")}))
	projectID := "vocab-project-" + randHex(t)
	require.NoError(t, dbClient.PutProject(context.Background(), db.Project{
		TenantID: tenantID, ProjectID: projectID, RepoKind: "github_app", Repo: "acme/private",
		GitHubInstallationID: "installation-12", GitHubRepositoryID: 99, GitHubRef: "main",
	}))
	require.NoError(t, dbClient.PutCapability(context.Background(), db.Capability{
		ProjectID: projectID, CapabilityKey: "api:auth:log-out", Name: "Log out", Surface: "api",
		Criticality: "critical", IntendedBehavior: "ends the session", EntryPoints: []string{"POST /api/auth/logout"},
	}))

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()
	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)
	stored, err := dbClient.GetRunByID(context.Background(), run.RunID)
	require.NoError(t, err)

	request := func(token string) *http.Response {
		req, err := http.NewRequest(http.MethodGet, srv.URL+"/internal/runs/"+run.RunID+"/capability-vocabulary", nil)
		require.NoError(t, err)
		if token != "" {
			req.Header.Set("Authorization", token)
		}
		resp, err := client.Do(req)
		require.NoError(t, err)
		return resp
	}

	missing := request("")
	require.Equal(t, http.StatusUnauthorized, missing.StatusCode)
	require.NoError(t, missing.Body.Close())

	// A session token is not a runner token: the browser must not reach this.
	wrong := request("Bearer " + sessionToken)
	require.Equal(t, http.StatusUnauthorized, wrong.StatusCode)
	require.NoError(t, wrong.Body.Close())

	queued := request("Bearer " + stored.SourceAccessToken)
	require.Equal(t, http.StatusUnauthorized, queued.StatusCode, "a queued run must not read the vocabulary")
	require.NoError(t, queued.Body.Close())

	_, err = dbClient.ClaimRun(context.Background(), stored.ProjectID, stored.EnqueuedAt, stored.RunID)
	require.NoError(t, err)

	valid := request("Bearer " + stored.SourceAccessToken)
	body, err := io.ReadAll(valid.Body)
	require.NoError(t, err)
	require.NoError(t, valid.Body.Close())
	require.Equal(t, http.StatusOK, valid.StatusCode)

	var payload struct {
		Capabilities []map[string]any `json:"capabilities"`
	}
	require.NoError(t, json.Unmarshal(body, &payload))
	require.Len(t, payload.Capabilities, 1)
	// Exactly two fields: a payload carrying names, criticality or provenance
	// would be a second, undeclared route by which project state reaches a run.
	require.ElementsMatch(t, []string{"capability_key", "entry_points"}, keysOf(payload.Capabilities[0]))
	require.Equal(t, "api:auth:log-out", payload.Capabilities[0]["capability_key"])
}

func keysOf(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

// --- POST /runs/{id}/void and /unvoid ---

// Voiding is the platform withdrawing a published claim about a customer's
// product. The HTTP surface has to carry the reason through to storage, refuse
// a void with none, and refuse one on a run that has not finished — a 200 with
// nothing recorded would leave the F standing while everyone believed it had
// been retracted.
func TestRunsHTTP_VoidCarriesTheReasonAndUnvoidRestoresTheRun(t *testing.T) {
	dbClient, tenantID, sessionToken, _ := newRunsTestStack(t)
	projectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)

	post := func(path, body string) (int, string) {
		var reader io.Reader
		if body != "" {
			reader = strings.NewReader(body)
		}
		req, err := http.NewRequest(http.MethodPost, srv.URL+path, reader)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+sessionToken)
		resp, err := client.Do(req)
		require.NoError(t, err)
		defer func() { _ = resp.Body.Close() }()
		payload, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(payload)
	}

	const reason = "the identity hand-off dropped the wrapping key, so every capability recorded the target crashing"

	status, body := post("/runs/"+run.RunID+"/void", `{"reason":"`+reason+`"}`)
	require.Equal(t, http.StatusConflict, status, "an unfinished run has no result to disown: %s", body)

	status, body = post("/runs/"+run.RunID+"/cancel", "")
	require.Equal(t, http.StatusOK, status, "cancel: %s", body)

	status, body = post("/runs/"+run.RunID+"/void", `{"reason":""}`)
	require.Equal(t, http.StatusBadRequest, status, "a void with no reason is indistinguishable from a hidden one: %s", body)

	status, body = post("/runs/"+run.RunID+"/void", `{"reason":`)
	require.Equal(t, http.StatusBadRequest, status, "malformed body: %s", body)

	status, body = post("/runs/"+run.RunID+"/void", `{"reason":"`+reason+`"}`)
	require.Equal(t, http.StatusOK, status, "void: %s", body)
	require.Contains(t, body, "wrapping key", "the response has to carry back what was recorded")

	stored, code := getRunHTTP(t, client, srv.URL, sessionToken, run.RunID)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, db.RunStatusCancelled, stored.Status,
		"the run's status is a fact about the run, not about whether we trust its number")

	status, body = post("/runs/"+run.RunID+"/unvoid", "")
	require.Equal(t, http.StatusOK, status, "unvoid: %s", body)
	require.NotContains(t, body, "wrapping key", "restoring must clear the reason, not blank it")

	status, body = post("/runs/"+run.RunID+"/unvoid", "")
	require.Equal(t, http.StatusConflict, status, "there is nothing to restore twice: %s", body)
}

// Voiding changes what every dashboard and report says about a product, which
// makes it exactly the kind of judgement that must be attributable to a person
// rather than to an agent acting on their behalf. A run that could void its own
// result could erase a finding it did not like.
func TestRunsHTTP_AgentSessionMayNotVoidRuns(t *testing.T) {
	email := uniqueTestEmail(t)
	dbClient, tenantID, sessionToken, _ := newRunsTestStackAs(t, email)
	projectID := createTestProject(t, dbClient, tenantID)

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	client := srv.Client()

	run := createRunHTTP(t, client, srv.URL, sessionToken, projectID)

	routes.ConfigureAgentEmails([]string{email})
	t.Cleanup(func() { routes.ConfigureAgentEmails(nil) })

	post := func(path string) (int, string) {
		req, err := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader(`{"reason":"because I said so"}`))
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+sessionToken)
		resp, err := client.Do(req)
		require.NoError(t, err)
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(body)
	}

	status, body := post("/runs/" + run.RunID + "/void")
	require.Equal(t, http.StatusForbidden, status, "voiding: %s", body)
	require.Contains(t, body, "A run may not void runs",
		"the reason has to name the policy, or the run files a finding that the endpoint is broken")

	status, body = post("/runs/" + run.RunID + "/unvoid")
	require.Equal(t, http.StatusForbidden, status, "unvoiding: %s", body)
}
