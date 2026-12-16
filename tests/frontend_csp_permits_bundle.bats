#!/usr/bin/env bats

# The production CSP is injected by a CloudFront function
# (infra/production/frontend.tf), so it exists in no local, dev or preview
# environment. Nothing the frontend suites run could observe it, and the only
# place it takes effect is the one place nobody is watching.
#
# That is not hypothetical. The header shipped without a `font-src` directive
# at all, so fonts fell back to `default-src 'self'` — which does not permit
# `data:`. Vite inlines any asset under its 4 KB assetsInlineLimit as a data:
# URI and had done so to a JetBrains Mono subset, so that face was blocked on
# every production page load, logging a CSP violation each time.
#
# What makes it worth a test rather than a one-line fix is that *which* asset
# gets inlined is decided by a byte-size threshold, not by intent. A dependency
# bump that trims a latin subset under 4 KB would break the primary typeface
# the same way, in production only, silently.
#
# So this derives the question from the built bundle instead of asserting that
# today's directive string looks right: whatever schemes the build actually
# emits, the deployed CSP must permit them.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# The value of the CSP the CloudFront function sets, as one line.
production_csp() {
  grep -oE 'value: "default-src[^"]*"' infra/production/frontend.tf \
    | head -n1 | sed 's/^value: "//; s/"$//'
}

# The directive governing a given fetch type, honouring the default-src
# fallback that caused the original bug.
csp_directive_for() {
  directive=$1
  csp=$(production_csp)
  found=$(printf '%s' "$csp" | tr ';' '\n' | grep -E "^[[:space:]]*${directive}[[:space:]]" || true)
  [ -n "$found" ] || found=$(printf '%s' "$csp" | tr ';' '\n' | grep -E '^[[:space:]]*default-src[[:space:]]' || true)
  printf '%s' "$found"
}

@test "the production CSP is parseable and locked to 'self' by default" {
  csp=$(production_csp)
  [ -n "$csp" ] || { echo "could not extract the CSP value from infra/production/frontend.tf" >&2; return 1; }
  printf '%s' "$csp" | grep -q "default-src 'self'"
}

@test "the production CSP permits every URL scheme the built bundle uses for fonts" {
  # Every stylesheet, not the first one: vite code-splits CSS per route, and
  # picking one chunk made an earlier draft of this test pass by inspecting a
  # page bundle that happened to declare no fonts at all.
  css=$(ls frontend/dist/assets/*.css 2>/dev/null)
  if [ -z "$css" ]; then
    skip "frontend/dist is not built, so there is no bundle to check against the CSP. CI builds it in the 'frontend build (vite build)' step before this suite runs, so this skips only on a developer machine; run 'npm --prefix frontend run build' to close it locally."
  fi

  # One @font-face per line, then the absolute schemes each one fetches.
  # A relative url(/assets/…) has no scheme and is covered by 'self'.
  schemes=$(cat $css | tr '}' '\n' | grep '@font-face' \
    | grep -oE 'url\(["'"'"']?[a-zA-Z][a-zA-Z0-9+.-]*:' \
    | sed -E 's/^url\(["'"'"']?//; s/:$//' | sort -u || true)

  allowed=$(csp_directive_for 'font-src')
  [ -n "$allowed" ] || { echo "no font-src and no default-src in the production CSP" >&2; return 1; }

  for scheme in $schemes; do
    printf '%s' "$allowed" | grep -q "${scheme}:" || {
      echo "the built bundle loads a font over '${scheme}:' but the production CSP does not permit it." >&2
      echo "  governing directive: ${allowed}" >&2
      echo "  That font is blocked in production and nowhere else — the CSP comes from a" >&2
      echo "  CloudFront function, so no local or preview environment applies it." >&2
      echo "  Vite inlines assets under assetsInlineLimit (4 KB) as data: URIs, so this can" >&2
      echo "  start happening from a dependency bump alone. Add '${scheme}:' to font-src in" >&2
      echo "  infra/production/frontend.tf." >&2
      return 1
    }
  done
}

# The check above is only meaningful if the bundle actually contains fonts.
# A build that emitted none would pass it vacuously while proving nothing —
# the same failure mode the checkov gate had when it scanned an empty mount.
@test "the built bundle contains font faces for the CSP check to be about" {
  css=$(ls frontend/dist/assets/*.css 2>/dev/null)
  if [ -z "$css" ]; then
    skip "frontend/dist is not built; the CSP-vs-bundle check above skipped for the same reason."
  fi
  count=$(cat $css | grep -c '@font-face' || true)
  [ "${count:-0}" -gt 0 ] || {
    echo "the built CSS declares no @font-face, so the CSP check above proves nothing." >&2
    return 1
  }
}

# Everything above reads the CSP *value* out of the heredoc. None of it looks at
# the JavaScript wrapped around that value, and that is where production
# actually went down: the commit adding font-src explained itself with `#`
# comment lines placed inside the heredoc. Terraform passes a heredoc through
# literally, so those lines were not comments — they were shipped to the edge as
# function source, where `#` is a syntax error. Every viewer response failed with
# FunctionExecutionError and app.discernive.com returned 503 until it was fixed.
#
# Nothing caught it. `terraform plan` cannot: the code is a valid HCL string
# either way, and the plan diff is just a changed string. CloudFront accepted the
# publish. The tests above kept passing, because the CSP value they extract was
# correct the whole time — the bug was in its neighbours.
#
# So parse it. Render the heredoc the way terraform will and hand the result to a
# JavaScript parser.

# The heredoc body, dedented, with terraform interpolation resolved to a
# representative value so the result is parseable JavaScript.
rendered_csp_function() {
  awk '/^  code    = <<-EOT$/{f=1;next} /^  EOT$/{f=0} f' infra/production/frontend.tf \
    | sed 's/^    //' \
    | sed 's/${local\.api_domain}/api.discernive.com/g'
}

@test "the CloudFront CSP function is syntactically valid JavaScript" {
  command -v node >/dev/null 2>&1 || skip "node is not available to parse the function source"

  rendered=$(rendered_csp_function)
  [ -n "$rendered" ] || {
    echo "could not extract the function body from infra/production/frontend.tf." >&2
    echo "  If the resource was reformatted, update rendered_csp_function() — do not" >&2
    echo "  delete this test. It is the only thing standing between a stray non-JS line" >&2
    echo "  and a total frontend outage." >&2
    return 1
  }

  printf '%s\n' "$rendered" > "$BATS_TEST_TMPDIR/csp-function.js"

  node --check "$BATS_TEST_TMPDIR/csp-function.js" 2>"$BATS_TEST_TMPDIR/parse-err" || {
    echo "the CloudFront function in infra/production/frontend.tf is not valid JavaScript." >&2
    echo "  This deploys to the edge and runs on every single viewer response. A syntax" >&2
    echo "  error here returns 503 for the whole site, and neither terraform plan nor" >&2
    echo "  CloudFront's own publish step will tell you." >&2
    echo "  Most likely cause: an HCL-style '#' comment written inside the heredoc." >&2
    echo "  JavaScript comments are '//'. Better still, put the prose in HCL above the" >&2
    echo "  resource, where it cannot reach the runtime at all." >&2
    echo "--- parser output ---" >&2
    cat "$BATS_TEST_TMPDIR/parse-err" >&2
    return 1
  }
}

# Parsing proves the function loads. It does not prove it still sets the header —
# a function that parses but returns early would satisfy the check above while
# serving no CSP at all.
@test "the CloudFront CSP function sets the header it is deployed to set" {
  command -v node >/dev/null 2>&1 || skip "node is not available to execute the function source"

  rendered_csp_function > "$BATS_TEST_TMPDIR/csp-function.js"

  run node -e '
    const fs = require("fs");
    const src = fs.readFileSync(process.argv[1], "utf8");
    const handler = new Function(src + "; return handler;")();
    const result = handler({ response: { headers: {} } });
    const header = result && result.headers && result.headers["content-security-policy"];
    if (!header || typeof header.value !== "string" || header.value === "") {
      console.error("the function returned no content-security-policy header value");
      process.exit(1);
    }
    process.stdout.write(header.value);
  ' "$BATS_TEST_TMPDIR/csp-function.js"

  [ "$status" -eq 0 ] || {
    echo "the CloudFront function did not set a content-security-policy on the response." >&2
    echo "$output" >&2
    return 1
  }

  # The header it emits at runtime must be the same one the checks above read
  # statically, or those checks are describing a string that never ships.
  [ "$output" = "$(production_csp | sed 's/${local\.api_domain}/api.discernive.com/g')" ] || {
    echo "the header the function emits is not the value the other tests inspect." >&2
    echo "  emitted:   $output" >&2
    echo "  inspected: $(production_csp)" >&2
    return 1
  }
}
