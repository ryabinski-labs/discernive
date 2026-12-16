# QA Agent Skill

Use this skill when you want Codex to act as a QA agent: start the product locally with Podman by default, falling back to Docker only when needed, launch mobile apps in an emulator/simulator and drive them end to end on-device, run end-to-end tests, exercise functional workflows, verify links, test email-backed flows with a safe test inbox or email preview tool, test Stripe-backed payment and billing flows through Stripe sandbox, collect evidence, write regression tests for confirmed defects, and file detailed GitHub issues.

The skill owns QA orchestration and functional verification. Specialist quality lanes are delegated:

- Visual QA: `~/.claude/skills/visual-qa-agent`
- UX/CX quality when applicable: `~/skills/ui-ux-cx-engineer`
- Performance review: `~/skills/performance-engineer`
- Security review: `~/skills/security-engineer`
- Email-dependent E2E flows: product-documented test inbox, fake SMTP service, provider sandbox, or email preview tool.
- Stripe-backed payment and billing flows: Stripe sandbox/test mode only.

## How to Invoke

Reference the skill by name in your prompt:

```text
Use $qa-agent to test this product end to end and file GitHub issues for confirmed bugs.
```

Useful prompt examples:

```text
Use $qa-agent to QA this repo's web app locally. Start it with Podman when possible, run E2E tests, use the documented test inbox for magic-link flows, and file GitHub issues for confirmed defects.
```

```text
Use $qa-agent to test the checkout flow and API validation. Delegate visual QA, performance, and security findings to the specialist skills.
```

```text
Use $qa-agent on this PR. Focus on regressions and file GitHub bugs for confirmed failures.
```

## What the Agent Does

The agent will:

- Inspect the repository to understand the product, features, and how to run it.
- Always attempt to start a local test environment with Podman for E2E QA, falling back to Docker only when Podman is unavailable, incompatible, or explicitly unsupported by the repo; record the blocker before falling back if neither path works.
- Run existing E2E tests, or create focused throwaway Playwright checks when no E2E suite exists.
- For mobile apps, boot an Android emulator or iOS simulator, build/install/launch the app against the local test backend, and drive every primary workflow end to end on-device using the repo's mobile E2E harness (Detox, Maestro, Appium, Espresso, XCUITest, Flutter integration_test) or a focused throwaway flow — never stopping at a build, install, or launch-only smoke check.
- Use the product's documented test inbox, fake SMTP service, provider sandbox, or email preview tool for magic links, verification emails, password resets, invites, receipts, alerts, unsubscribe flows, and other email-dependent tests.
- Use Stripe sandbox/test mode for all Stripe functionality when Stripe is present, including checkout, subscriptions, billing portal, webhook fulfillment, refunds, cancellations, retries, and failure states within scope.
- Write regression tests for confirmed defects using the repo's existing test framework before filing or finalizing the finding when feasible.
- Build a QA test map covering core workflows, edge cases, navigation, links, and failure paths.
- Create `[N]` realistic scenarios covering every major capability, define success criteria and a consistent evaluation method before testing, record evidence for every outcome, fix misses, rerun affected scenarios, and rerun the complete set until all scenarios meet the original quality bar.
- Test worst-case realistic scenarios instead of stopping at the happy path, combining stressors such as constrained mobile usage, long/awkward input, validation errors, stale sessions, slow dependencies, retries, refresh/back navigation, and permission boundaries.
- Use Playwright in headless mode for browser-based functional QA across desktop and mobile.
- Invoke `~/.claude/skills/visual-qa-agent` for thorough visual QA of browser-rendered products, passing screenshots, routes, workflows, viewport evidence, and functional symptoms that may have a visual root cause.
- Inventory and click visible enabled interactive controls in the tested workflows.
- Verify behavior with screenshots, console/network logs, API responses, CLI output, server logs, and test output.
- Use bundled QA tooling when appropriate:
  - `scripts/qa_browser_probe.mjs` for screenshots, console/page errors, request failures, and first-pass route discovery.
  - `scripts/link_audit.mjs` for rendered DOM link discovery and HTTP status verification.
  - `scripts/a11y_audit.mjs` for axe-core evidence, with visual interpretation delegated to the visual QA agent when applicable.
  - `scripts/layout_probe.mjs` for layout evidence, with interpretation delegated to the visual QA agent.
  - `scripts/issue_body_from_finding.mjs` for issue-body drafts from structured findings.
- Delegate visual QA to `~/.claude/skills/visual-qa-agent`.
- Delegate UX/CX quality to `~/skills/ui-ux-cx-engineer` when applicable.
- Delegate performance review to `~/skills/performance-engineer`.
- Delegate security review to `~/skills/security-engineer`.
- Reproduce suspected bugs before filing issues.
- Search for duplicate GitHub issues when possible.
- File GitHub issues with environment details, steps to reproduce, expected and actual results, evidence, severity, impact, and the regression test path or blocker.
- Provide a final QA report covering environment startup, E2E results, issues filed, component coverage, navigation/link results, delegated specialist findings, test recommendations, blockers, and untested areas.

## What to Provide

For best results, include:

- The product or workflow you want tested.
- Any required local setup steps, test accounts, or safe seed data.
- Whether the agent may install dependencies or run local services.
- Which safe test email mechanism is available for email-dependent tests.
- Which Stripe sandbox/test credentials, webhook forwarding path, or documented test fixtures are available for Stripe-backed flows.
- Whether GitHub issue filing is allowed, or whether you only want a report.
- Any areas that are off-limits, especially production data, payments, email/SMS, third-party systems, or live customer data.

## Files

- `SKILL.md`: Agent-facing workflow and operating rules.
- `references/bug-report-template.md`: GitHub issue format used for filed bugs.
- `references/test-recommendation-template.md`: GitHub issue format used for `[Test]` recommendations.
- `references/qa-session-state.md`: Standard session folder, finding JSON, and evidence organization.
- `references/triage-rubric.md`: Filing, grouping, severity, and title guidance.
- `references/test-coverage-map.md`: Coverage-map workflow and table format.
- `references/tool-runbook.md`: Commands and usage notes for bundled scripts.
- `scripts/`: Reusable QA automation helpers.
- `agents/openai.yaml`: UI metadata for the skill.
