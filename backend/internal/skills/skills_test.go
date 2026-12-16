package skills_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/skills"
)

// TestLoadVerifiesTheRealBundle is the acceptance-criteria test: it loads
// the actual skills/bundle.json shipped in this repo and re-hashes every
// listed file, failing if bundle.json and the files on disk have drifted.
func TestLoadVerifiesTheRealBundle(t *testing.T) {
	b, err := skills.Load()
	require.NoError(t, err)
	require.NotEmpty(t, b.Version())

	pm, err := b.Skill("product-manager")
	require.NoError(t, err)
	require.Equal(t, "product-manager", pm.Name)
	require.NotEmpty(t, pm.Version)
	require.NotEmpty(t, pm.Files)

	qa, err := b.Skill("qa-agent")
	require.NoError(t, err)
	require.Equal(t, "qa-agent", qa.Name)

	skillMD, err := b.SkillFile("product-manager", "SKILL.md")
	require.NoError(t, err)
	require.Contains(t, string(skillMD), "Product Manager")

	rubric, err := b.SkillFile("qa-agent", "references/triage-rubric.md")
	require.NoError(t, err)
	require.Contains(t, string(rubric), "Triage Rubric")
}

func TestSkillReturnsErrSkillNotFoundForUnknownSkill(t *testing.T) {
	b, err := skills.Load()
	require.NoError(t, err)

	_, err = b.Skill("does-not-exist")
	require.ErrorIs(t, err, skills.ErrSkillNotFound)
}

func TestSkillFileReturnsErrSkillNotFoundForUnknownSkillOrFile(t *testing.T) {
	b, err := skills.Load()
	require.NoError(t, err)

	_, err = b.SkillFile("does-not-exist", "SKILL.md")
	require.ErrorIs(t, err, skills.ErrSkillNotFound)

	_, err = b.SkillFile("qa-agent", "does/not/exist.md")
	require.ErrorIs(t, err, skills.ErrSkillNotFound)
}

// --- Failure-mode tests against a scratch bundle -------------------------
//
// These exercise the verifier's three failure modes without touching the
// real committed bundle: a hash mismatch, a listed file missing from disk,
// and an unlisted file present on disk.

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o755))
	require.NoError(t, os.WriteFile(path, []byte(content), 0o644))
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

type scratchManifest struct {
	BundleVersion string `json:"bundle_version"`
	CapturedAt    string `json:"captured_at"`
	Skills        []struct {
		Name       string `json:"name"`
		Version    string `json:"version"`
		SourcePath string `json:"source_path"`
		Files      []struct {
			Path   string `json:"path"`
			SHA256 string `json:"sha256"`
		} `json:"files"`
	} `json:"skills"`
}

func writeManifest(t *testing.T, dir string, m scratchManifest) {
	t.Helper()
	raw, err := json.MarshalIndent(m, "", "  ")
	require.NoError(t, err)
	writeFile(t, filepath.Join(dir, "bundle.json"), string(raw))
}

func baseScratchBundle(t *testing.T, dir string) {
	t.Helper()
	writeFile(t, filepath.Join(dir, "sample-skill", "SKILL.md"), "hello world\n")

	var m scratchManifest
	m.BundleVersion = "0.1.0"
	m.CapturedAt = "2026-08-05"
	m.Skills = append(m.Skills, struct {
		Name       string `json:"name"`
		Version    string `json:"version"`
		SourcePath string `json:"source_path"`
		Files      []struct {
			Path   string `json:"path"`
			SHA256 string `json:"sha256"`
		} `json:"files"`
	}{
		Name:       "sample-skill",
		Version:    "1.0.0",
		SourcePath: "~/.claude/skills/sample-skill",
		Files: []struct {
			Path   string `json:"path"`
			SHA256 string `json:"sha256"`
		}{
			{Path: "SKILL.md", SHA256: sha256Hex("hello world\n")},
		},
	})
	writeManifest(t, dir, m)
}

func TestLoadFromSucceedsOnAConsistentScratchBundle(t *testing.T) {
	dir := t.TempDir()
	baseScratchBundle(t, dir)

	b, err := skills.LoadFrom(dir)
	require.NoError(t, err)
	require.Equal(t, "0.1.0", b.Version())

	data, err := b.SkillFile("sample-skill", "SKILL.md")
	require.NoError(t, err)
	require.Equal(t, "hello world\n", string(data))
}

func TestLoadFromFailsOnHashMismatch(t *testing.T) {
	dir := t.TempDir()
	baseScratchBundle(t, dir)

	// Mutate the file on disk after the manifest was written, so its
	// recorded sha256 no longer matches.
	writeFile(t, filepath.Join(dir, "sample-skill", "SKILL.md"), "tampered content\n")

	_, err := skills.LoadFrom(dir)
	require.Error(t, err)
	require.Contains(t, err.Error(), "sha256 mismatch")
}

func TestLoadFromFailsOnMissingListedFile(t *testing.T) {
	dir := t.TempDir()
	baseScratchBundle(t, dir)

	require.NoError(t, os.Remove(filepath.Join(dir, "sample-skill", "SKILL.md")))

	_, err := skills.LoadFrom(dir)
	require.Error(t, err)
	require.Contains(t, err.Error(), "missing on disk")
}

func TestLoadFromFailsOnUnlistedFile(t *testing.T) {
	dir := t.TempDir()
	baseScratchBundle(t, dir)

	writeFile(t, filepath.Join(dir, "sample-skill", "references", "extra.md"), "surprise\n")

	_, err := skills.LoadFrom(dir)
	require.Error(t, err)
	require.Contains(t, err.Error(), "not listed in bundle.json")
}

func TestLoadFromFailsWhenBundleVersionMissing(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "sample-skill", "SKILL.md"), "hello world\n")

	var m scratchManifest
	m.Skills = append(m.Skills, struct {
		Name       string `json:"name"`
		Version    string `json:"version"`
		SourcePath string `json:"source_path"`
		Files      []struct {
			Path   string `json:"path"`
			SHA256 string `json:"sha256"`
		} `json:"files"`
	}{
		Name:    "sample-skill",
		Version: "1.0.0",
		Files: []struct {
			Path   string `json:"path"`
			SHA256 string `json:"sha256"`
		}{
			{Path: "SKILL.md", SHA256: sha256Hex("hello world\n")},
		},
	})
	writeManifest(t, dir, m)

	_, err := skills.LoadFrom(dir)
	require.Error(t, err)
	require.Contains(t, err.Error(), "bundle_version is required")
}

func TestErrSkillNotFoundIsAStableSentinel(t *testing.T) {
	dir := t.TempDir()
	baseScratchBundle(t, dir)

	b, err := skills.LoadFrom(dir)
	require.NoError(t, err)

	_, err = b.Skill("unknown")
	require.True(t, errors.Is(err, skills.ErrSkillNotFound))
}
