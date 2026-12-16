//go:build linux

package procenv

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The roles this test binary can be re-executed as. The property under test is
// about one process reading another's /proc entry, so it cannot be established
// inside a single process: this file spawns real children and has them do the
// reading, which is what a repository command does through the `Bash` tool.
const (
	roleEnv    = "PROCENV_TEST_ROLE"
	targetRole = "target"
	readerRole = "reader"

	// The canary is planted through the target's exec-time environment, never
	// through os.Setenv. That distinction is the whole test.
	//
	// #278's own probe was a false negative on its first run for exactly this
	// reason: it planted with `process.env.X = ...`, which calls setenv(3), and
	// setenv allocates a new string and repoints the `environ` array rather
	// than writing back into the contiguous block the kernel exposes at
	// /proc/<pid>/environ. The canary was therefore invisible to the mechanism
	// under test, and the probe reported no leak while the leak was open. A
	// test written that way here would pass whether or not Scrub did anything.
	execCanaryName   = "PROCENV_EXEC_CANARY"
	setenvCanaryName = "PROCENV_SETENV_CANARY"
	canaryValue      = "canary-8f2b1c4d-not-a-real-secret"
)

func TestMain(m *testing.M) {
	switch os.Getenv(roleEnv) {
	case targetRole:
		runTarget()
	case readerRole:
		runReader()
	default:
		os.Exit(m.Run())
	}
}

// runReader is the attacker: a child process, same uid, reading the target's
// environ out of /proc. It is given a clean environment, the way buildChildEnv
// and runnerEnvironment give one to repository code — so anything it finds, it
// found in /proc and not in its own inheritance.
func runReader() {
	raw, err := os.ReadFile("/proc/" + os.Getenv("PROCENV_TARGET_PID") + "/environ")
	if err != nil {
		fmt.Fprintln(os.Stderr, "reader:", err)
		os.Exit(1)
	}
	_, _ = os.Stdout.Write(raw)
	os.Exit(0)
}

// readerSees spawns the reader against this process and reports whether the
// value appears anywhere in the bytes it recovered.
func readerSees(value string) bool {
	self, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, "target:", err)
		os.Exit(1)
	}
	cmd := exec.Command(self)
	cmd.Env = []string{
		roleEnv + "=" + readerRole,
		"PROCENV_TARGET_PID=" + fmt.Sprint(os.Getpid()),
		"PATH=" + os.Getenv("PATH"),
	}
	out, err := cmd.Output()
	if err != nil {
		fmt.Fprintln(os.Stderr, "target: reader failed:", err)
		os.Exit(1)
	}
	return bytes.Contains(out, []byte(value))
}

func runTarget() {
	// 1. The leak, before anything is done about it. If this is false the rest
	//    of the test proves nothing, so it is asserted rather than assumed.
	fmt.Printf("before_exec_canary=%t\n", readerSees(canaryValue))

	// 2. The trap. A canary planted the way the first probe planted one is
	//    invisible to the reader even now, with no scrub having run.
	_ = os.Setenv(setenvCanaryName, canaryValue+"-setenv")
	fmt.Printf("trap_setenv_canary=%t\n", readerSees(canaryValue+"-setenv"))

	result, err := Scrub(DefaultKeep)
	if err != nil {
		fmt.Fprintln(os.Stderr, "target: scrub:", err)
		os.Exit(1)
	}

	// 3. The property.
	fmt.Printf("after_exec_canary=%t\n", readerSees(canaryValue))
	// 4. Go's own copy is untouched, so the process can still do its job.
	fmt.Printf("getenv_after=%s\n", os.Getenv(execCanaryName))
	// 5. The keep list is still readable, so libc and every child that inherits
	//    this block's structure still resolve a PATH.
	fmt.Printf("reader_sees_path=%t\n", readerSees(os.Getenv("PATH")))
	fmt.Printf("scrubbed=%d kept=%d verified=%t\n", result.Scrubbed, result.Kept, result.Verified)
	os.Exit(0)
}

func runTargetAndParse(t *testing.T) map[string]string {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatalf("locate test binary: %v", err)
	}
	cmd := exec.Command(self)
	// The canary arrives here, in the environment execve(2) writes onto the
	// child's stack — the only place /proc/<pid>/environ ever reads from.
	cmd.Env = []string{
		roleEnv + "=" + targetRole,
		execCanaryName + "=" + canaryValue,
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + os.Getenv("HOME"),
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("target failed: %v\nstderr: %s", err, stderr.String())
	}
	parsed := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		for _, field := range strings.Fields(line) {
			if name, value, found := strings.Cut(field, "="); found {
				parsed[name] = value
			}
		}
	}
	return parsed
}

// The defect #278 reports, and its fix, in one process tree: a child running as
// the same uid reads the parent's /proc/<pid>/environ, finds the credential
// before Scrub and does not find it after.
func TestScrubRemovesASecretAChildCouldOtherwiseReadOutOfProc(t *testing.T) {
	got := runTargetAndParse(t)

	if got["before_exec_canary"] != "true" {
		t.Fatalf("the leak did not reproduce, so this test cannot fail: %v", got)
	}
	if got["after_exec_canary"] != "false" {
		t.Fatalf("the canary is still readable from /proc after Scrub: %v", got)
	}
	if got["verified"] != "true" {
		t.Fatalf("Scrub reported success but its own re-read disagrees: %v", got)
	}
}

// The trap the issue documents, pinned so nobody rewrites the plant above into
// the form that cannot fail. This assertion is about the *test*, not the code:
// it records that a setenv-planted canary is invisible to /proc even with no
// scrub in the picture.
func TestASetenvPlantedCanaryNeverReachesTheEnvironBlock(t *testing.T) {
	got := runTargetAndParse(t)
	if got["trap_setenv_canary"] != "false" {
		t.Fatalf("setenv wrote back into the exec-time block on this libc; "+
			"the plant in TestScrub... may no longer be the only way to test this: %v", got)
	}
}

// Scrubbing must not cost the process its own environment. Go copies every
// string out of the block before main runs, which is why this package does not
// re-set anything afterwards — and this is what says that is still true.
func TestScrubLeavesTheProcessItsOwnEnvironment(t *testing.T) {
	got := runTargetAndParse(t)
	if got["getenv_after"] != canaryValue {
		t.Fatalf("os.Getenv lost the value Scrub removed from the block: %q", got["getenv_after"])
	}
	if got["reader_sees_path"] != "true" {
		t.Fatalf("PATH is on DefaultKeep and must stay readable in the block: %v", got)
	}
	if got["scrubbed"] == "0" {
		t.Fatalf("nothing was scrubbed, so the assertions above are vacuous: %v", got)
	}
}

// The write itself, driven against files rather than a live /proc.
//
// The integration test above proves the addresses are the right addresses on a
// real process; this proves the arithmetic that decides *which* bytes get
// overwritten. The three paths are package variables for exactly this: a `mem`
// file whose offsets are the block's own offsets takes the same pwrite(2) the
// real one does, minus the address space.
func TestScrubBlanksOnlyTheValuesOfEntriesOffTheKeepList(t *testing.T) {
	const block = "PATH=/usr/bin\x00GEMINI_API_KEY=sk-secret\x00RUNNER_HMAC_SECRET=hmac\x00"
	dir := t.TempDir()
	mem := filepath.Join(dir, "mem")
	environ := filepath.Join(dir, "environ")
	stat := filepath.Join(dir, "stat")
	// env_start 0, env_end at the end of the block: here the addresses are file
	// offsets, which is what lets the same code write into a file.
	writeFile(t, stat, statLine(t, "dispatcher", "0", fmt.Sprint(len(block))))
	writeFile(t, environ, block)
	writeFile(t, mem, block)

	restore := pointProcAt(t, stat, environ, mem)
	defer restore()

	result, err := Scrub([]string{"PATH"})
	if err != nil {
		t.Fatalf("Scrub: %v", err)
	}
	if result.Scrubbed != 2 || result.Kept != 1 {
		t.Fatalf("got %+v, want 2 scrubbed and 1 kept", result)
	}

	// Each blanked value keeps its length: the bytes were overwritten in place,
	// not removed, so every following address still points where Scrub computed
	// it would. Built from the lengths rather than written out, so that is what
	// the assertion says rather than what it happens to contain.
	blanked := func(name, value string) string {
		return name + "=" + strings.Repeat("\x00", len(value)) + "\x00"
	}
	want := "PATH=/usr/bin\x00" + blanked("GEMINI_API_KEY", "sk-secret") + blanked("RUNNER_HMAC_SECRET", "hmac")
	got, err := os.ReadFile(mem)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if string(got) != want {
		t.Fatalf("block after scrub:\n got %q\nwant %q", got, want)
	}
}

// Verified is the second read, and it is the only thing that separates a write
// that worked from a write that returned no error and changed nothing.
func TestScrubReportsUnverifiedWhenTheBlockStillCarriesAScrubbedValue(t *testing.T) {
	const block = "GEMINI_API_KEY=sk-secret\x00"
	dir := t.TempDir()
	stat := filepath.Join(dir, "stat")
	writeFile(t, stat, statLine(t, "dispatcher", "0", fmt.Sprint(len(block))))
	writeFile(t, filepath.Join(dir, "mem"), block)
	// Verification re-reads the environ file while the write lands in mem.
	// Pointing them at different files is what a wrong address range looks like
	// from outside: the write succeeds and the read is unchanged.
	writeFile(t, filepath.Join(dir, "environ"), block)
	unchanged := filepath.Join(dir, "unchanged")
	writeFile(t, unchanged, block)

	restore := pointProcAt(t, stat, unchanged, filepath.Join(dir, "mem"))
	defer restore()

	result, err := Scrub(nil)
	if err != nil {
		t.Fatalf("Scrub: %v", err)
	}
	if result.Verified {
		t.Fatal("Scrub reported verified against a block that still carries the value")
	}
	if !strings.Contains(result.String(), "unverified") {
		t.Fatalf("Result.String() should say so: %q", result.String())
	}
}

func TestScrubRefusesABlockLongerThanItsDeclaredRange(t *testing.T) {
	dir := t.TempDir()
	stat := filepath.Join(dir, "stat")
	writeFile(t, stat, statLine(t, "dispatcher", "0", "4"))
	writeFile(t, filepath.Join(dir, "environ"), "PATH=/usr/bin\x00")
	writeFile(t, filepath.Join(dir, "mem"), "PATH=/usr/bin\x00")

	restore := pointProcAt(t, stat, filepath.Join(dir, "environ"), filepath.Join(dir, "mem"))
	defer restore()

	if _, err := Scrub(nil); err == nil {
		t.Fatal("want an error when stat and environ disagree about this process")
	}
}

func writeFile(t *testing.T, path, contents string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func pointProcAt(t *testing.T, stat, environ, mem string) func() {
	t.Helper()
	oldStat, oldEnviron, oldMem := statPath, environPath, memPath
	statPath, environPath, memPath = stat, environ, mem
	return func() { statPath, environPath, memPath = oldStat, oldEnviron, oldMem }
}
