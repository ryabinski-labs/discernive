// Package shim implements the Mode B HTTP test harness for tasks-cli.
//
// IMPORTANT: this is a test harness, not a capability of the CLI under
// test. Mode B (docs/PRD.md §5) addresses every target by an HTTP
// base_url; a CLI has no listening port of its own, so this shim exists
// solely to give the runner something to point a base_url at. It shells
// out to the real tasks-cli binary and reports back exactly what that
// process did — it implements none of the CLI's own behavior itself, and
// samples/ground-truth/target-cli.json intentionally does not list its
// endpoints as capabilities. See samples/target-cli/README.md.
package shim

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os/exec"
	"time"
)

// ExecRequest is the shim's POST /exec request body: the tasks-cli
// subcommand to run plus any flags/positional args to pass after it.
// E.g. {"command":"list","args":["--json"]} runs `tasks-cli list --json`.
type ExecRequest struct {
	Command string   `json:"command"`
	Args    []string `json:"args,omitempty"`
}

// ExecResponse is the shim's response: the invocation echoed back plus
// exactly what the tasks-cli subprocess produced.
type ExecResponse struct {
	Command  string   `json:"command"`
	Args     []string `json:"args"`
	ExitCode int      `json:"exit_code"`
	Stdout   string   `json:"stdout"`
	Stderr   string   `json:"stderr"`
}

// Handler serves the shim's HTTP routes.
type Handler struct {
	// CLIPath is the path to the compiled tasks-cli binary this shim
	// invokes as a subprocess.
	CLIPath string
	// Timeout bounds how long a single subprocess invocation may run
	// before the shim kills it and reports a failure.
	Timeout time.Duration
}

// New builds a Handler. A non-positive timeout defaults to 10s.
func New(cliPath string, timeout time.Duration) *Handler {
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	return &Handler{CLIPath: cliPath, Timeout: timeout}
}

// Routes returns the shim's http.Handler.
func (h *Handler) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", h.handleHealthz)
	mux.HandleFunc("POST /exec", h.handleExec)
	mux.HandleFunc("GET /{$}", h.handleRoot)
	return mux
}

func (h *Handler) handleHealthz(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (h *Handler) handleRoot(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	fmt.Fprintln(w, "target-cli-shim — a Mode B HTTP test harness, not a capability of tasks-cli.")
	fmt.Fprintln(w, "It exists only so the runner can address the CLI by base_url. See README.md.")
	fmt.Fprintln(w)
	fmt.Fprintln(w, "GET  /healthz   liveness probe -> {\"status\":\"ok\"}")
	fmt.Fprintln(w, `POST /exec      {"command":"list","args":["--json"]}`)
	fmt.Fprintln(w, `                -> {"command","args","exit_code","stdout","stderr"}`)
}

func (h *Handler) handleExec(w http.ResponseWriter, r *http.Request) {
	if r.Body == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "request body is required"})
		return
	}
	defer r.Body.Close()

	var req ExecRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body: " + err.Error()})
		return
	}
	if req.Command == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "\"command\" is required, e.g. \"list\""})
		return
	}
	if req.Args == nil {
		req.Args = []string{}
	}

	ctx, cancel := context.WithTimeout(r.Context(), h.Timeout)
	defer cancel()

	fullArgs := append([]string{req.Command}, req.Args...)
	cmd := exec.CommandContext(ctx, h.CLIPath, fullArgs...)
	// cmd.Env is left nil, so the subprocess inherits the shim's own
	// environment as-is — in particular TASKS_CLI_STORE, which the
	// Dockerfile pins to a fixed path so tasks-cli's state persists
	// across successive /exec calls within one container's lifetime,
	// the same way a real terminal session would.
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	resp := ExecResponse{Command: req.Command, Args: req.Args, Stdout: "", Stderr: ""}
	runErr := cmd.Run()
	resp.Stdout = stdout.String()
	resp.Stderr = stderr.String()

	var exitErr *exec.ExitError
	switch {
	case runErr == nil:
		resp.ExitCode = 0
	case errors.As(runErr, &exitErr):
		// The CLI ran and exited non-zero (or was killed by the
		// timeout's context cancellation) — that is a normal, reportable
		// outcome, not a shim failure.
		resp.ExitCode = exitErr.ExitCode()
	default:
		// The subprocess never started (bad binary path, permissions,
		// ...) — that IS a shim-level failure.
		writeJSON(w, http.StatusInternalServerError, map[string]string{
			"error": "failed to execute tasks-cli: " + runErr.Error(),
		})
		return
	}

	writeJSON(w, http.StatusOK, resp)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
