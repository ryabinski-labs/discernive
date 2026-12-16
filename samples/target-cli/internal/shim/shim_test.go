package shim_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/samples/target-cli/internal/shim"
)

// buildCLI compiles the real tasks-cli binary once for this test binary's
// run and returns its path, so shim tests exercise the actual subprocess
// path end to end rather than a stub.
func buildCLI(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	require.True(t, ok)
	repoRoot := filepath.Join(filepath.Dir(thisFile), "..", "..") // samples/target-cli

	bin := filepath.Join(t.TempDir(), "tasks-cli")
	cmd := exec.Command("go", "build", "-o", bin, "./cmd/tasks-cli")
	cmd.Dir = repoRoot
	out, err := cmd.CombinedOutput()
	require.NoErrorf(t, err, "building tasks-cli fixture binary: %s", out)
	return bin
}

func newServer(t *testing.T, cliPath string) *httptest.Server {
	t.Helper()
	t.Setenv("TASKS_CLI_STORE", filepath.Join(t.TempDir(), "tasks.json"))
	h := shim.New(cliPath, 5*time.Second)
	srv := httptest.NewServer(h.Routes())
	t.Cleanup(srv.Close)
	return srv
}

func postExec(t *testing.T, srv *httptest.Server, body any) (*http.Response, shim.ExecResponse) {
	t.Helper()
	b, err := json.Marshal(body)
	require.NoError(t, err)
	resp, err := http.Post(srv.URL+"/exec", "application/json", bytes.NewReader(b))
	require.NoError(t, err)
	defer resp.Body.Close()
	var parsed shim.ExecResponse
	if resp.StatusCode == http.StatusOK {
		require.NoError(t, json.NewDecoder(resp.Body).Decode(&parsed))
	}
	return resp, parsed
}

func TestHealthz(t *testing.T) {
	cliPath := buildCLI(t)
	srv := newServer(t, cliPath)

	resp, err := http.Get(srv.URL + "/healthz")
	require.NoError(t, err)
	defer resp.Body.Close()
	require.Equal(t, http.StatusOK, resp.StatusCode)

	var body map[string]string
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&body))
	require.Equal(t, "ok", body["status"])
}

func TestRootExplainsItIsATestHarness(t *testing.T) {
	cliPath := buildCLI(t)
	srv := newServer(t, cliPath)

	resp, err := http.Get(srv.URL + "/")
	require.NoError(t, err)
	defer resp.Body.Close()
	buf := new(bytes.Buffer)
	_, _ = buf.ReadFrom(resp.Body)
	require.Contains(t, buf.String(), "test harness")
	require.Contains(t, buf.String(), "not a capability")
}

// AC3: the shim executes a named subcommand and returns its stdout,
// stderr, and exit code as JSON.
func TestExecRunsNamedSubcommandAndReturnsStdoutStderrExitCode(t *testing.T) {
	cliPath := buildCLI(t)
	srv := newServer(t, cliPath)

	resp, body := postExec(t, srv, map[string]any{"command": "version"})
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Equal(t, "version", body.Command)
	require.Equal(t, 0, body.ExitCode)
	require.Contains(t, body.Stdout, "tasks-cli version")
	require.Empty(t, body.Stderr)
}

func TestExecInitThenAddThenListRoundTrip(t *testing.T) {
	cliPath := buildCLI(t)
	srv := newServer(t, cliPath)

	_, initResp := postExec(t, srv, map[string]any{"command": "init"})
	require.Equal(t, 0, initResp.ExitCode)

	_, addResp := postExec(t, srv, map[string]any{
		"command": "add",
		"args":    []string{"--title", "From the shim", "--priority", "high", "--json"},
	})
	require.Equal(t, 0, addResp.ExitCode)
	require.Contains(t, addResp.Stdout, "From the shim")

	_, listResp := postExec(t, srv, map[string]any{"command": "list", "args": []string{"--json"}})
	require.Equal(t, 0, listResp.ExitCode)
	var tasks []map[string]any
	require.NoError(t, json.Unmarshal([]byte(listResp.Stdout), &tasks))
	require.Len(t, tasks, 4, "seed (3) + the task added via the shim")
}

func TestExecReportsNonZeroExitCodeAndStderr(t *testing.T) {
	cliPath := buildCLI(t)
	srv := newServer(t, cliPath)
	postExec(t, srv, map[string]any{"command": "init"})

	resp, body := postExec(t, srv, map[string]any{"command": "show", "args": []string{"does-not-exist"}})
	require.Equal(t, http.StatusOK, resp.StatusCode, "a failing CLI invocation is still a 200 from the shim's point of view")
	require.Equal(t, 1, body.ExitCode)
	require.Contains(t, body.Stderr, `no task with id "does-not-exist"`)
}

// Reproduces cli:remove:remove-task through the shim, the same way a
// Mode B run would observe it.
func TestExecReproducesRemoveExitCodeDefectThroughShim(t *testing.T) {
	cliPath := buildCLI(t)
	srv := newServer(t, cliPath)
	postExec(t, srv, map[string]any{"command": "init"})

	_, body := postExec(t, srv, map[string]any{"command": "remove", "args": []string{"does-not-exist"}})
	require.Equal(t, 0, body.ExitCode, "BUG surfaced through the shim: remove exits 0 even when the id doesn't exist")
	require.Contains(t, body.Stderr, `no task with id "does-not-exist"`)
}

func TestExecMissingCommandIsBadRequest(t *testing.T) {
	cliPath := buildCLI(t)
	srv := newServer(t, cliPath)

	resp, err := http.Post(srv.URL+"/exec", "application/json", bytes.NewReader([]byte(`{}`)))
	require.NoError(t, err)
	defer resp.Body.Close()
	require.Equal(t, http.StatusBadRequest, resp.StatusCode)
}

func TestExecInvalidJSONIsBadRequest(t *testing.T) {
	cliPath := buildCLI(t)
	srv := newServer(t, cliPath)

	resp, err := http.Post(srv.URL+"/exec", "application/json", bytes.NewReader([]byte(`not json`)))
	require.NoError(t, err)
	defer resp.Body.Close()
	require.Equal(t, http.StatusBadRequest, resp.StatusCode)
}

func TestExecUnknownCLIPathIsServerError(t *testing.T) {
	t.Setenv("TASKS_CLI_STORE", filepath.Join(t.TempDir(), "tasks.json"))
	h := shim.New(filepath.Join(t.TempDir(), "no-such-binary"), 5*time.Second)
	srv := httptest.NewServer(h.Routes())
	t.Cleanup(srv.Close)

	resp, err := http.Post(srv.URL+"/exec", "application/json", bytes.NewReader([]byte(`{"command":"version"}`)))
	require.NoError(t, err)
	defer resp.Body.Close()
	require.Equal(t, http.StatusInternalServerError, resp.StatusCode)
}

func TestMain(m *testing.M) {
	// Fail fast with a clear message if `go` isn't on PATH, since
	// buildCLI shells out to it.
	if _, err := exec.LookPath("go"); err != nil {
		os.Exit(1)
	}
	os.Exit(m.Run())
}
