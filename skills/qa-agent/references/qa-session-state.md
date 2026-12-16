# QA Session State

Use this reference when a QA run spans browser evidence, link checks, delegated specialist reviews, test coverage, and GitHub issue filing. Keep artifacts in one session folder so findings are reproducible and resumable.

## Folder Layout

Prefer this structure:

```text
/tmp/qa-agent/<project>-<timestamp>/
  session.json
  report.md
  findings/
    confirmed.json
    unconfirmed.json
    recommendations.json
  screenshots/
  traces/
  browser-probe/
  link-audit/
  a11y-audit/
  layout-probe/
  issue-bodies/
```

Use repo-relative paths for committed artifacts and absolute paths for temporary screenshots, traces, and raw evidence.

## `session.json`

Create or update this shape during longer QA runs:

```json
{
  "project": "<owner/repo or product name>",
  "startedAt": "<ISO timestamp>",
  "scope": "<what was tested>",
  "environment": {
    "branch": "<branch>",
    "commit": "<sha>",
    "baseUrl": "<url>",
    "containerTool": "<podman|docker|unavailable>",
    "startupCommand": "<command used to start local test environment>",
    "runtime": "<node/python/browser versions>",
    "auth": "<anonymous/authenticated/roles tested>"
  },
  "email": {
    "provider": "<fake-smtp|preview-route|provider-sandbox|test-inbox|unavailable>",
    "mailbox": "<test inbox address, preview URL, or unavailable>",
    "status": "<not-needed|ready|blocked>",
    "blockedReason": "<no safe test inbox, no email flow, etc.>"
  },
  "stripe": {
    "mode": "<not-needed|sandbox|blocked>",
    "webhookPath": "<local forwarding command, fixture path, endpoint, or unavailable>",
    "workflows": ["<checkout|subscription|billing-portal|refund|cancellation|failed-payment|webhook-fulfillment>"],
    "status": "<not-needed|ready|blocked>",
    "blockedReason": "<no sandbox credentials, no webhook forwarding path, no Stripe flow, etc.>"
  },
  "tools": [
    { "name": "qa_browser_probe", "command": "<command>", "output": "<path>" }
  ],
  "delegatedReviews": [
    { "skill": "visual-qa-agent", "path": "~/.claude/skills/visual-qa-agent", "status": "<not-started|complete|blocked>", "output": "<path or summary>" },
    { "skill": "ui-ux-cx-engineer", "path": "~/skills/ui-ux-cx-engineer", "status": "<not-started|complete|blocked>", "output": "<path or summary>" },
    { "skill": "performance-engineer", "path": "~/skills/performance-engineer", "status": "<not-started|complete|blocked>", "output": "<path or summary>" },
    { "skill": "security-engineer", "path": "~/skills/security-engineer", "status": "<not-started|complete|blocked>", "output": "<path or summary>" }
  ],
  "scenarioLoop": {
    "requestedCount": "<N from user or inferred>",
    "selectedCount": 0,
    "evaluationMethod": "<pass-fail|rubric name>",
    "successCriteria": ["<criterion defined before testing>"],
    "baselineConditions": {
      "browser": "<browser/version>",
      "viewport": "<desktop/mobile sizes>",
      "network": "<normal|throttled|offline condition>",
      "seedData": "<fixture or seed command>",
      "authState": "<anonymous/authenticated/role>"
    },
    "scenarios": [
      {
        "id": "scenario-001",
        "capability": "<major capability covered>",
        "role": "<role>",
        "initialState": "<preconditions and test data>",
        "steps": ["<realistic user/API/CLI step>"],
        "expected": "<expected end state>",
        "result": "<pass|fail|blocked>",
        "score": "<optional rubric score>",
        "evidence": ["<artifact path or command output reference>"],
        "failureFindingId": "<finding id when failed>",
        "affectedRerunResult": "<pass|fail|blocked|not-needed>",
        "finalFullRerunResult": "<pass|fail|blocked|pending>"
      }
    ],
    "finalCompleteRerun": {
      "commandOrMethod": "<command, script, or manual scenario pass>",
      "result": "<pass|fail|blocked>",
      "evidence": ["<artifact path>"]
    }
  },
  "coverageMap": [],
  "findings": [],
  "blockers": [],
  "untestedAreas": []
}
```

## Finding Object

Use a structured finding before drafting an issue:

```json
{
  "id": "qa-001",
  "lane": "Bug | Nav | Link | UI | UX | CX | Performance | Security | Test",
  "title": "<specific title>",
  "severity": "Critical | High | Medium | Low",
  "status": "confirmed | unconfirmed | recommendation | duplicate | not-filed",
  "source": "<screen, route, endpoint, or file>",
  "evidence": ["<screenshot path>", "<log excerpt path>", "<script path>"],
  "steps": ["<minimal deterministic step>"],
  "expected": "<expected behavior>",
  "actual": "<actual behavior>",
  "impact": "<user/business/security impact>",
  "recommendedFix": "<concrete fix direction>",
  "recommendedTest": "<test that would catch this>",
  "issueUrl": "<GitHub issue URL when filed>"
}
```

## Evidence Rules

- Keep raw evidence out of chat when it may contain secrets, tokens, private user data, or customer data.
- Redact sensitive values before creating issue bodies.
- Keep screenshots named by page and viewport.
- Preserve the command used to generate each automated artifact.
- If a run fails because the app cannot start, record the exact command and failure output as a blocker.
- Preserve scenario-loop evidence for passing and failing outcomes. Passing evidence is required so the final complete rerun can be compared against the original success criteria and baseline conditions.
