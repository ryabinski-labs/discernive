// Package procenv removes the platform's secrets from the one copy of the
// environment that an allowlist cannot reach: the exec-time environ block.
//
// The gap it closes (#278)
// ------------------------
// `dispatch.runnerEnvironment` and the runner's own `buildChildEnv`
// (ADR 0037) both hold a strict allowlist, and both work: a repository
// command's own environment really is clean. They are the wrong place to hold
// the line, because under `LocalProcessSandbox` the command runs as a child of
// this process, under the same uid, in the same PID namespace — and
// `/proc/<pid>/environ` is readable by the process owner. So:
//
//	cat /proc/1/environ | tr '\0' '\n' | grep -E '^(AWS_|GEMINI_)'
//
// returned the whole discernive-runner-runtime secret through the `Bash` tool
// the platform hands the model on purpose. One read, no escape, no exploit,
// and nothing the deny policy in `sdk/client.ts` inspects.
//
// What this does
// --------------
// `/proc/<pid>/environ` is not a view of libc's `environ` array. It is a
// verbatim read of the byte range `[env_start, env_end)` recorded in
// `/proc/<pid>/stat` — the block the kernel wrote onto the initial stack at
// execve(2). Nothing in libc rewrites that block: setenv(3) allocates and
// repoints, unsetenv(3) shifts pointers, and neither touches the bytes the
// kernel will hand back. That is why a process cannot clear it by deleting
// variables, and it is why deleting them would look like it worked.
//
// A process may, however, write to its own address space through
// `/proc/self/mem`. Scrub overwrites the *value* bytes of every entry whose
// name is not in keep, leaving each `NAME=` prefix and every NUL terminator
// where it was. Preserving the structure is deliberate: glibc's `environ`
// still points into this block, so a value zeroed here is a value getenv(3)
// reports as empty rather than one it walks off the end of.
//
// What this does not do
// ---------------------
// This is not the boundary and must not be described as one. A child running
// as the same uid can still read this process's heap through ptrace(2) or
// `/proc/<pid>/mem`, where the secrets remain in Go's own copy of the
// environment for as long as the process needs them. It raises the cost of
// the read from one `cat` to process-memory inspection; #189's kernel
// boundary is what removes it. Per the issue's own ranking this is the
// complement to shrinking the prize (a per-run, scoped, expiring credential
// in place of a static key pair), not a substitute for it.
//
// Go's environment survives the write. The runtime copies every string out of
// the block into Go memory before main runs, so os.Getenv and os.Environ are
// unaffected — which is also why this package does not re-set anything
// afterwards, and why the runner's TypeScript twin
// (runner/src/sandbox/environ-scrub.ts) has to, Node reading through getenv(3)
// where Go does not.
package procenv

import (
	"errors"
	"fmt"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"
)

// DefaultKeep is the set of names whose values stay readable in the block.
//
// An allowlist, for the reason ADR 0037 gives: a denylist of secret names is
// correct only until someone adds a secret to the pod, and nothing about
// adding it would say so. Under an allowlist a new variable is scrubbed by
// default and the failure mode of getting it wrong is a tool that cannot find
// its cache directory — loud, local and cheap — rather than a credential that
// stays readable and says nothing.
//
// Each name earns its place by being read through getenv(3) *after* startup by
// something that is not Go code, and therefore cannot be served from the
// runtime's copy:
//
//   - PATH, HOME, TMPDIR — resolved per-exec by the C library and by every
//     child that inherits this block's structure.
//   - TZ, LANG, LC_ALL — read lazily by libc and by ICU on the first
//     conversion, which may be long after boot.
//   - PWD, SHLVL, TERM, HOSTNAME — shell and terminal bookkeeping, non-secret
//     by construction, and confusing to blank.
//
// Notably absent: everything in `discernive-runner-runtime`. AWS_REGION and
// TABLE_NAME are not secrets and are still scrubbed, because the value of an
// allowlist is that it does not invite a judgment call about which non-secrets
// are harmless.
var DefaultKeep = []string{
	"PATH", "HOME", "TMPDIR", "TZ", "LANG", "LC_ALL", "PWD", "SHLVL", "TERM", "HOSTNAME",
}

// Result reports what a Scrub did, so a caller can log a number rather than an
// assurance. Verified is the second read: whether the block, read back through
// the same interface an attacker would use, still contains any scrubbed value.
type Result struct {
	// Scrubbed is how many entries had their value bytes overwritten.
	Scrubbed int
	// Kept is how many entries were left readable.
	Kept int
	// Verified is true when a re-read of /proc/self/environ confirms every
	// scrubbed value is gone. False means the write reported success and the
	// bytes are still there, which is the one outcome worth alerting on.
	Verified bool
}

// ErrUnsupported reports that this platform has no exec-time environ block to
// scrub — macOS development and any non-Linux build. Callers treat it as a
// non-event: there is no /proc for a repository command to read either.
var ErrUnsupported = errors.New("procenv: no /proc/self/environ on this platform")

// Scrub overwrites the value bytes of every environment entry whose name is
// not in keep, in this process's exec-time environ block.
//
// It is safe to call more than once and safe to call before or after config
// has been loaded — but it must be called before this process spawns anything
// that runs repository-supplied code, which in the dispatcher means before the
// worker loop starts. A scrub that runs after the child is already reading is
// not a fix, it is a race.
//
// The error is advisory. A dispatcher that cannot scrub its own environment is
// still a working dispatcher running with a known, documented exposure; making
// it fatal would convert a defence-in-depth measure into a new way for the
// platform to be down. The caller logs it at warn and continues.
func Scrub(keep []string) (Result, error) {
	return scrub(keep)
}

// entry is one NAME=VALUE record located within the block, by absolute address.
type entry struct {
	name string
	// valueStart is the address of the first byte after '='; valueLen is the
	// value's length in bytes, excluding the terminating NUL.
	valueStart uint64
	valueLen   int
}

// parseEntries splits a copy of the block into records. An entry with no '='
// is left alone: it is not a NAME=VALUE pair, so there is no value to remove,
// and rewriting it would only corrupt whatever it is.
func parseEntries(block []byte, base uint64) []entry {
	entries := make([]entry, 0, 32)
	offset := 0
	for offset < len(block) {
		end := offset
		for end < len(block) && block[end] != 0 {
			end++
		}
		if end > offset {
			record := block[offset:end]
			if eq := indexByte(record, '='); eq >= 0 {
				entries = append(entries, entry{
					name:       string(record[:eq]),
					valueStart: base + uint64(offset) + uint64(eq) + 1,
					valueLen:   len(record) - eq - 1,
				})
			}
		}
		offset = end + 1
	}
	return entries
}

func indexByte(b []byte, c byte) int {
	for i, x := range b {
		if x == c {
			return i
		}
	}
	return -1
}

// keepSet is case-sensitive: environment names are, and a scrub that treated
// `path` and `PATH` as the same name would keep a variable the allowlist never
// named.
func keepSet(keep []string) map[string]struct{} {
	set := make(map[string]struct{}, len(keep))
	for _, name := range keep {
		set[name] = struct{}{}
	}
	return set
}

// scrubbedNames is used by the verification read and by tests; sorted so a log
// line is stable across runs.
func scrubbedNames(entries []entry, set map[string]struct{}) []string {
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if _, ok := set[e.name]; ok {
			continue
		}
		if e.valueLen == 0 {
			continue
		}
		names = append(names, e.name)
	}
	sort.Strings(names)
	return names
}

// String renders a Result for a log line.
func (r Result) String() string {
	verified := "unverified"
	if r.Verified {
		verified = "verified"
	}
	return fmt.Sprintf("scrubbed %d, kept %d, %s", r.Scrubbed, r.Kept, verified)
}

// environRange returns the [start, end) address range of the exec-time environ
// block, as recorded in /proc/<pid>/stat.
//
// The field indices are from proc(5): env_start is field 50 and env_end is
// field 51, both 1-indexed. Field 2 is `comm`, which is the executable name in
// parentheses and may itself contain spaces and parentheses — so the fields are
// counted from after the *last* ')' in the line, not by splitting the whole
// line on spaces. A dispatcher renamed to `disp (prod) 1` would otherwise shift
// every index and this function would return two unrelated addresses, which is
// a write to arbitrary memory rather than a failed parse.
func environRange(path string) (uint64, uint64, error) {
	// G304: in production `path` is the /proc/self/stat constant at the top of
	// procenv_linux.go and nothing else; it is a parameter only so the field
	// arithmetic below can be driven against a fixture on a machine that has no
	// such file. No caller derives it from a request, a repository, or any other
	// external input.
	raw, err := os.ReadFile(path) //nolint:gosec // G304: see above
	if err != nil {
		return 0, 0, fmt.Errorf("procenv: read %s: %w", path, err)
	}
	line := string(raw)
	close := strings.LastIndexByte(line, ')')
	if close < 0 {
		return 0, 0, fmt.Errorf("procenv: %s has no comm field", path)
	}
	// After the last ')' the next field is (3) state, so index 0 of this slice
	// is field 3 and field N is at index N-3.
	fields := strings.Fields(line[close+1:])
	const envStartField, envEndField = 50, 51
	if len(fields) <= envEndField-3 {
		return 0, 0, fmt.Errorf("procenv: %s has %d fields after comm, need %d", path, len(fields), envEndField-2)
	}
	start, err := strconv.ParseUint(fields[envStartField-3], 10, 64)
	if err != nil {
		return 0, 0, fmt.Errorf("procenv: parse env_start: %w", err)
	}
	end, err := strconv.ParseUint(fields[envEndField-3], 10, 64)
	if err != nil {
		return 0, 0, fmt.Errorf("procenv: parse env_end: %w", err)
	}
	if end < start {
		return 0, 0, fmt.Errorf("procenv: env_end %d is below env_start %d", end, start)
	}
	// A range this size is not an environ block, and writing zeros across it
	// would be a self-inflicted memory corruption. The kernel caps the whole
	// argv+envp area at 1/4 of the stack rlimit, and 8 MiB is far above any
	// real one; refusing is the safe direction because the cost of being wrong
	// here is unbounded and the cost of declining is a warning line.
	const maxBlock = 8 << 20
	if end-start > maxBlock {
		return 0, 0, fmt.Errorf("procenv: env block of %d bytes exceeds the %d-byte sanity ceiling", end-start, maxBlock)
	}
	// Every address Scrub writes to lies in [start, end), and pwrite(2) takes a
	// signed offset — so the range has to fit in an int64 before any of it is
	// converted to one. No real user-space address comes close (x86-64 caps at
	// 2^47, aarch64 at 2^52), which is exactly why this is worth checking rather
	// than assuming: a value that large did not come from /proc.
	if end > math.MaxInt64 {
		return 0, 0, fmt.Errorf("procenv: env_end %d does not fit a signed file offset", end)
	}
	return start, end, nil
}
