// Package skills loads the vendored, pinned skill bundle from skills/ at the
// repository root and verifies it against skills/bundle.json before any
// caller can read a skill file. It never reads ~/.claude/skills or any path
// outside skills/ — see docs/CONVENTIONS.md hard invariant 5 and PRD §8.3
// ("Skill versioning").
//
// bundle.json records a semver bundle_version plus, per skill, its own
// version, its original ~/.claude/skills source path, and a files[] list of
// {path, sha256} pairs relative to the skill's directory. Load verifies that
// every listed file exists on disk with the recorded hash, and that no extra
// (unlisted) file exists under a vendored skill directory — either mismatch
// means the bundle was hand-edited out of band with bundle.json and must
// fail closed rather than silently re-score every customer (PRD risk R8).
package skills

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
)

// ErrSkillNotFound is returned when a caller asks for a skill or skill file
// that is not present in bundle.json. Wrap it with fmt.Errorf("...: %w", ...)
// rather than returning a differently-worded error, so callers can
// errors.Is(err, skills.ErrSkillNotFound).
var ErrSkillNotFound = errors.New("skill not found in bundle")

// SkillFile is one vendored file's manifest entry: its path relative to the
// skill's own directory, and its sha256 as a lowercase hex string.
type SkillFile struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

// Skill is one vendored skill's manifest entry.
type Skill struct {
	Name       string      `json:"name"`
	Version    string      `json:"version"`
	SourcePath string      `json:"source_path"`
	Files      []SkillFile `json:"files"`
}

// manifest is the on-disk shape of bundle.json.
type manifest struct {
	BundleVersion string  `json:"bundle_version"`
	CapturedAt    string  `json:"captured_at"`
	Skills        []Skill `json:"skills"`
}

// Bundle is a verified, loaded skill bundle. Every file referenced by
// bundle.json has already been read and hash-checked by the time Load
// returns one — SkillFile/HasSkill never touch disk again.
type Bundle struct {
	version string
	skills  map[string]Skill
	content map[string][]byte // key: "<skill>/<path>"
}

// Version returns the bundle_version string from bundle.json, stamped on
// every report (PRD §8.3, docs/CONVENTIONS.md hard invariant 7 neighbor —
// "Skill drift").
func (b *Bundle) Version() string {
	return b.version
}

// Skill returns the manifest entry for name, or ErrSkillNotFound.
func (b *Bundle) Skill(name string) (Skill, error) {
	s, ok := b.skills[name]
	if !ok {
		return Skill{}, fmt.Errorf("skill %q: %w", name, ErrSkillNotFound)
	}
	return s, nil
}

// SkillFile returns the verified contents of path within skill, or
// ErrSkillNotFound if either the skill or the file is absent from
// bundle.json.
func (b *Bundle) SkillFile(skill, path string) ([]byte, error) {
	if _, ok := b.skills[skill]; !ok {
		return nil, fmt.Errorf("skill %q: %w", skill, ErrSkillNotFound)
	}
	data, ok := b.content[skill+"/"+path]
	if !ok {
		return nil, fmt.Errorf("skill %q file %q: %w", skill, path, ErrSkillNotFound)
	}
	return data, nil
}

// repoSkillsDir locates the skills/ directory at the repository root,
// independent of the caller's working directory: it walks up from this
// source file's own location (backend/internal/skills/skills.go ->
// repo-root/skills) using runtime.Caller, so `go test ./...` from backend/
// and `go test ./internal/skills/...` from anywhere else both resolve the
// same directory.
//
// This only works when the Go source tree is present on disk next to the
// running process — true for `go test` and `go run`, false for a compiled
// binary running from a container image, where runtime.Caller(0) still
// reports the module-relative build path (e.g.
// /src/internal/skills/skills.go) baked in at compile time, not a real
// directory. resolveSkillsDir treats this as the last-resort fallback for
// exactly that reason — see its doc comment.
func repoSkillsDir() (string, error) {
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		return "", errors.New("skills: could not determine source file location")
	}
	// thisFile: <repo-root>/backend/internal/skills/skills.go
	dir := filepath.Dir(thisFile)
	repoRoot := filepath.Join(dir, "..", "..", "..")
	return filepath.Join(repoRoot, "skills"), nil
}

// skillsDirEnvVar is the explicit override checked first by
// resolveSkillsDir. The backend Dockerfile sets it to the skills/ directory
// it copies into the image; docker-compose.yml passes it through.
const skillsDirEnvVar = "SKILLS_DIR"

// executablePath resolves the running process's own binary path. It is a
// package variable (rather than a direct os.Executable() call) purely so
// tests can substitute a path that does — or deliberately does not — have a
// skills/ directory next to it, without needing a second real binary on
// disk.
var executablePath = os.Executable

// sourceRelativeSkillsDir is repoSkillsDir, called through a package
// variable so tests can simulate it being unavailable (as it always is in a
// compiled, containerized binary) while proving SKILLS_DIR still wins —
// acceptance criterion 2.
var sourceRelativeSkillsDir = repoSkillsDir

// executableRelativeSkillsDir looks for a skills/ directory (one containing
// bundle.json) next to the running binary — where the Dockerfile places it
// when SKILLS_DIR happens not to be set. It reports ok=false, never an
// error, because "not found here" is expected and unremarkable during
// `go test`, whose binary runs from a throwaway temp directory: the caller
// falls through to the next candidate rather than failing.
func executableRelativeSkillsDir() (dir string, ok bool) {
	exe, err := executablePath()
	if err != nil {
		return "", false
	}
	candidate := filepath.Join(filepath.Dir(exe), "skills")
	if _, err := os.Stat(filepath.Join(candidate, "bundle.json")); err != nil {
		return "", false
	}
	return candidate, true
}

// resolveSkillsDir picks the skills/ directory Load reads from, trying
// three strategies in a fixed order and stopping at the first that
// resolves:
//
//  1. The SKILLS_DIR environment variable, if set. This is an explicit
//     operator override — it is used as-is, without checking that
//     bundle.json exists there, so a misconfigured SKILLS_DIR fails loudly
//     (a read error from LoadFrom) instead of silently falling through to
//     a different bundle.
//  2. A skills/ directory next to the running executable
//     (filepath.Dir(os.Executable())/skills). This is what a container
//     image gets for free if it copies skills/ next to the binary without
//     also setting SKILLS_DIR.
//  3. The source-relative fallback (repoSkillsDir): walk up from this
//     source file's own path. Only reachable when the Go source tree is on
//     disk, which is true for `go test` and never true for a compiled,
//     containerized binary — kept solely so tests and `go run` keep
//     working with zero configuration.
func resolveSkillsDir() (string, error) {
	if dir := os.Getenv(skillsDirEnvVar); dir != "" {
		return dir, nil
	}
	if dir, ok := executableRelativeSkillsDir(); ok {
		return dir, nil
	}
	return sourceRelativeSkillsDir()
}

// Load reads skills/bundle.json, verifies every listed file's sha256
// against disk, and verifies that no unlisted file exists under any
// vendored skill directory. It never reads ~/.claude/skills or anything
// outside the resolved skills directory (see resolveSkillsDir).
func Load() (*Bundle, error) {
	dir, err := resolveSkillsDir()
	if err != nil {
		return nil, err
	}
	return LoadFrom(dir)
}

// LoadFrom is Load with an explicit skills/ directory, for tests that want
// to exercise failure modes (missing file, unlisted file, hash mismatch)
// against a scratch directory instead of the real bundle.
func LoadFrom(dir string) (*Bundle, error) {
	manifestPath := filepath.Join(dir, "bundle.json")
	// #nosec G304 -- dir is either the repo-relative skills/ path computed by
	// repoSkillsDir() or an explicit test-scratch directory passed by the
	// caller, never attacker-controlled input.
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return nil, fmt.Errorf("reading %s: %w", manifestPath, err)
	}

	var m manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("parsing %s: %w", manifestPath, err)
	}
	if m.BundleVersion == "" {
		return nil, fmt.Errorf("%s: bundle_version is required", manifestPath)
	}

	skillsByName := make(map[string]Skill, len(m.Skills))
	content := make(map[string][]byte)

	for _, s := range m.Skills {
		if s.Name == "" {
			return nil, fmt.Errorf("%s: a skill entry is missing name", manifestPath)
		}
		skillDir := filepath.Join(dir, s.Name)

		listed := make(map[string]bool, len(s.Files))
		for _, f := range s.Files {
			listed[filepath.ToSlash(f.Path)] = true

			fullPath := filepath.Join(skillDir, filepath.FromSlash(f.Path))
			// #nosec G304 -- fullPath is built from the trusted, checked-in
			// bundle.json manifest under skillDir, never attacker-controlled
			// input; the sha256 check below is the real integrity gate.
			data, err := os.ReadFile(fullPath)
			if err != nil {
				return nil, fmt.Errorf("skill %q: listed file %q is missing on disk: %w", s.Name, f.Path, err)
			}

			sum := sha256.Sum256(data)
			gotHex := hex.EncodeToString(sum[:])
			if gotHex != f.SHA256 {
				return nil, fmt.Errorf(
					"skill %q file %q: sha256 mismatch: bundle.json says %s, disk has %s",
					s.Name, f.Path, f.SHA256, gotHex,
				)
			}

			content[s.Name+"/"+f.Path] = data
		}

		if err := verifyNoUnlistedFiles(skillDir, listed); err != nil {
			return nil, fmt.Errorf("skill %q: %w", s.Name, err)
		}

		skillsByName[s.Name] = s
	}

	return &Bundle{
		version: m.BundleVersion,
		skills:  skillsByName,
		content: content,
	}, nil
}

// verifyNoUnlistedFiles walks skillDir and fails if it finds a regular file
// whose path (relative to skillDir, slash-separated) is not in listed.
func verifyNoUnlistedFiles(skillDir string, listed map[string]bool) error {
	return filepath.WalkDir(skillDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(skillDir, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if !listed[rel] {
			return fmt.Errorf("file %q exists on disk but is not listed in bundle.json", rel)
		}
		return nil
	})
}
