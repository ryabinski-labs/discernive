# Bug Report Template

Use this structure for GitHub issues filed by `qa-agent`.

```markdown
## Summary

<One or two sentences describing the defect and user impact.>

## Environment

- Repo: <owner/name>
- Branch/commit: <branch and commit SHA>
- URL or entrypoint: <local/prod URL, command, API route, or screen>
- Browser/device/runtime: <Playwright + Chromium version, viewport (e.g. 1440x900 desktop, 390x844 mobile), OS, CLI/runtime version>
- Test data/account: <safe description only; no secrets>

## Severity

<Critical | High | Medium | Low>

## Steps to Reproduce

1. <Step>
2. <Step>
3. <Step>

## Expected Result

<What should happen.>

## Actual Result

<What actually happens. Include exact visible errors when useful.>

## Evidence

- Screenshot/video: <Playwright screenshot path(s); include desktop + mobile when applicable>
- Repro script: <path to the Playwright script that reproduces this, when applicable>
- Console/log output:

```text
<Short redacted excerpt>
```

- Network/API details:

```text
<Method, path, status, request shape, response excerpt when relevant>
```

## Impact

<Affected workflow, user role, user/business risk, and workaround if known.>

## Recommended Fix

<Concrete fix direction. Include the regression test that should prove the fix. For specialist-delegated findings, attribute the recommendation to that specialist.>

## Regression Test

- Path: <test file written, or blocker if no test could be written>
- Command: <focused test command run>
- Result: <expected failing assertion, pass/fail status, or blocker>

## Notes

<Suspected cause, related files, duplicate search terms, or regression range if known.>
```

Keep the report factual. Do not speculate unless clearly labeled as a suspected cause.
