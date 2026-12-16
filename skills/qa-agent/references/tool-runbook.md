# QA Tool Runbook

Use this reference when running the bundled scripts from this skill. Copy scripts into or run them from the skill directory as appropriate, but execute them against the product under test.

## Shared Playwright Install

The shared Playwright binary lives at `/private/tmp/node_modules/.bin/playwright`. `.zshrc` is expected to add `/private/tmp/node_modules/.bin` to `PATH`; when a shell does not load that PATH, invoke the absolute binary path directly.

The bundled Node scripts first use dependencies from the target repo, then from the skill directory, and finally from `/private/tmp/node_modules`.

## Browser Evidence

```bash
node /path/to/qa-agent/scripts/qa_browser_probe.mjs --url http://localhost:3000 --out /tmp/qa-agent/<project>/browser-probe
```

Use for first-pass route discovery, screenshots, console errors, page errors, failed requests, and desktop/mobile evidence.

## Link Audit

```bash
node /path/to/qa-agent/scripts/link_audit.mjs --url http://localhost:3000 --out /tmp/qa-agent/<project>/link-audit
```

Use after the app is running and key auth states are available. Run once unauthenticated and once with `--storage-state <file>` for authenticated surfaces.

## Accessibility Audit

```bash
node /path/to/qa-agent/scripts/a11y_audit.mjs --url http://localhost:3000 --out /tmp/qa-agent/<project>/a11y-audit
```

Requires `playwright` and `axe-core` in the target repo, skill directory, or shared `/private/tmp/node_modules` install. Treat critical and serious violations as likely defects; verify manually before filing.

## Layout Probe

```bash
node /path/to/qa-agent/scripts/layout_probe.mjs --url http://localhost:3000 --out /tmp/qa-agent/<project>/layout-probe
```

Use to collect automated layout evidence for `visual-qa-agent`. Do not file visual/layout findings from this heuristic alone because it can produce false positives.

## Issue Body Generation

```bash
node /path/to/qa-agent/scripts/issue_body_from_finding.mjs --type bug --input finding.json --out issue-bodies/bug.md
node /path/to/qa-agent/scripts/issue_body_from_finding.mjs --type test --input test-finding.json --out issue-bodies/test.md
```

Use this only after a structured finding has been reviewed and redacted.
