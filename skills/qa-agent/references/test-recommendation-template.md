# Test Recommendation Template

Use this structure for `[Test]` GitHub issues filed by `qa-agent` when recommending a regression test for a confirmed bug or a missing test for critical functionality.

```markdown
## Summary

<One or two sentences: what behavior should be tested and why it matters.>

## Trigger

<Why this test is being recommended. Pick one and fill in:>

- Regression for confirmed bug: #<issue-number> — <one-line bug description>
- Missing coverage for critical workflow: <workflow name> (marked `none` / `partial` in the coverage map)
- Recurring regression area: <area> (previous incidents: #<num>, #<num>)
- High-risk surface with no coverage: <auth | permissions | payments | migrations | public API | background job | other>

## Risk if Untested

<Concrete user/business impact if this behavior breaks unnoticed: data loss, unauthorized access, payment failure, broken core workflow, etc.>

## Recommended Test

- Type: <unit | integration | end-to-end | contract | visual regression>
- Framework: <existing framework already used in the repo, e.g. pytest, vitest, Playwright, Cypress>
- File location: <suggested path next to existing peers, e.g. `tests/auth/test_magic_link.py`>
- Setup / fixtures: <DB seed, auth state, mocked external services, feature flags>
- Assertions: <the user-visible behavior to assert; not implementation details>

## Reproduction / Scenario

1. <Setup step>
2. <Action>
3. <Expected observable outcome to assert>

## Notes

<Existing tests that cover adjacent behavior, helpers/factories that can be reused, gotchas (flakiness, timing, fixtures), and any links to related PRs or commits.>
```

Keep recommendations tied to real risk. Do not file tests purely to raise coverage numbers — every `[Test]` issue should answer "what real failure would this catch?"
