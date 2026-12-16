package dispatch

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/stretchr/testify/require"
)

// The image the dispatcher's own ENTRYPOINT ships in, and the only image any
// dispatched run executes inside: docker-compose.yml's `runner` service and
// .github/workflows/publish-production-images.yml's discernive/runner tag both
// build this file (ADR-0008).
const dispatcherDockerfile = "../../cmd/dispatcher/Dockerfile"

// The runner-side source of truth for where a browser may live. The Dockerfile
// has to install one of *these* paths specifically — installing "a chromium"
// somewhere else is indistinguishable, at runtime, from installing none.
const browserToolSource = "../../../runner/src/tools/browser.ts"

// TestDispatcherImage_InstallsTheBrowserTheRunnerProbesFor pins the invariant
// that the image executing runs actually contains the browser that image's
// runner will look for.
//
// This is a cross-file test on purpose, because the defect it exists to catch
// was cross-file and every single-file check passed while it was live. The
// chromium install, the font packages and a build-time path assertion all
// existed — in runner/Dockerfile, which ADR-0008 orphaned when it moved the
// dispatch path onto the combined image. Nothing built that file, so nothing
// noticed. Two separate attempts to fix the missing browser (ce2026c, 3512db2)
// edited the dead Dockerfile and shipped no change to the live image.
//
// The failure is silent by construction, which is why it needs a test rather
// than care. With no browser present, resolveChromiumPath correctly returns
// undefined, and Playwright then reports *its own* bundled registry path as
// missing — a message that reads as "chromium was never installed here" and
// sends the reader to the runner package, not to the image that actually ran.
// Run dd0d91df (2026-08-13) lost every screenshot and left both the `visual`
// and `usability` dimensions unmeasured for this reason, and reported it only
// as a testing_note buried in a passing report.
func TestDispatcherImage_InstallsTheBrowserTheRunnerProbesFor(t *testing.T) {
	dockerfile := readRepoFile(t, dispatcherDockerfile)

	t.Run("installs chromium", func(t *testing.T) {
		require.Regexp(t, `(?m)^\s+chromium\s*\\?$`, dockerfile,
			"the image that executes runs must install a browser; without one the "+
				"visual and usability dimensions are silently never measured")
	})

	// Fonts are a correctness requirement, not polish: Chromium without them
	// renders every glyph as a box, and a screenshot of boxes is worse than no
	// screenshot because it looks like a defect in the product under test.
	t.Run("installs fonts so screenshots are not boxes", func(t *testing.T) {
		for _, pkg := range []string{"freetype", "harfbuzz", "ttf-freefont", "font-noto"} {
			require.Contains(t, dockerfile, pkg,
				"a screenshot of tofu boxes misreports the target as broken")
		}
	})

	// The assertion has to live in the same file as the install. That adjacency
	// is the whole anti-drift mechanism: a future move of the install that
	// leaves the assertion behind fails this test, and a move that takes both
	// keeps the build honest wherever it lands.
	t.Run("asserts the browser at build time", func(t *testing.T) {
		require.Contains(t, dockerfile, "no chromium executable found",
			"the build must fail loudly rather than produce an image whose runs "+
				"quietly emit no evidence")
	})

	// The real drift risk: browser.ts grows a candidate path (or Alpine moves
	// the binary again, as it has between `chromium` and `chromium-browser`)
	// and the Dockerfile's assertion keeps checking the old set. Then the build
	// passes, the probe finds nothing, and we are back to a silent no-evidence
	// run with a green pipeline.
	t.Run("asserts every path the runner probes", func(t *testing.T) {
		probed := chromiumCandidatePaths(t)
		require.NotEmpty(t, probed, "could not parse CHROMIUM_CANDIDATE_PATHS out of browser.ts")

		for _, path := range probed {
			require.Contains(t, dockerfile, path,
				"runner/src/tools/browser.ts probes %s at runtime, so the image build "+
					"must assert it too — otherwise the build passes and the run finds "+
					"no browser", path)
		}
	})
}

// TestRunnerDockerfile_DoesNotReturnAsAnOrphan keeps a second, unbuilt
// Dockerfile from reappearing as somewhere plausible-looking to "fix" the
// browser. A standalone runner image is a legitimate thing to want; it just
// has to be wired into compose or a publish workflow so it is exercised,
// rather than sitting on disk collecting fixes nothing ships.
func TestRunnerDockerfile_DoesNotReturnAsAnOrphan(t *testing.T) {
	path := filepath.Join("..", "..", "..", "runner", "Dockerfile")
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return
	}

	compose := readRepoFile(t, "../../../docker-compose.yml")
	publish := readRepoFile(t, "../../../.github/workflows/publish-production-images.yml")
	require.True(t,
		strings.Contains(compose, "runner/Dockerfile") || strings.Contains(publish, "runner/Dockerfile"),
		"runner/Dockerfile exists but nothing builds it. That is how the browser "+
			"install went missing: ADR-0008 moved the dispatch path to the combined "+
			"image and two fix attempts edited this file instead, shipping nothing. "+
			"Either wire it into docker-compose.yml or publish-production-images.yml, "+
			"or delete it.")
}

// chromiumCandidatePaths extracts the literal paths browser.ts probes, so the
// assertion above tracks that list rather than a copy of it that can go stale.
func chromiumCandidatePaths(t *testing.T) []string {
	t.Helper()

	source := readRepoFile(t, browserToolSource)
	_, after, found := strings.Cut(source, "const CHROMIUM_CANDIDATE_PATHS = [")
	require.True(t, found, "CHROMIUM_CANDIDATE_PATHS is no longer declared in %s", browserToolSource)
	block, _, found := strings.Cut(after, "]")
	require.True(t, found, "CHROMIUM_CANDIDATE_PATHS array is unterminated in %s", browserToolSource)

	var paths []string
	for _, match := range regexp.MustCompile(`'([^']+)'`).FindAllStringSubmatch(block, -1) {
		paths = append(paths, match[1])
	}
	sort.Strings(paths)
	return paths
}

func readRepoFile(t *testing.T, path string) string {
	t.Helper()
	content, err := os.ReadFile(path)
	require.NoError(t, err, "could not read %s", path)
	return string(content)
}

// TestTargetEnvVars_ForwardsTheAPIOriginOnlyWhenConfigured covers the second
// permitted origin (issue #150) at the seam where it reaches the runner.
//
// Emitting the variable unconditionally would be worse than not emitting it:
// TARGET_API_BASE_URL="" overrides the runner's same-origin default with a
// blank, and an empty configured origin is exactly the shape that silently
// disables a tool rather than failing loudly.
func TestTargetEnvVars_ForwardsTheAPIOriginOnlyWhenConfigured(t *testing.T) {
	withAPI := targetEnvVars(db.Project{
		BaseURL:           "https://example-math.test/",
		APIBaseURL:        "https://api.example-math.test",
		TargetEnvironment: "non_production",
	})
	require.Contains(t, withAPI, "TARGET_API_BASE_URL=https://api.example-math.test")

	sameOrigin := targetEnvVars(db.Project{
		BaseURL:           "https://example-math.test/",
		TargetEnvironment: "non_production",
	})
	for _, entry := range sameOrigin {
		require.NotContains(t, entry, "TARGET_API_BASE_URL",
			"an unconfigured API origin must be absent, not present and empty")
	}
}
