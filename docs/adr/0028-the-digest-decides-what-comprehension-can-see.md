# 0028 — The digest decides what comprehension can see, so it is ranked, bounded per file, and reported

Status: accepted

## Context

`runComprehensionPhase` pre-reads a bounded slice of the repository into its
prompt before the model starts. The intent, from PRD §7.1, is to seed the phase
with real content rather than make it discover everything through its own tool
calls. The comment on the pattern list said the list was "broad on purpose —
false positives just cost digest budget, false negatives cost comprehension."

Both halves of that sentence turned out to be load-bearing, and both failed.

**The list could not match a web interface.** `DIGEST_PATTERNS` held
`routes?/`, `controllers?/`, `handlers?/`, `commands?/`, `cli/`, `migrations?/`,
`docs/`, the manifests, and `*.yaml`. Every one of those is backend-, API- or
CLI-shaped. There was no `pages/`, `views/` or `screens/` pattern, so page
components were invisible. `routes?/` does not match `router/`, so a SPA's
route table was invisible. `commands?/` does not match `cmd/`, so a Go binary's
entry points were invisible — including the ones that start background jobs.

**The budget was spent in the wrong order.** `listRepoFiles()` ends in
`results.sort()`, so candidates arrive lexicographically. `.github/` sorts to
the front of essentially every repository. The loop read files in that order
until `used >= byteCap` and then broke.

On the example-math production target, at `DEFAULT_DIGEST_BYTE_CAP = 40_000`,
those two facts compose into an exact and reproducible outcome:

| # | file | bytes | cumulative |
|---|---|---|---|
| 1 | `.env.example` | 3,251 | 3,251 |
| 2 | `.github/actions/ensure-tfstate-bucket/action.yml` | 4,611 | 7,862 |
| 3 | `.github/workflows/ci.yml` | 2,163 | 10,025 |
| 4 | `.github/workflows/compute.yml` | 5,625 | 15,650 |
| 5 | `.github/workflows/deploy.yml` | 18,543 | 34,193 |
| 6 | `.github/workflows/dns.yml` | 3,307 | 37,500 |
| 7 | `backend/go.mod` | truncated to 2,500 | 40,000 — break |

Seven files, six of them CI/CD YAML. Not one route handler, not one page, not
one line of documentation. `deploy.yml` alone took 46% of the budget.

Run `085edab6` (2026-08-16) then mapped 48 capabilities, **every one of them
`api:` or `background:` and not one `web:`**, against a product with twenty page
components; independent discovery found 83 entry points the map did not have,
and recall was 0%. Run `6439d01a`, on the same commit, mapped 69 and scored 65%.
That spread is the same enumeration variance `docs/m0-gates.md` records behind
NFR-9 (five identical target-web runs enumerating 15/15/26/26/27 capabilities)
and behind target-web's NFR-14 of 0.61. It was read as model nondeterminism. It
is at least partly the digest: handed six CI workflows, the phase discovers a
product through unaided `Glob`/`Grep`, and what it reaches differs every run.

None of this was visible from a report. `RepoDigest.filesRead` was computed and
then dropped on the floor — not in the phase result, not an event, not in the
report. A run could say "83 comprehension misses" while nothing anywhere said
what the model had been given to work with.

## Decision

> **What the digest reads is a product decision, not an artifact of `sort()`.
> It is ranked by how much a file says about what the product does, bounded per
> file so no one file can take the budget, and reported so a starved digest is
> visible.**

Three changes, in `runner/src/phases/comprehension.ts`:

**`DIGEST_TIERS` replaces the flat `DIGEST_PATTERNS`.** Seven tiers, consumed in
order: what the product says about itself (README, `.well-known` capability
manifests, OpenAPI, GraphQL schema) → where it can be entered (`router/`,
`routes/`, `cmd/`, `commands/`, `cli/`, `index.html`) → the interface itself
(`pages/`, `views/`, `screens/`, Next.js `app/**/page|layout|route`) → what the
entry points do (`controllers/`, `handlers/`) → shape (`package.json`, `go.mod`,
`cargo.toml`, `.env.example`, `migrations/`) → prose (`docs/`) → deployment
config (`*.yaml`). Within a tier, lexicographic, so the result stays
deterministic. A file matching several tiers takes its best one.

**`DIGEST_EXCLUSIONS` keeps tests out.** `*_test.go`, `*.test.*`, `*.spec.*`,
`tests/`, `__tests__/`, `testdata/`. Ten of the twenty-four files under
example-math's `backend/internal/routes/` are tests, and a test describes the
product's checks rather than its capabilities. The session can still open any
of them with its own tools; this governs only what the platform pre-reads.

**`DEFAULT_DIGEST_FILE_BYTE_CAP = 6_000`, and `DEFAULT_DIGEST_BYTE_CAP` rises
from 40,000 to 120,000.** The per-file cap is what stops one long file ending
the loop for everything ranked below it. The raise is necessary rather than
incidental: example-math's tier-1 and tier-2 files alone exceed 40 KB, so ranking
alone would have fixed *which* files were starved without fixing *that* they
were. The extra ~80 KB is roughly 20k tokens on a single comprehension call —
cents against a run that costs dollars, and `runner/src/budget.ts` still governs
the ceiling.

`ComprehensionPhaseResult` gains `digest_files_read`, the files in the order
they were read.

## What this deliberately does not do

**It does not make the digest exhaustive.** It is still bounded, and on a large
repository it will still stop early. The claim is that it stops after the route
tables and the pages rather than before them.

**It does not change what the model is asked to do.** `CHECKPOINT_PROTOCOL` and
`buildTaskPrompt` are untouched. This changes the input, not the instruction.

**It does not surface `digest_files_read` in the report.** The field exists on
the phase result and stops there. Rendering it beside "comprehension misses" is
the obvious next move and a separate change — a reader who sees 83 misses should
be able to see that the digest read seven files, and today they still cannot.

**It does not claim to fix NFR-9 or NFR-14.** Those are measured from committed
fixtures captured before this change. Whether enumeration variance narrows is an
empirical question that needs a re-capture (`make record`) and a re-run of
`make gates`. This ADR asserts a mechanism, not a result.

## Alternatives rejected

**Sort the flat list by pattern index instead of introducing tiers.** This is
the same idea with the ranking hidden in list order, where the next person to
append a pattern silently changes priority. Tiers make the rank explicit and
reviewable, which is the property that failed here.

**Drop `*.yaml` from the list entirely.** Deployment config is real signal about
what surfaces exist and what environment they need — example-math's `deploy.yml`
genuinely describes the product's serving paths. The defect was never that CI
config was read; it was that it was read *first, and instead of everything
else*. Last tier keeps the signal and removes the harm.

**Raise only the byte cap.** Cheapest change, and it treats the symptom. At any
budget, lexicographic order spends the first slice of it on `.github/`, and no
budget makes a pattern list match a `pages/` directory it has no pattern for.

**Let the model find everything itself and delete the digest.** Defensible —
the session has `Read`/`Glob`/`Grep` and is not limited to what it is handed.
But that is precisely the condition run `085edab6` ran under, and it produced a
map with no web surface at all. An unaided search is exactly the thing that
varies run to run; the digest exists to make the starting point deterministic.

## Reversing this

Restore the flat `DIGEST_PATTERNS` array and `candidates = allFiles.filter(...)`
in `buildRepoDigest`, drop `fileByteCap`, and return
`DEFAULT_DIGEST_BYTE_CAP` to 40,000. Do not reverse it halfway by keeping the
tiers and dropping the per-file cap: with `deploy.yml` free to take 46% of the
budget, tier 3 is unreachable on any repository with a large workflow file, and
a ranked list that never reaches the interface is the state this replaced.
