#!/usr/bin/env bats
# The production frontend publish workflow was removed with the decommissioned
# production stack. This test keeps the cross-file anti-drift invariant that is
# still true of the frontend Vite build: hashed output is emitted under assets/.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  VITE=frontend/vite.config.ts
}

@test "vite still emits its hashed output under the default assets/ build directory" {
  # Vite's default assetsDir is "assets"; reject any explicit override to a
  # different directory name.
  if grep -qE 'assetsDir:' "$VITE"; then
    grep -qE "assetsDir:\s*['\"]assets['\"]" "$VITE"
  fi
}
