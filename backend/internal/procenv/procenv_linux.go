//go:build linux

package procenv

import (
	"fmt"
	"os"
	"strings"
)

// statPath and memPath are variables so a test can point them at a fixture
// without a running process to inspect. Production never reassigns them.
var (
	statPath    = "/proc/self/stat"
	memPath     = "/proc/self/mem"
	environPath = "/proc/self/environ"
)

// scrub is the Linux implementation. See Scrub.
func scrub(keep []string) (Result, error) {
	start, end, err := environRange(statPath)
	if err != nil {
		return Result{}, err
	}
	// G304: environPath is the /proc/self/environ constant above.
	block, err := os.ReadFile(environPath) //nolint:gosec // G304: see above
	if err != nil {
		return Result{}, fmt.Errorf("procenv: read %s: %w", environPath, err)
	}
	// The kernel truncates its environ read at env_end, so a shorter block than
	// the range is normal (the tail is NUL padding it declines to hand back).
	// A *longer* one means the two sources disagree about this process, and the
	// addresses computed from one cannot be trusted against bytes from the
	// other.
	if uint64(len(block)) > end-start {
		return Result{}, fmt.Errorf("procenv: %s returned %d bytes for a %d-byte range", environPath, len(block), end-start)
	}

	set := keepSet(keep)
	entries := parseEntries(block, start)

	// G304: memPath is the /proc/self/mem constant above. O_WRONLY alone, never
	// the O_CREAT|O_TRUNC that "w" means elsewhere — truncation is meaningless on
	// procfs but not on the ordinary file the fixture tests point this at.
	mem, err := os.OpenFile(memPath, os.O_WRONLY, 0) //nolint:gosec // G304: see above
	if err != nil {
		return Result{}, fmt.Errorf("procenv: open %s: %w", memPath, err)
	}
	defer func() { _ = mem.Close() }()

	result := Result{}
	for _, e := range entries {
		if _, ok := set[e.name]; ok {
			result.Kept++
			continue
		}
		result.Scrubbed++
		if e.valueLen == 0 {
			continue
		}
		// Zeros rather than a filler string: the entry keeps its `NAME=` and
		// its terminating NUL, so the record is still well-formed and getenv(3)
		// reports the variable as present and empty. A reader of
		// /proc/<pid>/environ sees the name and no value, which is the honest
		// rendering — the variable *is* set, and its value is not available
		// here.
		// G115: environRange refuses a block whose end does not fit an int64,
		// and valueStart is inside that block, so this conversion cannot wrap.
		if _, err := mem.WriteAt(make([]byte, e.valueLen), int64(e.valueStart)); err != nil { //nolint:gosec // G115: bounded by environRange
			return result, fmt.Errorf("procenv: overwrite %s: %w", e.name, err)
		}
	}

	result.Verified = verify(environPath, scrubbedNames(entries, set))
	return result, nil
}

// verify re-reads the block through the same file an attacker would open and
// reports whether every scrubbed name now has an empty value. A write that
// returned no error and changed nothing is the failure worth catching, and it
// is exactly what a wrong address range would produce.
func verify(path string, scrubbed []string) bool {
	if len(scrubbed) == 0 {
		return true
	}
	records, err := readEnvironFile(path)
	if err != nil {
		return false
	}
	remaining := make(map[string]struct{}, len(scrubbed))
	for _, name := range scrubbed {
		remaining[name] = struct{}{}
	}
	for _, record := range records {
		name, value, found := strings.Cut(record, "=")
		if !found {
			continue
		}
		if _, ok := remaining[name]; ok && value != "" {
			return false
		}
	}
	return true
}

// readEnvironFile reads /proc/<pid>/environ the way an attacker would, rather
// than through any interface this package controls. Used for verification.
func readEnvironFile(path string) ([]string, error) {
	// G304: /proc/self/environ, for the same reason environRange reads
	// /proc/self/stat — a fixed constant in production, a parameter only so a
	// test can point it at a file that is not this process.
	raw, err := os.ReadFile(path) //nolint:gosec // G304: see above
	if err != nil {
		return nil, err
	}
	return strings.Split(strings.TrimRight(string(raw), "\x00"), "\x00"), nil
}
