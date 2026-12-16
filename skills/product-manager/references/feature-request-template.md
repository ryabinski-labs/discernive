# Feature Request Template

Use this structure for GitHub issues filed by `product-manager` when converting competitive research, market signals, or customer findings into a new feature proposal.

Title format: `[Feature]: <specific outcome-oriented title>` (e.g. `[Feature]: One-click CSV import for new accounts`). Avoid vague titles like "improve onboarding".

```markdown
## Summary

<One or two sentences: the user problem and the proposed feature.>

## Source

- Research pass: <date and short label, e.g. "2026-05 SMB competitor scan">
- Signal types: <competitive scan | review mining | customer interview | support tickets | market trend | analytics>
- Citations:
  - <Source title> — <URL>
  - <Source title> — <URL>
- Parent research issue: <#N if filed>

## Target User & Job-to-be-Done

- Primary user: <role / segment / persona>
- Job-to-be-done: <When ____, I want to ____, so I can ____.>
- Frequency / severity: <how often this need arises and how painful it is today>
- Current workaround: <how users solve this today, in this product or another>

## Competitive Context

| Competitor | How they handle this | Quality | Link |
|---|---|---|---|
| <Name> | <One-line description> | Full / Partial / Missing / Unclear | <URL> |
| <Name> | <One-line description> | Full / Partial / Missing / Unclear | <URL> |
| <Name> | <One-line description> | Full / Partial / Missing / Unclear | <URL> |

Gap type: <White space | Quality gap | Segment gap | Workflow gap | Emerging gap>

Why we are well positioned to capture it: <one or two sentences>

## Proposed Solution

<The shape of the feature, not the full design. 3-6 sentences. Note key UX moments and any technical surface that is load-bearing.>

## User Stories & Acceptance Criteria

- As a <user>, I want to <action>, so that <outcome>.
  - [ ] <Acceptance criterion — testable>
  - [ ] <Acceptance criterion — testable>
- As a <user>, I want to <action>, so that <outcome>.
  - [ ] <Acceptance criterion — testable>

## Success Metric

- KPI: <metric name and definition>
- Baseline: <current value, or "unknown — needs instrumentation">
- Target: <value and timeframe>
- Leading indicators: <earlier signals that will tell us it is working>

## Priority & Sizing

- Framework: <RICE | ICE | Weighted scoring>
- Reach: <users affected per period>
- Impact: <0.25 / 0.5 / 1 / 2 / 3, with rationale>
- Confidence: <% — and what would raise it>
- Effort: <person-weeks or T-shirt size>
- Score: <result>
- Assumptions that, if wrong, would change the ranking: <bullet list>

## Risks & Open Questions

- <Risk or open question, with owner if known>
- <Risk or open question>

## Out of Scope

- <Adjacent thing this feature is *not* solving — keep it tight>
- <Adjacent thing this feature is *not* solving>

## Notes

<Suspected dependencies, related issues/PRs, design references, prior art, or anything that helps the implementer get started faster.>
```

Keep the report factual and decision-ready. Cite sources rather than paraphrasing without attribution. Do not include credentials, private customer names without consent, or paywalled content excerpts in issue bodies.
