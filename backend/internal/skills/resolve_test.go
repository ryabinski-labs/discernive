package skills

// White-box tests for resolveSkillsDir's three-strategy ordering
// (SKILLS_DIR env var -> executable-relative -> source-relative fallback).
// These live in `package skills` (not skills_test) because they override
// the unexported executablePath/sourceRelativeSkillsDir seams to simulate
// each strategy being available or unavailable without needing a second
// real compiled binary on disk.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

// writeScratchBundle writes a minimal, internally-consistent bundle.json
// plus its one listed file under dir, with the given bundle_version so
// tests can tell which resolution strategy actually won by which version
// comes back.
func writeScratchBundle(t *testing.T, dir, bundleVersion string) {
	t.Helper()
	content := "hello from " + bundleVersion + "\n"
	sum := sha256.Sum256([]byte(content))
	hash := hex.EncodeToString(sum[:])

	require.NoError(t, os.MkdirAll(filepath.Join(dir, "scratch-skill"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "scratch-skill", "SKILL.md"), []byte(content), 0o644))

	manifest := `{
  "bundle_version": "` + bundleVersion + `",
  "captured_at": "2026-08-07",
  "skills": [
    {
      "name": "scratch-skill",
      "version": "1.0.0",
      "source_path": "~/.claude/skills/scratch-skill",
      "files": [
        {"path": "SKILL.md", "sha256": "` + hash + `"}
      ]
    }
  ]
}
`
	require.NoError(t, os.WriteFile(filepath.Join(dir, "bundle.json"), []byte(manifest), 0o644))
}

// withResolutionSeams swaps executablePath and sourceRelativeSkillsDir for
// the duration of the test and restores the originals on cleanup, so tests
// run in the same package don't leak state into each other.
func withResolutionSeams(t *testing.T, exe func() (string, error), sourceRel func() (string, error)) {
	t.Helper()
	origExe, origSourceRel := executablePath, sourceRelativeSkillsDir
	executablePath = exe
	sourceRelativeSkillsDir = sourceRel
	t.Cleanup(func() {
		executablePath = origExe
		sourceRelativeSkillsDir = origSourceRel
	})
}

// TestResolveSkillsDir_SKILLS_DIR_WinsOverEverything is order-position 1:
// SKILLS_DIR set to a scratch bundle wins even when the other two
// strategies would also resolve to a *different*, valid bundle — proving
// SKILLS_DIR is checked first, not merely available.
func TestResolveSkillsDir_SKILLS_DIR_WinsOverEverything(t *testing.T) {
	scratch := t.TempDir()
	writeScratchBundle(t, scratch, "9.9.9-from-skills-dir")

	exeSibling := t.TempDir()
	writeScratchBundle(t, filepath.Join(exeSibling, "skills"), "8.8.8-from-executable")
	fakeExe := filepath.Join(exeSibling, "api")
	require.NoError(t, os.WriteFile(fakeExe, []byte("fake"), 0o755))

	withResolutionSeams(t,
		func() (string, error) { return fakeExe, nil },
		func() (string, error) { return "", errors.New("source-relative unavailable") },
	)
	t.Setenv(skillsDirEnvVar, scratch)

	b, err := Load()
	require.NoError(t, err)
	require.Equal(t, "9.9.9-from-skills-dir", b.Version())
}

// TestResolveSkillsDir_ExecutableRelative_WinsWhenSKILLSDIRUnset is
// order-position 2: with SKILLS_DIR unset, a skills/ directory next to the
// (simulated) executable is used, ahead of the source-relative fallback.
func TestResolveSkillsDir_ExecutableRelative_WinsWhenSKILLSDIRUnset(t *testing.T) {
	exeSibling := t.TempDir()
	writeScratchBundle(t, filepath.Join(exeSibling, "skills"), "8.8.8-from-executable")
	fakeExe := filepath.Join(exeSibling, "api")
	require.NoError(t, os.WriteFile(fakeExe, []byte("fake"), 0o755))

	withResolutionSeams(t,
		func() (string, error) { return fakeExe, nil },
		func() (string, error) { return "", errors.New("source-relative unavailable") },
	)
	t.Setenv(skillsDirEnvVar, "")

	b, err := Load()
	require.NoError(t, err)
	require.Equal(t, "8.8.8-from-executable", b.Version())
}

// TestResolveSkillsDir_FallsBackToSourceRelative is order-position 3: with
// SKILLS_DIR unset and no skills/bundle.json next to the (simulated)
// executable — exactly what `go test`'s throwaway temp binary looks like —
// resolution falls through to the source-relative fallback.
func TestResolveSkillsDir_FallsBackToSourceRelative(t *testing.T) {
	scratch := t.TempDir()
	writeScratchBundle(t, scratch, "7.7.7-from-source-relative")

	exeSibling := t.TempDir() // deliberately has no skills/ subdirectory
	fakeExe := filepath.Join(exeSibling, "skills.test")
	require.NoError(t, os.WriteFile(fakeExe, []byte("fake"), 0o755))

	withResolutionSeams(t,
		func() (string, error) { return fakeExe, nil },
		func() (string, error) { return scratch, nil },
	)
	t.Setenv(skillsDirEnvVar, "")

	b, err := Load()
	require.NoError(t, err)
	require.Equal(t, "7.7.7-from-source-relative", b.Version())
}

// TestResolveSkillsDir_SKILLS_DIR_SucceedsEvenWhenNothingElseWould is
// acceptance criterion 2: with both the executable-relative candidate and
// the source-relative fallback made unavailable, Load() still succeeds
// because SKILLS_DIR is resolved first and unconditionally.
func TestResolveSkillsDir_SKILLS_DIR_SucceedsEvenWhenNothingElseWould(t *testing.T) {
	scratch := t.TempDir()
	writeScratchBundle(t, scratch, "6.6.6-only-skills-dir-works")

	withResolutionSeams(t,
		func() (string, error) { return "", errors.New("os.Executable unavailable") },
		func() (string, error) { return "", errors.New("source-relative unavailable") },
	)
	t.Setenv(skillsDirEnvVar, scratch)

	b, err := Load()
	require.NoError(t, err)
	require.Equal(t, "6.6.6-only-skills-dir-works", b.Version())
}

// TestExecutableRelativeSkillsDir_ReportsNotOkWithoutBundleJSON proves the
// "not found here" path returns ok=false rather than an error, since a
// missing directory next to the executable is the expected, unremarkable
// case (`go test`'s binary) rather than a failure.
func TestExecutableRelativeSkillsDir_ReportsNotOkWithoutBundleJSON(t *testing.T) {
	empty := t.TempDir()
	fakeExe := filepath.Join(empty, "somebinary")
	require.NoError(t, os.WriteFile(fakeExe, []byte("fake"), 0o755))

	withResolutionSeams(t,
		func() (string, error) { return fakeExe, nil },
		func() (string, error) { return "", errors.New("unused in this test") },
	)

	_, ok := executableRelativeSkillsDir()
	require.False(t, ok)
}
