#!/usr/bin/env bats
# Every package the runner's *runtime* source imports must be declared in
# runner/package.json's `dependencies`, not `devDependencies`.
#
# Why this needs its own test: nothing else in the suite can see the bug.
# backend/cmd/dispatcher/Dockerfile builds the runner with `npm ci` and then
# `npm prune --omit=dev`, so a runtime import that is only a devDependency is
# deleted from the image while every local check still passes — `tsc` resolves
# types from devDependencies happily, and vitest runs against a full
# node_modules that still has the package installed. The failure appears for
# the first time inside a freshly built container, as a MODULE_NOT_FOUND at
# run time.
#
# That is exactly how it arrived: `ajv-formats` has always been declared under
# devDependencies while src/phases/capability-map-validator.ts and
# src/phases/testing-output-schema.ts require it at run time. It survived
# `npm prune --omit=dev` only because @anthropic-ai/claude-agent-sdk — a
# production dependency — pulled it in transitively. Removing that SDK
# (docs/adr/0020-one-agent-runtime.md) removed the accident holding it in, and
# every run in the built image died with:
#
#   Error: Cannot find module 'ajv-formats'
#   Require stack: /app/runner/dist/phases/capability-map-validator.js
#
# The misplacement predates the removal; only the transitive cover was new.
#
# Both of those files reach the package through `createRequire(...)('...')`
# rather than a static import, which is why a type-checker was never going to
# catch it — the specifier is a string argument, not an import binding.
#
# Run with: bats tests/runner_runtime_dependencies.bats
# No network, no install, no container — pure source-and-manifest inspection.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

# Scans runner/src for the packages runtime code imports, and reports any that
# `dependencies` does not declare.
#
# Excluded, because none of it ships in the pruned image:
#   *.test.ts, src/test/     — test code and its setup
#   **/testdata/**           — sample repos that exist to be *read* as input
#                              (they import express/stripe/vue-router and are
#                              never executed by the runner)
#
# Specifiers are matched with a strict charset so that the word "from" inside
# a comment or an error string cannot masquerade as an import, and `node:`
# builtins and relative paths are skipped.
runtime_imports_not_in_dependencies() {
  python3 - <<'PY'
import json, re, pathlib, sys

root = pathlib.Path('runner')
pkg = json.loads((root / 'package.json').read_text())
deps = set(pkg.get('dependencies', {}))

SPEC = r"[@A-Za-z0-9._/-]+"
LINE_PATTERNS = [re.compile(p) for p in (
    rf"^\s*import\s[^'\"]*from\s*['\"]({SPEC})['\"]",
    rf"^\s*import\s*['\"]({SPEC})['\"]",
    rf"^\s*export\s[^'\"]*from\s*['\"]({SPEC})['\"]",
)]
REQUIRE_PATTERN = re.compile(rf"require\(\s*['\"]({SPEC})['\"]\s*\)")

found = {}
for path in sorted((root / 'src').rglob('*.ts')):
    rel = path.relative_to(root).as_posix()
    if path.name.endswith('.test.ts') or rel.startswith('src/test/') or '/testdata/' in rel:
        continue
    text = path.read_text()
    specs = REQUIRE_PATTERN.findall(text)
    for line in text.splitlines():
        for pattern in LINE_PATTERNS:
            match = pattern.search(line)
            if match:
                specs.append(match.group(1))
    for spec in specs:
        if spec.startswith('.') or spec.startswith('node:'):
            continue
        name = re.match(r'^(@[^/]+/[^/]+|[^/]+)', spec).group(1)
        found.setdefault(name, set()).add(rel)

missing = {name: sorted(files) for name, files in found.items() if name not in deps}
for name, files in sorted(missing.items()):
    print(f"{name} imported by {', '.join(files)}")
sys.exit(1 if missing else 0)
PY
}

@test "every package runner runtime source imports is a production dependency" {
  run runtime_imports_not_in_dependencies
  if [ "$status" -ne 0 ]; then
    echo "These packages are imported by runner runtime source but are not in" >&2
    echo "runner/package.json's \"dependencies\". \`npm prune --omit=dev\` in" >&2
    echo "backend/cmd/dispatcher/Dockerfile deletes them from the built image," >&2
    echo "so every run fails there with MODULE_NOT_FOUND while local checks pass:" >&2
    echo "$output" >&2
    return 1
  fi
}

# A companion assertion with a different failure mode: the scan above is only
# as good as its file walk, so pin the one package that actually regressed.
# If a future edit narrows the walk and silently stops looking at
# src/phases/, this still fails.
@test "ajv-formats is declared under dependencies, not devDependencies" {
  run python3 -c "
import json
pkg = json.load(open('runner/package.json'))
assert 'ajv-formats' in pkg['dependencies'], 'ajv-formats missing from dependencies'
assert 'ajv-formats' not in pkg.get('devDependencies', {}), 'ajv-formats still in devDependencies'
"
  if [ "$status" -ne 0 ]; then
    echo "$output" >&2
    return 1
  fi
}
