# QA Triage Rubric

Use this reference before filing GitHub issues. The goal is to file high-signal, actionable work rather than a large number of weak tickets.

## File Immediately

File an issue when all are true:

- The behavior is reproducible or supported by clear static evidence.
- The affected screen, workflow, endpoint, or file is specific.
- The user impact is concrete.
- The expected behavior is defensible from requirements, product intent, delegated specialist findings, or common platform conventions.
- The issue body includes enough evidence for another engineer to verify it.

## Report Only

Keep in the final QA report without filing when:

- The issue is a subjective specialist recommendation and the user did not ask for enhancement issues.
- The behavior is suspicious but not reproduced.
- The observed problem depends on missing credentials, unavailable services, or an environment blocker.
- The fix owner is unclear and the evidence is too thin to route.
- It duplicates an existing open issue.

## Grouping Rules

- Group repeated broken links by source page, broken external host, or shared root cause.
- Group visual QA findings only after confirmation by `visual-qa-agent`, and only when they affect the same component/system.
- Split delegated specialist findings by specialist lane and affected asset or workflow.
- Split test recommendations when they can be implemented independently.
- Do not combine a product bug and its regression-test recommendation unless the user explicitly wants a single issue.

## Severity

- Critical: data loss, payment failure, app-wide outage, or a critical delegated security/privacy finding.
- High: core workflow blocked, major feature unusable, serious delegated accessibility/security finding, or broken legal/billing/security-critical link.
- Medium: important workflow degraded with a workaround, non-critical broken internal link, visual/layout issue confirmed by `visual-qa-agent`, missing test for a high-risk path.
- Low: minor edge case, copy issue, specialist-confirmed cosmetic defect, broken archived/external non-critical link.

## Labels And Titles

Use title prefixes consistently:

- `[Bug]: <specific behavior>`
- `[Security]: <specific control failure>`
- `[UI]: <screen/component visual defect confirmed by visual-qa-agent>`
- `[UX]: <workflow usability defect>`
- `[CX]: <journey touchpoint defect>`
- `[Performance]: <measured performance defect>`
- `[Nav]: <navigation/path defect>`
- `[Test]: add coverage for <behavior>`

Prefer labels that already exist in the repo. If labels are unknown, do not block filing on label creation.
