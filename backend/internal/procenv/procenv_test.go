package procenv

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A /proc/<pid>/stat line has 52 fields and the second is the executable name
// in parentheses, which the kernel does not escape. These fixtures exist so the
// index arithmetic is proven against the shapes that break naive splitting,
// rather than only against the well-behaved line a developer happens to have.
func statLine(t *testing.T, comm string, envStart, envEnd string) string {
	t.Helper()
	// Fields 3..49 — everything between `state` and `arg_start`. Their values
	// are irrelevant to this parse; their count is not.
	middle := make([]string, 0, 47)
	for i := 3; i <= 49; i++ {
		middle = append(middle, "0")
	}
	return "1 (" + comm + ") " + strings.Join(middle, " ") + " " + envStart + " " + envEnd + " 0\n"
}

func writeStat(t *testing.T, contents string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "stat")
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	return path
}

func TestEnvironRangeReadsTheDocumentedFields(t *testing.T) {
	path := writeStat(t, statLine(t, "dispatcher", "140737488344000", "140737488347000"))
	start, end, err := environRange(path)
	if err != nil {
		t.Fatalf("environRange: %v", err)
	}
	if start != 140737488344000 || end != 140737488347000 {
		t.Fatalf("got [%d, %d), want [140737488344000, 140737488347000)", start, end)
	}
}

// The failure this guards is not a parse error. A comm containing a space
// shifts every field by one, so the function would return `arg_end` and
// `env_start` — two real addresses, in the right ballpark, that describe a
// range the environ block does not occupy. Scrub would then write zeros over
// whatever is there. Nothing about the result would look wrong until the
// process crashed somewhere else entirely.
func TestEnvironRangeSurvivesACommWithSpacesAndParentheses(t *testing.T) {
	for _, comm := range []string{"my app", "disp (prod)", "a) (b", "((("} {
		t.Run(comm, func(t *testing.T) {
			path := writeStat(t, statLine(t, comm, "4096", "8192"))
			start, end, err := environRange(path)
			if err != nil {
				t.Fatalf("environRange(%q): %v", comm, err)
			}
			if start != 4096 || end != 8192 {
				t.Fatalf("comm %q shifted the fields: got [%d, %d), want [4096, 8192)", comm, start, end)
			}
		})
	}
}

func TestEnvironRangeRefusesAnImplausibleRange(t *testing.T) {
	cases := map[string]string{
		"end below start":       statLine(t, "d", "8192", "4096"),
		"absurdly large block":  statLine(t, "d", "0", "1073741824"),
		"no comm field":         "1 dispatcher 0 0\n",
		"too few fields":        "1 (d) 0 0 0\n",
		"unparseable env_start": statLine(t, "d", "not-a-number", "8192"),
	}
	for name, contents := range cases {
		t.Run(name, func(t *testing.T) {
			if _, _, err := environRange(writeStat(t, contents)); err == nil {
				t.Fatalf("%s: want an error, got none", name)
			}
		})
	}
}

func TestParseEntriesLocatesValuesByAddress(t *testing.T) {
	const base = 1000
	block := []byte("PATH=/usr/bin\x00GEMINI_API_KEY=sk-secret\x00EMPTY=\x00")
	entries := parseEntries(block, base)
	if len(entries) != 3 {
		t.Fatalf("got %d entries, want 3: %+v", len(entries), entries)
	}
	// "PATH=" is 5 bytes, so the value starts at base+5 and runs 8 bytes.
	if entries[0].name != "PATH" || entries[0].valueStart != base+5 || entries[0].valueLen != 8 {
		t.Fatalf("PATH: got %+v", entries[0])
	}
	// The second record begins at offset 14, after PATH's NUL.
	if entries[1].name != "GEMINI_API_KEY" || entries[1].valueStart != base+14+15 || entries[1].valueLen != 9 {
		t.Fatalf("GEMINI_API_KEY: got %+v", entries[1])
	}
	if entries[2].name != "EMPTY" || entries[2].valueLen != 0 {
		t.Fatalf("EMPTY: got %+v", entries[2])
	}
}

// A record with no '=' is not a NAME=VALUE pair. Overwriting "bytes after the
// '='" when there is no '=' would mean computing a length from -1.
func TestParseEntriesSkipsARecordWithNoEquals(t *testing.T) {
	entries := parseEntries([]byte("PATH=/bin\x00malformed\x00TZ=UTC\x00"), 0)
	if len(entries) != 2 {
		t.Fatalf("got %d entries, want 2 (the malformed record is not one): %+v", len(entries), entries)
	}
	if entries[1].name != "TZ" {
		t.Fatalf("the record after the malformed one was lost: %+v", entries)
	}
}

func TestScrubbedNamesExcludesTheKeepListAndAlreadyEmptyValues(t *testing.T) {
	entries := parseEntries([]byte("PATH=/bin\x00GEMINI_API_KEY=sk\x00AWS_REGION=\x00"), 0)
	names := scrubbedNames(entries, keepSet([]string{"PATH"}))
	if len(names) != 1 || names[0] != "GEMINI_API_KEY" {
		t.Fatalf("got %v, want [GEMINI_API_KEY]", names)
	}
}

// DefaultKeep is an allowlist and its whole value is that a name absent from it
// is scrubbed. This pins the property that matters: nothing carrying a
// credential is on it.
func TestDefaultKeepNamesNoSecret(t *testing.T) {
	kept := keepSet(DefaultKeep)
	for _, name := range []string{
		"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
		"GEMINI_API_KEY", "ANTHROPIC_API_KEY",
		"RUNNER_HMAC_SECRET", "RUNNER_SNAPSHOT_TOKEN", "SECRETS_MASTER_KEY_LOCAL",
		"GITHUB_APP_PRIVATE_KEY", "TABLE_NAME", "CONTROL_PLANE_URL",
	} {
		if _, ok := kept[name]; ok {
			t.Fatalf("DefaultKeep would leave %s readable in the environ block", name)
		}
	}
}
