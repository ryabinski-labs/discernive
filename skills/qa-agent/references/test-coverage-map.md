# Test Coverage Map

Use this reference when writing regression tests for confirmed defects, auditing missing critical-path coverage, and filing `[Test]` issues for coverage that cannot be added during the QA run.

## Workflow

1. Inventory test frameworks already present in the repo.
2. List critical workflows from the QA test map, plus specialist-confirmed follow-up tests when reviews are delegated.
3. Search tests for each workflow by route, component, endpoint, command, model, fixture, and user-visible copy.
4. Mark each workflow `covered`, `partial`, or `none`.
5. Write regression tests for confirmed defects. Recommend or file `[Test]` issues for missing critical-path coverage that cannot be added during the QA run.

## Coverage Table

Use this table in the final QA report:

| Workflow / Control | Risk | Existing Tests | Status | Recommended Test | Issue |
| --- | --- | --- | --- | --- | --- |
| `<login rate limiting>` | `<credential stuffing>` | `<tests/auth/...>` | `<partial>` | `<integration test for lockout>` | `<url>` |

Status definitions:

- `covered`: test exercises the important behavior and would fail on a meaningful regression.
- `partial`: adjacent tests exist, but they miss the risky assertion, role, state transition, or integration boundary.
- `none`: no relevant automated test found.

## Search Hints

Use `rg` across likely names:

```bash
rg -n "login|signin|auth|session|password reset|magic link|checkout|billing|role|permission|tenant|export|delete" .
rg --files | rg "(__tests__|tests|spec|test|playwright|cypress|e2e)"
```

Also inspect CI config so skipped suites and required checks are visible.

## Regression Test Quality Bar

Each written regression test or `[Test]` issue should specify:

- test type: unit, integration, end-to-end, contract, or a specialist-recommended test type
- existing framework to use
- suggested file location
- setup/fixtures
- assertions
- bug or risk it would catch

Avoid generic coverage goals. A good recommendation names the failure mode.
