package routes

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/auth"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/runs"
	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// HeartbeatInterval bounds how long an SSE client ever waits without
// hearing from the server (AC3: at least every 15s). It is well under
// common intermediary idle-connection timeouts (typically 30-60s), so an
// unattended live-run stream never gets silently dropped by a proxy.
//
// A package var rather than a const so runs_test.go can shrink it for
// TestRunsHTTP_SSE_HeartbeatWithinInterval — proving the heartbeat
// mechanism actually fires periodically without making every test run
// wait out a real 15s interval. Never override this outside a test.
var HeartbeatInterval = 15 * time.Second

// StorePollInterval is how often an open SSE stream re-reads durable
// storage for events it has not sent yet, independently of the in-process
// Hub.
//
// The Hub only fans out events ingested by *this* replica
// (internal/runs/hub.go, ADR 0006). Production runs two API replicas, so a
// client streaming from replica A never sees a single event the runner
// posted to replica B: the connection stays open, the heartbeat keeps
// arriving, and the live-run view sits on "Run was enqueued" while
// reporting the run as healthy — the exact "must never look stalled"
// failure UX-1 exists to prevent, made worse by looking alive. Polling the
// run's own event log closes that gap without introducing the shared
// Redis fan-out PRD §8.2 eventually wants: reads are already indexed by
// run, the `lastSeq` watermark makes them idempotent, and the Hub still
// delivers same-replica events immediately, so this only ever covers the
// cross-replica case.
//
// A package var, like HeartbeatInterval, so tests can shrink it.
var StorePollInterval = 2 * time.Second

// runsService is the runs.Service every handler in this file calls into.
// ConfigureRuns sets it once at process startup — see cmd/api/main.go —
// mirroring auth.go's authService (this package's established pattern for
// wiring a feature file to its service without threading it through
// Register's fixed http.HandlerFunc signature).
var runsService *runs.Service

// ConfigureRuns wires this file's handlers to a concrete runs.Service.
func ConfigureRuns(svc *runs.Service) {
	runsService = svc
}

var errRunsNotConfigured = errors.New("routes: runs.ConfigureRuns was never called")

func init() {
	Register(http.MethodPost, "/projects/{id}/runs", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleCreateRun)(w, r)
	})
	Register(http.MethodGet, "/projects/{id}/runs", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleListRuns)(w, r)
	})
	Register(http.MethodGet, "/runs/{id}", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleGetRun)(w, r)
	})
	Register(http.MethodGet, "/runs/{id}/events", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleRunEvents)(w, r)
	})
	Register(http.MethodPost, "/runs/{id}/cancel", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleCancelRun)(w, r)
	})
	Register(http.MethodPost, "/runs/{id}/void", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleVoidRun)(w, r)
	})
	Register(http.MethodPost, "/runs/{id}/unvoid", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleUnvoidRun)(w, r)
	})
	// Not session-guarded: the runner sidecar, not a browser, calls this —
	// it authenticates via the signed envelope (internal/transport), which
	// runs.Service.IngestEvent verifies before touching storage (AC1).
	Register(http.MethodPost, "/internal/runs/{id}/events", handleIngestEvent)
	// Same authentication story as /events — the signed envelope is the
	// only guard, verified inside runs.Service.IngestResults before
	// anything is persisted.
	Register(http.MethodPost, "/internal/runs/{id}/results", handleIngestResults)
	Register(http.MethodGet, "/internal/runs/{id}/source", handleOpenSource)
	Register(http.MethodGet, "/internal/runs/{id}/capability-vocabulary", handleCapabilityVocabulary)
}

// handleOpenSource is a runner-only archive endpoint. It accepts only the
// opaque, per-run bearer token created when the commit was pinned; it never
// returns GitHub credentials or a reusable repository URL.
func handleOpenSource(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}
	const bearer = "Bearer "
	authorization := r.Header.Get("Authorization")
	if !strings.HasPrefix(authorization, bearer) {
		WriteError(w, fmt.Errorf("routes: handleOpenSource: %w", apperr.ErrUnauthorized))
		return
	}
	archive, err := runsService.OpenSource(r.Context(), r.PathValue("id"), strings.TrimPrefix(authorization, bearer))
	if err != nil {
		WriteError(w, err)
		return
	}
	defer func() { _ = archive.Close() }()
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = io.Copy(w, archive)
}

// currentTenant returns the tenant id of the session-authenticated caller.
// Only ever called from within requireSession-wrapped handlers, so a
// missing user in context means requireSession itself was bypassed — a
// wiring bug, reported the same way every other handler in this package
// reports one, not a panic.
func currentTenant(w http.ResponseWriter, r *http.Request) (string, bool) {
	user, ok := auth.UserFromContext(r.Context())
	if !ok {
		WriteError(w, fmt.Errorf("routes: %w", errAuthNotConfigured))
		return "", false
	}
	return user.TenantID, true
}

// handleCreateRun implements POST /projects/{id}/runs: enqueues a new run
// for the project (queued status, visible on GSI2's run queue).
func handleCreateRun(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "start runs") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	run, err := runsService.EnqueueRun(r.Context(), tenantID, r.PathValue("id"))
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, run)
}

// handleListRuns implements GET /projects/{id}/runs: the dashboard's
// per-project run history, oldest-enqueued first.
func handleListRuns(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	list, err := runsService.ListRuns(r.Context(), tenantID, r.PathValue("id"))
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

// handleGetRun implements GET /runs/{id}.
func handleGetRun(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	run, err := runsService.GetRun(r.Context(), tenantID, r.PathValue("id"))
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, run)
}

// handleCancelRun implements POST /runs/{id}/cancel. A run already in a
// terminal state (completed/failed/cancelled) reports apperr.ErrConflict,
// mapped to HTTP 409 by WriteError (AC5).
func handleCancelRun(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "cancel runs") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	run, err := runsService.CancelRun(r.Context(), tenantID, r.PathValue("id"))
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, run)
}

// voidRunRequest is the body of POST /runs/{id}/void.
type voidRunRequest struct {
	Reason string `json:"reason"`
}

// handleVoidRun implements POST /runs/{id}/void: mark a finished run as not a
// measurement of the product. A run that has not finished reports
// apperr.ErrConflict, mapped to HTTP 409.
//
// Guarded the same way cancelling is. Voiding changes what every dashboard and
// report says about a product, which makes it exactly the kind of judgement
// that must be attributable to a person rather than to an agent acting on
// their behalf.
func handleVoidRun(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "void runs") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	var body voidRunRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		WriteError(w, invalidInput("decoding request body"))
		return
	}

	run, err := runsService.VoidRun(r.Context(), tenantID, r.PathValue("id"), body.Reason)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, run)
}

// handleUnvoidRun implements POST /runs/{id}/unvoid.
func handleUnvoidRun(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "void runs") {
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	run, err := runsService.UnvoidRun(r.Context(), tenantID, r.PathValue("id"))
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, run)
}

// sseEventData is the JSON body of every SSE "data:" line this handler
// writes. Encoding the whole event as one JSON value (rather than writing
// e.Message directly after "data:") means an embedded newline in Message
// comes out JSON-escaped ("\n"), never as a literal line break — SSE
// requires every physical line of a "data:" field to carry its own
// "data:" prefix, so a raw multi-line message would otherwise silently
// corrupt the frame.
type sseEventData struct {
	Seq       int64  `json:"seq"`
	EventType string `json:"event_type"`
	Phase     string `json:"phase,omitempty"`
	Message   string `json:"message"`
	Timestamp string `json:"timestamp"`
}

// handleRunEvents implements GET /runs/{id}/events: an SSE stream of a
// run's timeline. It subscribes to live events *before* querying storage
// for the replay window, so nothing published between those two steps is
// lost (AC4's "no gaps"); a lastSeq watermark then drops anything the live
// channel redelivers that the replay already sent (AC4's "no duplicates").
func handleRunEvents(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}
	runID := r.PathValue("id")

	// Confirms the run exists and belongs to this tenant while a normal
	// error response (404/...) is still possible — once headers are
	// written below, WriteError can no longer set a status code.
	if _, err := runsService.GetRun(r.Context(), tenantID, runID); err != nil {
		WriteError(w, err)
		return
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		WriteError(w, fmt.Errorf("routes: handleRunEvents: streaming unsupported by this ResponseWriter"))
		return
	}

	// Subscribe before replaying stored events (see doc comment above).
	ch, unsubscribe := runsService.Subscribe(runID)
	defer unsubscribe()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no") // disable nginx response buffering, if fronted by one
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprint(w, "retry: 2000\n\n")
	flusher.Flush()

	lastSeq := parseLastEventID(r)

	stored, err := runsService.ListEventsSince(r.Context(), tenantID, runID, lastSeq)
	if err != nil {
		// Headers are already sent; nothing left to do but end the stream.
		return
	}
	for _, e := range stored {
		writeSSEEvent(w, e)
		lastSeq = e.Seq
	}
	flusher.Flush()

	heartbeat := time.NewTicker(HeartbeatInterval)
	defer heartbeat.Stop()
	storePoll := time.NewTicker(StorePollInterval)
	defer storePoll.Stop()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case <-heartbeat.C:
			_, _ = fmt.Fprint(w, ": heartbeat\n\n")
			flusher.Flush()
		case <-storePoll.C:
			// Catches events ingested by another replica, which never
			// reach this connection's Hub subscription (see
			// StorePollInterval). The same lastSeq watermark the replay
			// above advances makes this a no-op for anything the live
			// channel already delivered, so no event is ever sent twice.
			fresh, err := runsService.ListEventsSince(ctx, tenantID, runID, lastSeq)
			if err != nil {
				// Headers are long since sent; a transient read failure
				// must not tear down a stream the Hub may still serve.
				continue
			}
			if len(fresh) == 0 {
				continue
			}
			for _, e := range fresh {
				writeSSEEvent(w, e)
				lastSeq = e.Seq
			}
			flusher.Flush()
		case e, open := <-ch:
			if !open {
				return
			}
			if e.Seq <= lastSeq {
				continue // already sent during replay
			}
			writeSSEEvent(w, e)
			lastSeq = e.Seq
			flusher.Flush()
		}
	}
}

// writeSSEEvent writes one event as a complete SSE frame: an "id:" line
// (what the client echoes back as Last-Event-ID on reconnect), a named
// "event:" line (AC2), and a single-line JSON "data:" field carrying the
// human-readable message (AC2).
func writeSSEEvent(w io.Writer, e db.RunEvent) {
	data, err := json.Marshal(sseEventData{
		Seq:       e.Seq,
		EventType: e.EventType,
		Phase:     e.Phase,
		Message:   e.Message,
		Timestamp: e.Timestamp,
	})
	if err != nil {
		return // e's fields are all plain strings/ints; Marshal cannot fail here
	}
	_, _ = fmt.Fprintf(w, "id: %d\n", e.Seq)
	_, _ = fmt.Fprintf(w, "event: %s\n", e.EventType)
	_, _ = fmt.Fprintf(w, "data: %s\n\n", data)
}

// parseLastEventID reads the replay watermark for a reconnecting SSE
// client: the standard "Last-Event-ID" header (set automatically by
// EventSource on reconnect), falling back to a "lastEventId" query
// parameter for a manual/curl client that can't set custom headers on the
// very first request. Missing or unparseable returns 0 (replay everything).
func parseLastEventID(r *http.Request) int64 {
	raw := r.Header.Get("Last-Event-ID")
	if raw == "" {
		raw = r.URL.Query().Get("lastEventId")
	}
	if raw == "" {
		return 0
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return 0
	}
	return n
}

// handleCapabilityVocabulary implements GET
// /internal/runs/{id}/capability-vocabulary: the keys this run's project
// already uses, for the runner to resolve freshly proposed capability keys
// against (ADR 0043). Runner-only, on the same per-run bearer token
// handleOpenSource accepts; it returns keys and entry points and nothing else.
func handleCapabilityVocabulary(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}
	const bearer = "Bearer "
	authorization := r.Header.Get("Authorization")
	if !strings.HasPrefix(authorization, bearer) {
		WriteError(w, fmt.Errorf("routes: handleCapabilityVocabulary: %w", apperr.ErrUnauthorized))
		return
	}
	vocabulary, err := runsService.CapabilityVocabulary(r.Context(), r.PathValue("id"), strings.TrimPrefix(authorization, bearer))
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"capabilities": vocabulary})
}

// handleIngestEvent implements POST /internal/runs/{id}/events: the
// HMAC-verified channel the runner sidecar posts events to (PRD §8.2).
// Not session-guarded — see this file's init(). All authentication and
// payload validation happens inside runs.Service.IngestEvent; this handler
// only extracts the transport headers and body and maps the result.
func handleIngestEvent(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}

	signature := r.Header.Get(transport.HeaderSignature)
	timestamp := r.Header.Get(transport.HeaderTimestamp)

	body, err := io.ReadAll(r.Body)
	if err != nil {
		WriteError(w, fmt.Errorf("routes: handleIngestEvent: reading body: %w", apperr.ErrInvalidInput))
		return
	}

	event, err := runsService.IngestEvent(r.Context(), r.PathValue("id"), body, signature, timestamp)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, event)
}

// handleIngestResults implements POST /internal/runs/{id}/results: the
// HMAC-verified channel the runner posts its final hand-off payload to
// (task: "run path end to end"). Uses the exact same envelope verifier,
// headers and envelope shape as handleIngestEvent above — see
// runs.Service.IngestResults for the persistence + scoring it drives.
func handleIngestResults(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}

	signature := r.Header.Get(transport.HeaderSignature)
	timestamp := r.Header.Get(transport.HeaderTimestamp)

	body, err := io.ReadAll(r.Body)
	if err != nil {
		WriteError(w, fmt.Errorf("routes: handleIngestResults: reading body: %w", apperr.ErrInvalidInput))
		return
	}

	run, err := runsService.IngestResults(r.Context(), r.PathValue("id"), body, signature, timestamp)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, run)
}
