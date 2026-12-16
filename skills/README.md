# skills

Vendored, pinned snapshot of the specialist skills the runner orchestrates
(`qa-agent`, `visual-qa-agent`, `performance-engineer`, `security-engineer`,
`persona-panel`, `critical-challenger`, `ui-ux-cx-engineer`, `product-manager`,
`audit-marketing-claims`, `issue-maintainer`, `agentdraft-email`), plus `bundle.json`
(the pinned version manifest) and `CHANGELOG.md`.

Skills are **never** read live from `~/.claude/skills` in production — a skill edit
must not silently change every customer's scores. The runner mounts this directory
read-only via `settingSources`, and every report stamps the bundle version.

Currently vendored: `product-manager` and `qa-agent` (including qa-agent's
`references/triage-rubric.md`, the severity vocabulary the platform's scoring
inherits verbatim). The remaining skills listed above land with the tasks that
wire up their dimensions.

## Layout

```
skills/
  bundle.json        bundle_version, per-skill name/version/source_path, per-file sha256
  CHANGELOG.md        one entry per capture/update, with date and source
  product-manager/    vendored skill files, unmodified from source
  qa-agent/
```

## Loaders

- Go: `backend/internal/skills` — `Load()` parses `bundle.json`, verifies every
  listed file's sha256 against disk, and fails if a listed file is missing or
  an unvendored file is present under a skill directory. `Bundle.Version()`
  returns the bundle version for report stamping; `Bundle.SkillFile(name, path)`
  returns a skill file's contents or the sentinel `skills.ErrSkillNotFound`.
- TypeScript: `runner/src/skills.ts` — same contract (`loadBundle()`,
  `bundle.version`, `bundle.skillFile(name, path)` throwing `SkillNotFoundError`).

Both loaders resolve every path from `skills/` relative to the repo root. Neither
reads `~/.claude/skills` at run time — run `make record` (or re-copy by hand) and
bump `bundle.json` + `CHANGELOG.md` to pick up an upstream skill edit.

## Verifying the bundle

```
cd backend && go test ./internal/skills/...
```

