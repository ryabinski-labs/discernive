#!/usr/bin/env bash
set -euo pipefail

# scripts/update-models.sh
# Entrypoint for updating and validating Gemini models.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

node "$SCRIPT_DIR/update-models.mjs" "$@"
