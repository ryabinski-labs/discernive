# Skill Bundle Changelog

All notable changes to the vendored skill bundle are recorded here. The
bundle version is a plain semver string (`bundle_version` in
`skills/bundle.json`) and is stamped on every report the platform produces
(PRD §8.3, docs/CONVENTIONS.md hard invariant — "Skill drift" risk R8).

## 1.1.0 — 2026-08-06

N1 enforcement ("the platform never files issues, opens PRs, or writes to
a customer repo") — `gh` on the build machine is authenticated as the
operator's own GitHub account, so this had to be enforced at both the tool
layer and the prompt layer before the runner makes any real SDK call.

- Annotated `skills/qa-agent/SKILL.md` §9 ("File GitHub Issues") as **out
  of scope** for this platform: a platform-annotation blockquote now marks
  every step in that section, including the `gh issue list`/`gh issue
  create` calls, as skipped for a platform run, and points to the runtime
  override in `runner/src/prompts/system/qa-agent.md` and the tool-layer
  denials in `runner/src/sdk/client.ts`. No other section of `qa-agent`
  changed; this is a documentation annotation, not a behavior change to
  the skill's non-platform use.
- Bumped `qa-agent`'s own `version` to `1.0.1` and recomputed its
  `SKILL.md` sha256 in `bundle.json` to match the amended file.
- Bumped `bundle_version` to `1.1.0` and `captured_at` to `2026-08-06`.

## 1.0.0 — 2026-08-05

Initial capture.

- Vendored `product-manager` from `~/.claude/skills/product-manager`
  (2 files: `SKILL.md`, `references/feature-request-template.md`).
- Vendored `qa-agent` from `~/.claude/skills/qa-agent` (14 files, including
  `references/triage-rubric.md`, the severity vocabulary the platform's
  scoring inherits verbatim per docs/PRD.md §7.2).
- Added `bundle.json` recording the bundle version, per-skill source path,
  per-file sha256, and this capture date.
- Every file's sha256 in `bundle.json` was computed from the file as
  committed here — see `backend/internal/skills` for the verifier.
