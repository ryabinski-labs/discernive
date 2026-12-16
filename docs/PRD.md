# PRD — Autonomous Product Testing & Scoring Platform

**Working name:** Testing Platform (naming to be run through `branding-manager` before launch)
**Status:** Draft v1 — for review
**Author:** Generated 2026-08-05
**Owner:** Project maintainers (see `MAINTAINERS.md`)

> **Amended 2026-08-19 — agent runtime.** This document was written against the
> Claude Agent SDK. The runner no longer uses it: `@anthropic-ai/claude-agent-sdk`
> was removed and the sole runtime is now Google's `@google/genai` against
> `gemini-3.1-pro-preview` (ADR 0018 added the second runtime, ADR 0020 removed
> the first, and the whole M0 fixture corpus was re-recorded on Gemini — see
> `docs/m0-capture-log.md`). §1, §2, §8.2 and §10 below carry the correction
> inline. **Nothing else about the architecture changed**: the Go control plane
> plus TypeScript runner sidecar split, and the reasons for it, survive the
> swap intact.

---

## 1. Summary

A hosted, multi-tenant SaaS that connects to a customer's GitHub repository, autonomously derives what the product *does*, then exercises every capability it finds — functionally, visually, experientially, for performance and for security — and returns a **scored, evidence-backed report with actionable remediation**. On re-test, it reports **score deltas and regression/fix status per capability** against the previous run.

The platform is built on an agent runtime behind a provider-neutral `SdkClient` seam — originally the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), now Google's [`@google/genai`](https://www.npmjs.com/package/@google/genai) driving `gemini-3.1-pro-preview` (ADR 0020) — and orchestrates a set of existing specialist skills (`qa-agent`, `visual-qa-agent`, `performance-engineer`, `security-engineer`, `persona-panel`, `critical-challenger`, `ui-ux-cx-engineer`, `product-manager`, `audit-marketing-claims`, `issue-maintainer`, `agentdraft-email`) rather than reimplementing their expertise.

### The one-sentence value proposition

> Point it at a repo; get back a graded, prioritized, evidence-backed quality report of your entire product — and a measurable improvement score every time you fix something.

### What makes this different from existing tools

| Existing category | What it does | What it misses |
|---|---|---|
| CI test runners (GH Actions, CircleCI) | Runs *tests the team already wrote* | Can't find what was never tested |
| Codegen QA tools (Codium, Qodo) | Generates unit tests | No end-to-end product judgment, no UX/docs axis |
| Synthetic monitoring (Checkly, Datadog) | Watches known flows in prod | Requires you to define the flows |
| Autonomous browser agents (Momentic, Octomind) | Records/replays UI flows | Functional only — no security, perf, docs, or intuitiveness scoring |

This platform's wedge is **breadth of judgment plus a longitudinal score**: it discovers the capability surface itself, judges each capability across seven independent quality dimensions, and makes improvement measurable run over run.

---

## 2. Confirmed product decisions

These were decided during scoping and are treated as fixed constraints for v1.

| Decision | Choice | Consequence |
|---|---|---|
| **How the product-under-test runs** | Both: platform spins it up from the repo (container-first), **and** accepts an optional already-deployed staging/preview URL | Container bring-up is the highest-risk reliability surface; the URL path is the reliability fallback |
| **Delivery model** | Hosted multi-tenant SaaS | Executing untrusted customer code becomes a **first-class security requirement**, not an afterthought |
| **Platform stack** | Per `fullstack-app`: Go backend, DynamoDB, Vue 3 + Vite pre-render, magic-link + WebAuthn, SES, SQS+Lambda, CloudFront+S3, Steada (Redis), Nightlamp (observability), light theme only | The agent runtime is TS/Python-only → requires a TypeScript runner sidecar (see §8.2). Still true after the runtime swap: `@google/genai` is likewise not a Go library |
| **Output scope** | Report + scores in UI; GitHub issue filing is **opt-in per run** and confirmed by the user; **never** writes code to the customer repo | `qa-agent`'s "fix all found errors" directive must be explicitly suppressed (see §7.4) |
| **Auth-email strategy** *(resolves OQ-3)* | Multi-tenant `agentdraft-email` via per-run sub-addressing | The FR-3.8 isolation mitigations become **hard launch requirements**, not recommendations. Cross-tenant isolation rests on correct recipient-tag filtering of one shared mailbox — see R9 |
| **Repo spin-up (Mode A) scope** *(resolves OQ-2)* | Build in M2, gated on a real repo corpus: **defer and market URL-only if automatic bring-up lands below 60%** | M1 ships on Mode B. The M2 exit criterion is a measured bring-up rate, not a subjective call |
| **Results-UI hierarchy** *(resolves OQ-6)* | Score leads; the fix list is one click away | Product Score + Coverage + delta-since-last-run is the hero element on both dashboard and report. Retention is driven by the score, so the score is the front door |
| **Capability Map editability** *(resolves OQ-4)* | User-editable, with per-capability provenance | Users may add, merge, rename, delete, and re-prioritize. Every capability carries `provenance: auto \| user_added \| user_edited \| user_removed`, and reports disclose the edit count — because an editable map means users can shape their own denominator (see FR-1.6, R11) |
| **Adversarial-repo defense** *(resolves OQ-5)* | In-scope for GA: injection hardening from M2, score-manipulation detection by GA | A score with commercial weight is a score worth gaming. Adversarial corpus becomes part of the reproducibility harness (§10.5, FR-6.6) |
| **Mobile scope** *(resolves OQ-7)* | v1 is web-only; native mobile deferred to v2 | N3 stands. Mobile-**web** rendering stays in scope via viewport emulation (D5, FR-3.1) — that is not a mobile-app capability and is not marketed as one |
| **Validation sequencing** *(adversarial review)* | Cheapest disconfirming evidence first: four hard M0 gates, plus a concierge pilot in parallel with M0–M1 | M0 grows to 3–4 weeks and gates on recall, score stability, finding stability, and cost (NFR-13…16). Demand, pricing, and OQ-6 are tested by hand in M0p instead of at M5. See §13 and R14 |
| **Recall vs. Coverage** *(adversarial review)* | Coverage is reported alongside an independent recall estimate; neither travels alone | Coverage divides by the model's own map, so it cannot detect a map that missed half the product. FR-1.8 enumerates surface mechanically; R13 is the risk it closes |
| **What D3 is scored from** *(adversarial review)* | `ui-ux-cx-engineer` heuristic rubric sets the number; `persona-panel` supplies finding candidates only | Honors the skill's own "hypotheses, not evidence" constraint at the arithmetic layer rather than only in labeling. Panels run per journey, not per capability — better methodology and materially cheaper (FR-4.4, R5) |
| **Scope preset budget ceilings** *(provisional-from-M0-measurement)* | Quick: `maxBudgetUsd` $6.00 / 120 turns / 20 min. Standard: `maxBudgetUsd` $8.00 / 400 turns / 90 min | Set by the product manager at pit stop 12 from the M0 live-capture measurements against `samples/target-web`, `target-api`, `target-cli` ($3.13-$4.46 per real comprehension+testing pair) — not an OQ-1 pricing decision, and not a claim that these are the *right* ceilings, only that they are no longer *below the cost of one real run* (the original Quick default, $2.00, was). `backend/internal/projects/scope.go`'s `scopePresets` table is authoritative; `frontend/src/utils/scopePresets.ts` mirrors it by hand. Expect both to move again once more M0/M0p cost data lands |

---

## 3. Problem statement

Teams ship products whose real quality surface is far larger than their test suite. The gaps that hurt most are the ones nobody owns:

1. **Undiscovered surface.** Features exist that no test covers and no one remembers. Coverage tools measure lines, not capabilities.
2. **Cross-dimensional blindness.** A feature can be functionally correct and still be undiscoverable, undocumented, slow, ugly, or insecure. These live in different tools, different teams, different reports — and are never scored together.
3. **"Is it intuitive?" is unmeasured.** Usability review is expensive, episodic, and rarely repeated on the same feature twice.
4. **Docs drift silently.** README and marketing claims describe a product that no longer exists. Nothing catches it.
5. **Improvement is unprovable.** After a quality sprint, nobody can say "we went from 61 to 78." There's no scoreboard.

### Why now

Agentic coding models can now read a repository, form a working model of a product, drive a real browser, and produce specific written judgment — the three capabilities this product requires, none of which existed reliably before.

---

## 4. Goals & non-goals

### 4.1 Goals (v1)

- **G1.** Ingest a GitHub repository and produce a **Capability Map** — a structured inventory of every user-facing capability, its entry points, its intended behavior, and its criticality.
- **G2.** Bring the product up in an isolated sandbox from the repo, or test an operator-supplied deployed URL.
- **G3.** Test every capability in the map across seven scored dimensions (§6.1), with reproducible evidence for every claim.
- **G4.** Specifically test **auth (signup/login, including email-dependent flows)** and **payments (Stripe sandbox)** end to end.
- **G5.** Emit a **0–100 score per capability** and a rolled-up **Product Quality Score**, each with an explicit confidence level.
- **G6.** For every score below target, emit **actionable, specific remediation** — file, route, or component named; expected behavior stated; fix sketched.
- **G7.** On re-test, show **per-capability deltas**, regressions, verified fixes, and new/removed capabilities.
- **G8.** A web UI to configure a project, watch a run live, read the report, and compare runs.
- **G9.** Optionally file findings as GitHub issues, with user confirmation, using the existing triage rubric.

### 4.2 Explicit non-goals (v1)

- **N1.** Writing code, opening PRs, or otherwise mutating the customer's repository. Read-only, plus opt-in issue creation.
- **N2.** Testing against production environments or with live payment/customer data. Hard-blocked (§10.4).
- **N3 *(confirmed — resolves OQ-7)*.** Native mobile app testing (Android/iOS emulator flows). `qa-agent` supports it, but macOS/Xcode runners inside a multi-tenant sandbox are a separate infrastructure product with their own licensing, isolation, and cost model — building it would compete directly with the core loop through M2–M5. **Deferred to v2**, revisited on evidence of demand, not on assumption. Note the boundary: mobile-**web** rendering *is* in scope (viewport emulation under D5 and the FR-3.1 worst-case matrix, and the persona panel's mandated mobile-only personas). v1 is marketed as web-only; mobile-web coverage is never described as mobile-app testing.
- **N4.** Load/stress testing at scale. Performance scoring in v1 is single-user latency, Core Web Vitals, bundle, and query analysis — not capacity testing.
- **N5.** Replacing real user research. `persona-panel` output is explicitly labeled as AI-simulated hypothesis generation, per that skill's own constraints.
- **N6.** Non-GitHub sources (GitLab, Bitbucket) — v2.
- **N7.** Self-hosted / on-prem deployment — v2+.

---

## 5. Users & use cases

### 5.1 Primary personas

| Persona | Job to be done | Success looks like |
|---|---|---|
| **Solo founder / small team lead** | "I have no QA. Tell me what's broken and what to fix first." | A ranked, actionable list on Monday morning |
| **Engineering manager** | "Prove quality is improving sprint over sprint." | A score trend line they can show leadership |
| **Contract/agency dev** | "Prove to my client that what I delivered is solid." | A shareable, evidence-backed report |
| **Pre-launch product owner** | "Is this ready to put in front of users?" | A go/no-go with the blockers named |

### 5.2 Core user journeys

**J1 — First run (cold start).**
Sign in (magic link) → connect GitHub App → pick repo → configure environment (env vars, seed command, test creds, optional staging URL) → choose scope & budget → Run. Watch the live phase timeline. Receive report in 20–90 min.

**J2 — Re-test after fixes.**
Open project → "Re-run" (or auto-trigger on push to `main`) → report shows Product Score 64 → 79, three findings verified fixed, one regressed, two new capabilities detected and scored.

**J3 — Act on findings.**
Open a finding → read evidence (screenshot, API response, log excerpt, repro steps) → click "File as GitHub issue" → review the pre-filled body → confirm → issue created and linked back to the finding.

**J4 — Compare & report out.**
Open the Compare view → select two runs → export PDF/shareable link of the delta report.

---

## 6. The scoring model (platform-owned core IP)

The specialist skills produce excellent prose findings but **no machine-readable scores**. Scoring is therefore platform-owned: skills are constrained to structured output via the Agent SDK's `outputFormat: { type: 'json_schema' }`, and the platform computes all scores deterministically from those structured findings. **Scores are never asked for as a free-form number from a model** — they are derived from the finding set by fixed arithmetic, so they are reproducible and auditable.

### 6.1 The seven dimensions

Every capability is scored on seven dimensions, each 0–5, each owned by a specific skill.

| # | Dimension | Weight | Owning skill | What it measures |
|---|---|---|---|---|
| D1 | **Functional correctness** | 30% | `qa-agent` | Does it do what it claims — happy path *and* worst-case/edge/compound conditions |
| D2 | **Reliability & error handling** | 10% | `qa-agent` | Graceful failure, validation, recovery, idempotency, state after interruption |
| D3 | **Usability & intuitiveness** | 15% | `ui-ux-cx-engineer` (scores) + `persona-panel` (finding candidates only — see FR-4.4) | Discoverability, cognitive load, first-run comprehension, friction |
| D4 | **Documentation quality** | 15% | Platform doc-auditor + `audit-marketing-claims` | Is it documented, findable, accurate, current, and sufficient to self-serve |
| D5 | **Visual quality & accessibility** | 10% | `visual-qa-agent` | Visual polish, hierarchy, design-system consistency, responsive behavior, a11y |
| D6 | **Performance** | 10% | `performance-engineer` | Interaction latency, Core Web Vitals, payload/bundle, query efficiency |
| D7 | **Security** | 10% | `security-engineer` | AuthZ/authN correctness, data exposure, input handling, secret hygiene |

> Weights are the platform default. **Weights are configurable per project** (e.g. an internal admin tool may zero out D5; a fintech may raise D7 to 25%). Any non-default weighting is stamped on the report so scores stay comparable only within a weighting profile.

**Why these weights.** The default weighting is a product opinion about what "quality" means, and it is the number that appears in every screenshot and every shared report — so it needs a stated basis rather than an assertion. The basis is **user-impact severity**: D1 carries 30% because a capability that does not work correctly cannot be redeemed by any other dimension, and functional defects are the only class that makes a product unusable outright. D3 and D4 carry 15% each — above the 10% floor — because they are the axes no competing tool scores (§1) and the axes where the platform's evidence is strongest (doc sufficiency is empirically tested, §7.4). D2, D5, D6, D7 sit at 10% because each degrades the experience without, on its own, defeating the product's purpose. D7's 10% is the most contestable choice in the table: security defects are catastrophic but rare, so a severity-weighted average understates them. The mitigation is that a Critical security finding forces D7 to 0 via the §6.2 anchors, which caps the capability score regardless of weight — and fintech-style products are expected to raise D7 explicitly.

> **This weighting is a hypothesis, not a finding.** It has not been validated against what actually causes products to fail their users. Revisit once the reference corpus is large enough to correlate dimension scores with real-world outcomes; until then, treat cross-product score comparison as directional.

### 6.2 Dimension score anchors (0–5)

Applied identically by every skill, enforced by schema:

| Score | Anchor |
|---|---|
| **5** | No findings. Meets or exceeds the best-practice bar for this dimension. |
| **4** | Only cosmetic/low findings. No user is blocked or meaningfully degraded. |
| **3** | One or more medium findings. Works, but with friction or a workaround required. |
| **2** | A high finding. A real user is meaningfully degraded or a core path is fragile. |
| **1** | Multiple high findings, or one that blocks a core path for a subset of users. |
| **0** | Critical: data loss, payment failure, auth bypass, or the capability is unusable. |

Severity vocabulary (Critical / High / Medium / Low) is inherited verbatim from `qa-agent`'s `references/triage-rubric.md` so platform output and the skill's own filing behavior never disagree.

> **Boundary sensitivity — a known defect in this design.** These anchors are a **step function on finding severity**, so the score is maximally sensitive exactly where model judgment is least stable: at the severity boundary. A single finding reclassified medium→high moves its dimension 3→2, which at D1's 30% weight is **6 points of CapabilityScore from one severity call**. Product Score damps this by averaging across criticality-weighted capabilities, but the sensitivity is real and it works directly against NFR-9.
>
> **M0 must resolve this before M1 begins.** Two candidate designs, to be decided on measured data rather than preference:
> - **Continuous penalty function** — dimension score as a smooth function of severity-weighted finding count (e.g. `5 − Σ severity_weightᵢ`, clamped), so a single reclassification moves the score by a fraction of a point instead of a full step. Loses the crisp verbal anchors, which are good for explainability.
> - **Hysteresis on transitions** — a dimension only crosses a boundary when the evidence crosses it by a margin, so borderline findings don't flip the score between runs. Preserves the anchors; adds state that must be explained in the report.
>
> If neither reaches NFR-9 on the M0 corpus, the fallback is **§6.3's confidence interval** — publish the range rather than pretending to a precision the method does not have.

### 6.3 Capability score

```
CapabilityScore = Σ (Dᵢ_score / 5) × Wᵢ × 100
```

Rendered 0–100 with a letter grade: **A** ≥90 · **B** 80–89 · **C** 70–79 · **D** 60–69 · **F** <60.

**Point estimate vs. interval.** A score is published as a bare number only if M0 demonstrates that it deserves to be one. If measured run-to-run variance (NFR-9) cannot be brought inside ±5 points by the §6.2 remedies, the platform publishes a **confidence interval** — "74 ±6, grade C" — rather than a point estimate. This is the honest rendering of a measurement with known variance, and it is consistent with how the rest of this document treats confidence (§6.4) and coverage. It costs some rhetorical force in the UI; a score that quietly wobbles between reports costs considerably more. The decision is made on M0 data, not in advance.

> **Decided 2026-08-19 — the interval is owed, and is now published.** M0 measured NFR-9 spreads of 11.89 / 10.71 / 11.89 points (step@1 / continuous@1 / hysteresis@1, worst archetype) against the 5-point target, so the condition above is met. Every score now renders as `87 ±5.95` with the letter grades its interval spans, and reverts to a bare number automatically for any strategy whose measured spread comes inside target. See [ADR 0034](./adr/0034-the-score-is-published-as-an-interval.md).

### 6.4 Confidence — the honesty guardrail

Every dimension score carries a confidence value. **This is not decoration; it governs rollup.**

| Confidence | Meaning | Rollup treatment |
|---|---|---|
| `tested` | Directly exercised with evidence | Counts fully |
| `partial` | Some sub-flows exercised, some blocked | Counts, flagged in UI |
| `inferred` | Judged from static analysis / code reading only | Counts at reduced weight (×0.6), always labeled |
| `blocked` | Could not test — missing creds, service unavailable, bring-up failed | **Excluded from the score and reported separately as a coverage gap** |

**A blocked capability never scores as passing.** The Product Score is always shown alongside a **Coverage %** (= tested-or-partial capabilities ÷ total capabilities). A 92 at 40% coverage is presented as materially weaker than a 78 at 95% coverage, and the UI will not display a Product Score without its Coverage figure attached.

#### 6.4.1 Coverage is not recall — the denominator problem

Coverage as defined above divides by `total_capabilities`, which is **the map the comprehension agent produced**. That makes it a measure of how much of the *model's own beliefs* were exercised, not how much of the *product* was exercised. **Coverage can read 100% while half the product is untested**, and nothing in the definition above would notice.

This matters more than any other measurement issue in this document, because Coverage is the honesty guardrail bolted to every score (UX-2), every export, and every shared report (FR-6.6) — and a reader will reasonably interpret "96% coverage" as "we looked at 96% of the product." Left unaddressed, the guardrail is the misleading part.

Two figures are therefore reported, never one:

| Figure | Definition | Answers |
|---|---|---|
| **Coverage %** | (tested + partial) ÷ mapped capabilities | "Of what we found, how much did we test?" |
| **Recall estimate %** | mapped capabilities ÷ (mapped + independently-discovered-unmapped) | "How much of the product did we find?" |

Recall is estimated by discovering capability surface **independently of the comprehension agent** (FR-1.8): route-table introspection on the running app, crawl of reachable authenticated and unauthenticated routes, OpenAPI/GraphQL schema enumeration, and CLI help-text parsing. Any reachable entry point with no capability in the map is a **comprehension miss**, reported as a first-class coverage gap alongside `blocked` capabilities and named in the report rather than aggregated away.

> Recall is an **estimate with a known floor**, not a truth. Independent discovery finds reachable surface; it cannot find capabilities that are unreachable in the test environment, gated behind absent third-party state, or expressed only as background jobs. The reported figure is therefore an **upper bound on how wrong the map is**, not a guarantee of completeness — and it is labeled as such. Reporting an imperfect recall estimate is strictly better than reporting a Coverage figure that silently assumes recall is 100%.

### 6.5 Product Quality Score

Capability scores roll up weighted by criticality, assigned during comprehension (§7.1):

| Criticality | Weight | Definition |
|---|---|---|
| Critical | 4 | Auth, payments, data integrity, primary value-delivery path |
| High | 3 | Core features most users touch |
| Medium | 2 | Secondary features |
| Low | 1 | Edge/admin/rarely-used |

```
ProductScore = Σ(CapScoreⱼ × CritWeightⱼ) / Σ(CritWeightⱼ)     // over reached, non-blocked, non-excluded capabilities
Coverage     = (tested + partial, on a dimension that reached the capability) / mapped_capabilities
Recall_est   = mapped / (mapped + unmapped_discovered)         // of the product, how much we found (§6.4.1)
```

> **Amended by ADR 0046.** Both qualifications above were added after the fact.
> The original formulas qualified Coverage's numerator by confidence alone and
> scoped ProductScore to "non-blocked, non-excluded", which was complete while
> every dimension ran against the running product. D4 broke that assumption:
> documentation is assessed by reading the mounted repository, so a capability
> on a surface the run never entered can return a truthful
> `documentation: tested`. Under the unamended formulas that single result put
> the capability into Coverage, gave it a score computed from its README, and
> removed it from the coverage-gaps list — the §6.4.1 failure, arrived at
> without a single incorrect number. A capability measured only on a dimension
> that did not have to reach it is **unreached**: reported as a coverage gap
> with the reason it was not reached, carrying no score of its own, and outside
> both figures above.

The report also surfaces seven **dimension rollups** across the whole product ("your Security is a C, your Docs are an F") — usually the most actionable view for a team lead.

### 6.6 Delta scoring & finding lifecycle

Longitudinal comparison depends on stable identity across runs.

**Capability identity.** Each capability gets a `capability_key`: a stable slug derived from its primary entry point (route pattern, CLI command, or API path) plus a normalized name — e.g. `web:/settings/billing:manage-subscription`. When a capability's entry point changes, the comprehension phase attempts a rename-match (name similarity + entry-point similarity + behavioral description similarity above threshold) and records `renamed_from`, preserving history. Unmatched keys are reported as **new** or **removed** rather than silently dropped.

**Finding identity.** Each finding gets a `fingerprint = hash(capability_key, dimension, finding_type, normalized_location)`. Location is normalized (route pattern not URL instance, component name not DOM path) so cosmetic churn doesn't reset history.

**Finding lifecycle states:** `open` → `fixed` (not reproduced in a later run where the capability was `tested`) → `regressed` (reappeared after `fixed`) · `wontfix` (user-dismissed, suppressed from future scores with an audit note) · `stale` (capability removed).

> A finding may only transition to `fixed` when its capability was `tested` in the new run. Findings under a `blocked` capability stay `open` — absence of evidence is never treated as evidence of a fix.

**The delta report shows:**
- Product Score change, with the contribution decomposed by capability and by dimension
- Capabilities improved / regressed / unchanged, ranked by score movement
- Findings verified fixed (with the run that fixed them), newly opened, and regressed
- Coverage change — including whether a score rise was earned or merely bought by testing less
- New and removed capabilities

---

## 7. Functional requirements

### 7.1 Phase 1 — Repository comprehension → Capability Map

**Inputs:** GitHub repo (read-only clone), optional user-supplied product description, optional URL of a public landing/docs site.

**Process.** A comprehension agent, guided by the `product-manager` skill, reads: README and `docs/`, route definitions and app entrypoints, API route handlers and OpenAPI/GraphQL schemas, CLI command definitions, DB schema/migrations, i18n string catalogs (an excellent capability signal), feature flags, existing test names, `package.json` scripts, `.env.example`, and CI config.

**Output — the Capability Map** (schema in Appendix A):

```
capability {
  capability_key, name, description,
  surface: web | api | cli | mobile | background,
  entry_points: [route | endpoint | command],
  user_roles: [...],
  criticality: critical | high | medium | low,
  intended_behavior,            // what it should do, derived from code + docs
  acceptance_criteria: [...],   // testable assertions
  doc_references: [...],        // where it's documented, if anywhere
  dependencies: [...],          // stripe, email, s3, third-party
  risk_notes
}
```

**Requirements:**
- **FR-1.1 (editable map — DECIDED, resolves OQ-4).** Present the Capability Map to the user for review before testing begins, on first run for a project. The user may add, merge, rename, remove, re-scope, or re-prioritize capabilities. Edits persist as project-level overrides and are re-applied on subsequent runs, surviving map regeneration unless the user resets them.
- **FR-1.2** Explicitly flag capabilities the map inferred but could not confirm ("found a `/admin/exports` route with no docs and no tests").
- **FR-1.3** Detect the auth mechanism (magic link, password, OAuth, WebAuthn, SSO) and the payment provider, and record what each will require to test.
- **FR-1.4** Detect and record all third-party dependencies that will need sandbox credentials or stubbing.
- **FR-1.5** On re-run, diff the new map against the stored one and surface added/removed/renamed capabilities before testing.
- **FR-1.6 (provenance & denominator integrity).** Editability means the user controls what gets scored, so the denominator must never be silently user-shaped:
  - **FR-1.6.1** Every capability stores `provenance` ∈ {`auto`, `user_added`, `user_edited`, `user_removed`} plus the editing actor and timestamp. Removals are **soft** — the capability is retained, excluded from scoring, and remains visible in the map's "excluded" section with the reason the user gave.
  - **FR-1.6.2** Every report renders the counts: capabilities scored, user-added, user-edited, user-excluded. A report where users excluded any capability says so on the score surface itself, not in a footnote.
  - **FR-1.6.3** Score deltas between runs are computed on the **intersection** of capability sets. If the map changed between runs, the delta is labeled as such and the excluded/added capabilities are named — a score that rose because capabilities were deleted must never read as improvement.
  - **FR-1.6.4** Excluding a capability marked `criticality: critical` requires an explicit confirmation and is recorded in the audit log.
- **FR-1.7 (edits as training signal).** User edits to the map are the highest-quality corpus for improving comprehension. Store them (per §10 retention, tenant-scoped) with the inference the model originally made, and feed the diff into the comprehension-accuracy metric in §12.
- **FR-1.8 (independent recall estimation — the map must be checked against the product, not trusted).** The comprehension agent must never be the only source of truth about what exists, because Coverage divides by its output (§6.4.1). After bring-up, the platform enumerates capability surface **by mechanism rather than by inference**:
  - **FR-1.8.1** Route-table introspection where the framework exposes it (Rails routes, Django URLconf, Next.js/Nuxt file-system routes, Go chi/gin route trees, Express stacks), plus a crawl of reachable routes in both authenticated and unauthenticated states.
  - **FR-1.8.2** API surface enumeration from OpenAPI/GraphQL schemas where served, and CLI surface from `--help` output where a CLI exists.
  - **FR-1.8.3** Every discovered entry point is matched against the Capability Map. Unmatched entry points are recorded as **comprehension misses** and reported as coverage gaps — named individually, not summarized.
  - **FR-1.8.4** The recall estimate and the miss list appear in the report and in the Score Integrity block (FR-6.6). A run whose recall estimate falls below a configurable floor (default 80%) is labeled **low-confidence map** on the score surface itself.
  - **FR-1.8.5** Comprehension misses are the primary input to the comprehension-recall metric (§12) and, unlike user edits (FR-1.7), are available from the very first run and require no user. This is what makes recall measurable in M0 rather than after launch.

### 7.2 Phase 2 — Environment provisioning

Two modes, both supported per §2:

**Mode A — Spin up from repo (default).** Follows `qa-agent`'s "Starting The Test Environment" procedure, adapted for the sandbox: inspect repo instructions → detect compose/Dockerfile/Makefile → start only local/test services from `.env.example` plus user-supplied env → run migrations and seed → wait for health.

> **Container-engine note.** `qa-agent` is Podman-first. Inside the platform's sandbox (§8.3) we run **rootless Podman in a gVisor-isolated pod** — which preserves the skill's default and happens to be the right security posture for untrusted code. Docker is not made available to the sandbox at all.

**Mode B — Deployed URL.** User supplies base URL, test credentials, and a signed attestation that it is a non-production environment. The repo is still cloned for comprehension and static analysis, but never executed.

**Requirements:**
- **FR-2.1** Support user-supplied env vars and secrets, stored encrypted (§10.2), injected only into the sandbox, and redacted from all logs, transcripts, and evidence artifacts.
- **FR-2.2** Timebox bring-up (default 15 min, configurable). On failure, capture the exact failing command and full output, then **fall back to Mode B if a URL was supplied**, otherwise proceed in static-only mode with every dynamic capability marked `blocked` — never silently skipped.
- **FR-2.3** Produce a **Bring-up Report** as a first-class output. If a product cannot be started from its own repo using its own documentation, that is itself a high-value finding scored against D4 (Documentation).
- **FR-2.4** Auto-detect and wire local test mail catchers (MailHog, Mailpit, Maildev, `smtp4dev`) when present in the compose file.
- **FR-2.5** Tear down the sandbox unconditionally at run end, including on crash/timeout, with a reconciliation sweep for orphans.

### 7.3 Phase 3 — Capability testing

For each capability in the map, the runner executes the test dimensions. Functional testing (D1/D2) is driven by `qa-agent` and always runs first — it produces the route map, screenshots, console/network logs, roles exercised, and evidence paths that every downstream specialist consumes as input.

**Requirements:**
- **FR-3.1 (worst-case bias).** Per `qa-agent`'s operating rules, testing must not stop at the happy path. Each capability gets at least one compound worst-case scenario (e.g. mobile viewport + long input + validation error + stale session + slow network).
- **FR-3.2 (evidence mandatory).** No finding is admitted without evidence: screenshot, HAR/network capture, log excerpt, API response, or test output. **Findings without evidence are dropped, not downgraded.**
- **FR-3.3 (unreproducible = not a bug).** Suspected issues that don't reproduce are recorded as `unconfirmed` observations, excluded from scoring, and shown in a separate section.
- **FR-3.4 (browser).** Use the `chrome-devtools` MCP server (headless) for live inspection, console/network capture, and device emulation; Playwright for scripted flows.
- **FR-3.5 (parallelism).** Specialist dimensions (D3–D7) run as parallel subagents over the shared functional evidence, since they are independent. Use the SDK's `agents` option, not sequential passes.

**A kind a finding may cite is a kind something produces.** FR-3.2 has always
named a log excerpt as admissible evidence, and until #212 nothing in the
runner could produce one: `log` sat in the schema beside `har` and `trace` as a
medium a finding's author could reasonably believe was available. `har` and
`trace` were removed rather than promised. `log` got its producer where the
runner already had the handle and had never read it — the browser console.
Uncaught exceptions, console errors and subresources that fail are captured on
every page-driving call and stored as `log` evidence, so a page that threw
while submitting is put in front of the model with an id to cite rather than
reaching it as a rendering that did not change. `console.log`/`info`/`debug`
are deliberately not captured, so an absent log is not evidence that a page ran
clean. See `docs/adr/0055-the-console-is-the-target-speaking-about-itself.md`.

#### 7.3.1 Auth testing (signup / login) — mandatory

- **FR-3.6** Every product's auth flows are tested end to end: signup, email verification, login, magic link, password reset, session expiry, logout, invalid-credential handling, and account-existence enumeration resistance.
- **FR-3.7 (email strategy, in priority order):**
  1. **The product's own local test inbox** (MailHog/Mailpit/etc.) — always preferred. Fastest, fully isolated, no external dependency.
  2. **A mail-catcher the platform injects** by overriding SMTP env vars to point at a per-run catcher inside the sandbox.
  3. **`agentdraft-email`** — used only when the flow requires real SMTP delivery and the product cannot be pointed at a catcher.
- **FR-3.8 (agentdraft multi-tenancy — DECIDED: sub-addressing).** The `agentdraft-email` skill operates a **single shared mailbox** behind one API key, so in a multi-tenant SaaS every tenant's magic links transit the same inbox. Path 3 ships on **per-run sub-addressing**, and because tenant isolation then rests entirely on correct filtering rather than on separate mailboxes, the following are **hard launch requirements** — path 3 stays disabled until every one passes, and flows needing it are marked `blocked`:
  - **FR-3.8.1** Each run is issued a unique recipient tag `agt_…+<tenant_id>_<run_id>@inbox.agentdraft.io`; tags are never reused across runs.
  - **FR-3.8.2** The `AGENTDRAFT_API_KEY` lives **only in the control plane**. It is never present in a sandbox, a runner environment, an agent prompt, a log line, or a stored artifact. The `agentdraft-email` skill is **not** made available to sandbox agents.
  - **FR-3.8.3** All mailbox reads are brokered through a control-plane endpoint that takes a `run_id` and returns **only** messages whose envelope recipient matches that run's exact tag. Filtering is server-side, allowlist-based (exact match, not prefix or substring), and applied before any message body crosses the boundary.
  - **FR-3.8.4** Untagged mail, mail with a malformed tag, and mail whose tag does not resolve to an active run is quarantined and returned to no run.
  - **FR-3.8.5** Every brokered read is audit-logged with `tenant_id`, `run_id`, tag, and returned message ids, retained per §10.
  - **FR-3.8.6** An automated **cross-tenant leak test** runs in CI and in the nightly harness: two concurrent runs under different tenants each request their inbox while mail addressed to the other is present; any message crossing tenants fails the build. This test is a release gate, not a nice-to-have.
  - **FR-3.8.7** Message retention in the shared mailbox is minimized — messages are deleted (or suppressed from all future reads) once the run that owns them terminates.
- **FR-3.9** Test roles/permissions where multiple roles exist: verify each role sees only what it should. Cross-role access attempts feed D7.

#### 7.3.2 Payment testing — mandatory where present

- **FR-3.10** Where Stripe is detected, test the full journey in **sandbox/test mode only**: checkout, subscription creation, plan change, billing portal, webhook-driven fulfillment, receipts, refunds, cancellation, dunning/retry, and declined-card failure states.
- **FR-3.11 (hard guardrail — live-key prevention).** Three independent layers, all required:
  1. **Validation:** reject any provided Stripe key not matching `sk_test_` / `rk_test_` / `pk_test_` at project-config time.
  2. **Runtime verification:** call `GET /v1/account` at run start and abort if `livemode` is true.
  3. **Egress control:** the sandbox proxy blocks any request carrying a non-test key, independent of what the agent believes it is doing.
- **FR-3.12** Use official Stripe test cards and test clocks (for subscription lifecycle time travel). The `stripe:test-cards` skill and Stripe MCP server provide the fixtures.
- **FR-3.13** Support other providers (Paddle, Lemon Squeezy, PayPal) via a pluggable payment-adapter interface; **Stripe is the only adapter in v1**, others declared `blocked` with a clear message.
- **FR-3.14 (strict separation).** The platform's *own* billing uses live Stripe credentials in the control plane. Those credentials are never present in any sandbox, and target-product Stripe credentials never reach the billing service. Separate IAM paths, separate SSM parameter trees, enforced by policy not convention.

### 7.4 Phase 4 — Documentation & intuitiveness evaluation (D3, D4)

This is the axis the user specifically called out and the one competitors don't cover.

**Documentation scoring (D4)** — five sub-criteria, equally weighted:
1. **Existence** — is the capability documented at all?
2. **Findability** — can a new user locate the docs in ≤2 steps from an obvious entry point?
3. **Accuracy** — does the doc match observed behavior? *Directly measurable: compare doc claims against the functional test results just produced.* `audit-marketing-claims` drives this against README, landing page, and pricing copy.
4. **Sufficiency** — could a competent new user complete the task from the docs alone, without reading source?
5. **Currency** — does it reference removed features, stale UI, or dead links?

> **Sufficiency is tested, not judged.** A subagent is given *only the documentation* — no repo access — and asked to complete the capability's primary task against the running product. Whether it succeeds, and where it got stuck, is the score. This turns a subjective axis into an empirical one and is a defining feature of the product.

**Intuitiveness scoring (D3) — the rubric scores, the panel generates candidates.**

`ui-ux-cx-engineer` **owns the D3 number**, scoring against an explicit heuristic rubric (Nielsen heuristics, journey friction analysis, microcopy clarity, first-run comprehension). A rubric is repeatable, auditable, and explainable to a customer who disputes the score — properties a simulated panel does not have.

`persona-panel` runs alongside and **generates finding candidates and qualitative color, but does not set the number.** The reason is the skill's own constraint: its output is explicitly "hypotheses to validate, not statistically valid evidence," and it must not be reported as proven user behavior. A hypothesis converted into a numeric dimension score, rolled into a headline Product Score, and shared with a third party has been laundered into evidence no matter what label sits beside it. Persona reactions become D3 findings only when they survive the FR-4.4 route.

**Panels run per journey, not per capability.** `persona-panel` is designed to react to a site, a feature, or a flow — a 12-persona panel convened against a single atomized capability produces repetitive, context-free reactions, and running one per capability is simultaneously the most expensive option and the methodologically weakest. The platform therefore convenes **one panel per primary user journey** (derived from the capability map's entry points and criticality), typically 3–6 panels per product rather than one per capability. Its mandated diversity floor — at least 2 skeptics, 1–2 low-tech, 1 accessibility, 1–2 mobile-only, 1 price-sensitive, 1 wrong-fit — is enforced as a platform requirement, not left to chance.

**Requirements:**
- **FR-4.1** Persona output is labeled AI-simulated in every UI surface and export, per the skill's own constraint. Severity × frequency and segment cross-tabs feed D3 as structured data.
- **FR-4.2** Persona findings are hypotheses. A persona reaction alone may lower D3 but may **never** produce a Critical or High severity finding on its own — those require reproducible functional or specialist evidence.
- **FR-4.3** The documentation-sufficiency subagent runs with repo tools explicitly disallowed (`disallowedTools`), so it cannot cheat by reading source.
- **FR-4.4 (persona findings are candidates, not scores).** `persona-panel` output never writes a D3 dimension score directly. A persona-surfaced friction becomes a scored D3 finding only if it is either (a) corroborated by the `ui-ux-cx-engineer` heuristic rubric, or (b) reproduced as an observable behavior (a dead end, a missing affordance, an error state a real interaction reaches). Uncorroborated reactions are published in a clearly separated **"Simulated user reactions"** section — visible, useful, labeled AI-simulated per FR-4.1, and excluded from the arithmetic. This supersedes any reading of FR-4.2 that would let panel output move a score on its own.
- **FR-4.5 (D3 variance is measured, not assumed).** D3 is the dimension most exposed to prompt and model sensitivity. Its run-to-run variance is tracked separately in the reproducibility harness (§11), and if D3 alone breaches NFR-9 on the reference corpus, the response is to reduce its weight or floor its confidence at `partial` — decided on measured data, recorded on the report.

### 7.5 Phase 5 — Adversarial verification

Before any finding reaches the report, it is challenged. `critical-challenger` red-teams the finding set: is the expected behavior defensible, or is the agent asserting a preference as a defect? Is the evidence sufficient? Is this a duplicate under a different name? Is the severity inflated?

- **FR-5.1** Findings that fail challenge are demoted to observations or dropped, with the reason recorded and visible in an audit view.
- **FR-5.2** Critical and High findings require adversarial confirmation before publication. This is the single most important lever on trust: **a platform that cries wolf is worse than no platform.**
- **FR-5.3** Track the challenge-rejection rate as an internal quality metric (§12). A rising rejection rate signals prompt or model drift.

### 7.6 Phase 6 — Reporting

- **FR-6.1** Report structure: Executive summary (Product Score, Coverage, grade, top 5 actions) → Dimension rollups → Capability tree with per-capability scores and dimension breakdowns → Findings ranked by (severity × criticality) → Coverage gaps and blocked items → Bring-up report → Methodology & limitations.
- **FR-6.2** Every finding renders: what's wrong · where (file/route/component) · why it matters (user impact) · severity · evidence · **specific recommended fix** · effort estimate (S/M/L).
- **FR-6.3** Remediation must be specific and actionable. "Improve error handling" is rejected by schema validation; "`POST /api/invoices` returns 500 with an unstyled stack trace when `amount` exceeds int32 — validate the bound in `handlers/invoice.go:84` and return 422 with a field-level message" is accepted. The schema requires a named location and a stated expected behavior.
- **FR-6.4** Export: shareable read-only web link (tokenized, revocable, optionally expiring), PDF, and JSON.
- **FR-6.5** A **Methodology & Limitations** section on every report: what was tested, what was blocked and why, which findings are AI-simulated vs. reproduced, and the model/prompt version used.
- **FR-6.6 (score-integrity disclosure).** Every report carries a **Score Integrity** block stating: capability-map edit counts (FR-1.6.2), whether any score-manipulation signal fired (§10.5), whether the delta is same-set or intersection-based (FR-1.6.3), Coverage %, and the **recall estimate with its comprehension-miss count** (FR-1.8.4) — because Coverage without recall invites the reader to assume the map was complete (§6.4.1). Any exported or shared report (FR-6.4) carries this block verbatim — it is not strippable, because the shared link is exactly where an inflated score would be used.

### 7.7 Phase 7 — GitHub issue filing (opt-in)

- **FR-7.1** Filing is opt-in per run and requires explicit user confirmation. Default off.
- **FR-7.2** The user reviews and edits pre-filled issue bodies before creation. Bulk-select supported; blind bulk-file is not.
- **FR-7.3** Apply `qa-agent`'s triage rubric verbatim: file-immediately vs. report-only criteria, grouping rules, severity mapping, and title prefixes (`[Bug]:`, `[Security]:`, `[UI]:`, `[UX]:`, `[Performance]:`, `[Test]:`).
- **FR-7.4** Search existing issues for duplicates before creating; link rather than duplicate.
- **FR-7.5** Filed issues link back to the platform finding; the finding stores the issue URL. When a linked issue closes and a later run confirms the finding fixed, both are reconciled.
- **FR-7.6 (critical constraint).** `qa-agent`'s SKILL.md directs the agent to *"instruct the agent to fix all found errors, including pre-existing ones"* and to write regression tests. **The platform must explicitly override this.** The runner's system prompt suppresses all repo-mutating behavior, and the sandbox mounts the customer repo **read-only** so the instruction cannot be executed even if the model attempts it. Belt and braces — prompt-level instruction alone is not sufficient.

### 7.8 Run configuration & triggers

- **FR-8.1** Scope presets: **Quick** (critical capabilities, D1/D2/D7 only, ~15 min) · **Standard** (all capabilities, all dimensions, ~45–90 min) · **Deep** (Standard + expanded persona panel + extended worst-case matrix).
- **FR-8.2** Per-run cost ceiling via the SDK's `maxBudgetUsd`, plus per-tenant monthly quotas. Runs that approach the ceiling degrade gracefully — finish and report the capabilities completed, mark the rest `blocked (budget)` — rather than dying mid-run.
- **FR-8.3** Triggers: manual, scheduled (cron), and GitHub webhook (push to a chosen branch, or PR opened).
- **FR-8.4** Run cancellation from the UI, using the SDK `Query.interrupt()` and a hard sandbox teardown.

---

## 8. Technical architecture

### 8.1 Conformance to `fullstack-app`

Per the confirmed decision, the platform follows the house stack: **Go** backend (single-table **DynamoDB**), **Vue 3** + `<script setup lang="ts">` + Vite pre-render frontend, **magic-link + WebAuthn** passwordless auth (no passwords, ever), **SES** for transactional email, **SQS + Lambda** for async work, **CloudFront + S3** for hosting and artifacts, **Steada** for Redis, **Nightlamp** for observability, **DNSCove** for DNS, **SSM Parameter Store / Kubernetes Secrets** for secrets, **Docker Compose** for local dev, **light theme only**, all UI through `frontend-design`.

### 8.2 The agent-runtime gap and its resolution

**The agent runtime is available for TypeScript and Python only.** Go cannot use
it as a library. This was written of the Claude Agent SDK and remains true of
its replacement: `@google/genai` is a TS/Python package too, so the constraint
that produced the sidecar did not go away when the provider changed.

Two options were considered:

| Option | Assessment |
|---|---|
| Drive `claude -p --output-format stream-json` as a subprocess from Go | Rejected. Loses programmatic `hooks`, `canUseTool`, `agents`, `outputFormat` JSON-schema enforcement, and `maxBudgetUsd` — every mechanism this platform's safety and scoring model depends on. |
| **Go control plane + TypeScript runner sidecar** | **Chosen.** Keeps the house stack for everything customer-facing while using the agent runtime natively where it matters. |

**As built (amended 2026-08-19).** The runner reaches the model through its own
`SdkClient` interface rather than a vendor type. ADR 0018 introduced that seam
so a second runtime could sit behind it; ADR 0020 then removed the Anthropic
one, on the grounds that no committed fixture replayed a Claude recording and
no run path selected it — leaving `@google/genai` /
`gemini-3.1-pro-preview` as the single runtime. The mechanisms this section
says the platform depends on are preserved by the runner itself: per-phase
`maxBudgetUsd` and `maxTurns` ceilings, JSON-Schema-enforced structured output
per phase, and a provider-neutral `AgentTool` surface for the HTTP-capture and
browser tools.

**Component split** — *target* architecture, not a description of what runs today. The Sandbox box below is the one part that does not exist as drawn: see the amendment under §8.3.

```
┌──────────────── Control plane (Go, per fullstack-app) ────────────────┐
│  API service      auth, projects, runs, findings, scoring, billing    │
│  DynamoDB         single-table (§8.5)                                 │
│  SQS              run queue, event ingest, issue-filing jobs          │
│  Lambdas (Go)     scheduled triggers, webhook handlers, SES sends,    │
│                   report rendering, sandbox reaper                    │
│  Steada (Redis)   SSE fan-out for live run events                     │
│  S3 + CloudFront  frontend, evidence artifacts, exported reports      │
└───────────────────────────────────────────────────────────────────────┘
                                  │ signed job / event ingest (mTLS)
┌───────────────── Runner (TypeScript, @google/genai) ──────────────────┐
│  Orchestrates phases; owns all agent execution                        │
│  Session config: extraTools[], structuredOutputSchema{json_schema},   │
│           maxBudgetUsd, maxTurns, modelTier, nonDestructiveOnly,      │
│           tool policy (deny + audit) applied per tool call            │
│  Streams SDKMessage events → control plane → Steada → SSE → UI        │
│  Skills read from the vendored skills/ bundle; never the operator's   │
│  own Claude config tree                                               │
└───────────────────────────────────────────────────────────────────────┘
                                  │ container exec (rootless podman)
┌──────────────── Sandbox (per-run, ephemeral, gVisor) ─────────────────┐
│  Customer repo (READ-ONLY mount)                                      │
│  Product-under-test containers (rootless podman compose)              │
│  Headless Chrome (chrome-devtools MCP), Playwright                    │
│  Mail catcher · egress proxy (allowlist) · no IMDS · no cloud creds   │
└───────────────────────────────────────────────────────────────────────┘
```

**Scoring lives in Go, not in the runner.** The runner returns validated structured findings; the control plane computes every score deterministically. This makes the scoring *function* a pure, unit-testable function of the finding set — auditable, versionable, and free of model-authored arithmetic.

> **What this does not buy, stated plainly.** Deterministic aggregation of non-deterministic inputs is not deterministic. The finding set is model-generated and will vary between runs on the same commit — in count, in severity, and in which capability a finding is attached to. Go-side scoring removes *one* variance source (the model inventing numbers); it does not remove the dominant one. Claiming otherwise would make NFR-9 look solved when it is not. The actual defenses against score instability are the §6.2 anchor redesign, pinned skill bundles (below), schema-constrained findings, adversarial verification (§7.5), and — if those prove insufficient — publishing an interval (§6.3). **NFR-9 and NFR-14 are measurements to be earned in M0, not properties this architecture confers.**

### 8.3 Sandbox isolation — the defining security requirement

Multi-tenant SaaS that clones and **executes arbitrary customer code** is, structurally, remote code execution as a service. This is the highest-risk component and gates launch.

> **Amended 2026-08-24 — what holds today.** AR-1 to AR-10 below are unchanged as requirements. What changed is that they can now be checked against a running system, and most of them do not hold yet. Stating that here is the point: this section is the one a reader is most likely to mistake for a description of the deployed platform, and an unqualified requirements list reads as a built one.
>
> **The sandbox that exists is `LocalProcessSandbox`.** ADR 0038 put the boundary inside the runner and named three implementations to land in order. Only the first has landed (#230 / #237). Its own header says what it is: *"the implementation that isolates nothing … A repository command running under it executes as the runner process, on the runner's filesystem, in the runner's network position."* There is no per-run sandbox, ephemeral or otherwise — repository code executes in the long-lived `discernive-runner` pod.
>
> **AR-2 took its second branch, not its first.** ADR 0039 (the #234 spike) established that DOKS cannot host a kernel-isolating `RuntimeClass`: DigitalOcean owns the worker node's container daemon configuration and overwrites changes to it, so `runsc` cannot be installed durably. AR-2's requirement text stands as written — the parenthetical "(or Firecracker microVM)" is the branch that remains open, and hypervisor isolation is the stronger of the two. `KubernetesJobSandbox` is withdrawn and replaced by `EphemeralVmSandbox`. **Nothing currently satisfies AR-2**, and the dedicated tainted node pool (#240) must never be described as if it did: it changes *who* shares the kernel, not *whether* one is shared.
>
> Status of each requirement against the deployed system, with where to check:
>
> | | requirement | today | evidence |
> |---|---|---|---|
> | AR-1 | one ephemeral sandbox per run | **no** | runs execute in the long-lived `discernive-runner` pod |
> | AR-2 | kernel-level isolation | **no** | ADR 0039; `EphemeralVmSandbox` unimplemented |
> | AR-3 | rootless Podman inside the sandbox | **no** | ADR 0039 finding 6 — needs a single-UID `vfs` mapping or a `securityContext` change first |
> | AR-4 | customer repo mounted read-only | **yes** | every `RepoSource.writeFile` rejects with `ReadOnlyError`; `blocked-paths.ts` excludes `.claude/**` and `CLAUDE.md` from reads |
> | AR-5 | per-run egress proxy, default-deny allowlist, full egress log | **partial** | `runner.yml`'s Cilium NetworkPolicy denies every private range but allows all public egress, and logs none of it. No per-run proxy exists |
> | AR-6 | cloud metadata hard-blocked; no AWS credentials | **partial** | the metadata half holds — `169.254.0.0/16` is in the NetworkPolicy `except` list. The credential half does not: `db/client.go:65` uses `NewStaticCredentialsProvider`, so `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` are in the runner pod's environment via `envFrom: secretRef`, and repository code executes in that pod. #283 narrowed what that key pair can do to DynamoDB on the run table plus the data CMK it is encrypted with — the blast radius, not the exposure |
> | AR-7 | CPU, memory, disk, PID and wall-clock limits per run | **partial** | pod-level `cpu: 1` / `memory: 1Gi` are shared across runs, not per-run; no PID or disk ceiling |
> | AR-8 | zero platform secrets in the sandbox | **no** | `buildChildEnv` (ADR 0037) withholds them from the child's *environment*, but the child runs under the same uid in the same PID namespace, so `/proc/<pid>/environ` returns them anyway — verified, see #278. `LocalProcessSandbox` already says this is *"a process-level control and not a boundary"*; #278 records how little is needed to go around it. Narrowing that key (#283) reduces what a reader of `/proc/<pid>/environ` gains; it does not stop them reading it |
> | AR-9 | full teardown on completion, failure, timeout or crash; reaper sweep | **no** | nothing to tear down while there is no per-run sandbox; no reaper exists |
> | AR-10 | network-policy isolation between concurrent sandboxes | **n/a** | there are no concurrent sandboxes to isolate |
>
> One of the ten holds outright, three hold in part, five do not hold at all, and one has nothing yet to apply to. That is the accurate reading of the launch gate this section opens by naming, and it is a statement about deployment status only — the requirements themselves are not weakened, reinterpreted, or deferred by this note.

**Requirements:**
- **AR-1** One ephemeral sandbox per run. Never reused across runs or tenants.
- **AR-2** Kernel-level isolation: gVisor `RuntimeClass` (or Firecracker microVM). Standard container isolation is **not** sufficient for untrusted code.
- **AR-3** Rootless Podman inside the sandbox with user namespaces for the product's own containers.
- **AR-4** Customer repo mounted **read-only** (enforces FR-7.6 structurally).
- **AR-5** All egress through a per-run proxy with a default-deny allowlist: package registries, the product's declared third-party deps, Stripe test endpoints, the model-provider API (Google Generative Language as built — see §8.2). Full egress log retained as run evidence.
- **AR-6** Cloud metadata endpoints (169.254.169.254 and equivalents) hard-blocked. No AWS credentials, no IRSA/instance role, no SSM access from the sandbox.
- **AR-7** CPU, memory, disk, PID, and wall-clock limits per run. Hard kill at ceiling.
- **AR-8** Zero platform secrets in the sandbox — no model-provider key (the runner holds it and proxies), no AgentDraft key, no platform Stripe key, no DB credentials.
- **AR-9** Full teardown on completion, failure, timeout, or crash. A reaper Lambda sweeps orphans every 5 minutes.
- **AR-10** Network-policy isolation between concurrent sandboxes — no sandbox-to-sandbox reachability.

### 8.4 Agent orchestration design

The runner executes phases as a deterministic pipeline with model-driven work inside each stage.

| Phase | Skills invoked | Concurrency |
|---|---|---|
| 0 · Intake | — | — |
| 1 · Comprehension | `product-manager` | Parallel readers per subsystem, barrier before map assembly |
| 2 · Environment | `qa-agent` (env procedure) | Serial |
| 3 · Functional | `qa-agent` | Pipeline per capability |
| 4 · Specialists | `visual-qa-agent`, `performance-engineer`, `security-engineer` | Parallel, over shared functional evidence |
| 5 · Experience | `ui-ux-cx-engineer` (scores D3), `persona-panel` (candidates only) | Parallel with phase 4; panels fan out **per journey**, not per capability |
| 6 · Documentation | `audit-marketing-claims` + doc-sufficiency subagent | Parallel with phase 4 |
| 7 · Adversarial | `critical-challenger` | Per finding, parallel |
| 8 · Scoring | *(Go control plane — deterministic)* | — |
| 9 · Delta | *(Go control plane — deterministic)* | — |
| 10 · Issue filing | `issue-maintainer` | On user confirmation only |

**SDK mechanisms used:**
- `agents: {}` — each specialist defined as a subagent with a scoped toolset and its own JSON schema.
- `outputFormat: { type: 'json_schema' }` — enforces structured findings at the tool-call layer; the model retries on schema mismatch rather than the platform parsing prose.
- `hooks` — `PreToolUse` to enforce the deny policy; audit-log every tool call for the run transcript.
- `canUseTool` — programmatic gate on anything network-effectful or repo-mutating.
- `maxBudgetUsd` / `maxTurns` — per-phase cost and loop ceilings.
- `mcpServers` — `chrome-devtools` (headless), Stripe MCP (test mode), `skills-discovery` for runtime skill selection.
- `settingSources` — pinned to the platform's own skill bundle; the customer repo's `.claude/` is **never** loaded (it would be a prompt-injection vector).
- Sessions + `resume` — resumable long runs; per-phase forking for parallelism.

**Skill versioning.** The platform vendors a pinned snapshot of each skill, versioned and changelogged. Skills are not read live from `~/.claude/skills` in production — a skill edit must never silently change every customer's scores. Score comparisons across runs are only valid within a skill-bundle version; the report stamps the version, and the delta view warns when comparing across bundle versions.

**Prompt injection.** The customer's repo, README, code comments, and page content are **untrusted input**. Runner system prompts state this explicitly; the repo's `.claude/` directory, `CLAUDE.md`, and any agent-directed files in it are ignored; and `canUseTool` provides the enforcement layer that prompting alone cannot. Score-directed (as opposed to platform-directed) manipulation is handled separately in **§10.5**.

**Credentials in the checkout.** `runner/src/repo/blocked-paths.ts` refuses a second class of file for the opposite reason — not that the model would obey it, but that it would repeat it. A populated dotenv file, private key material and a credential store are **removed from the working copy** during `prepare()`, not merely filtered out of `listFiles()`: the run is handed a `Bash` tool on purpose, and `cat .env` never passes through a `RepoSource`. `.env.example` and its documented siblings stay, because they describe the configuration surface without carrying it. This is a backstop and not a secret scanner — the load-bearing protections remain the checkout's own ignore rules and `internal/redact` before persistence. See `docs/adr/0054-a-credential-file-is-not-repository-source.md`.

### 8.5 Data model (DynamoDB single-table)

| Entity | PK | SK | Notes |
|---|---|---|---|
| Tenant | `TENANT#<id>` | `PROFILE` | Plan, quota, billing customer id |
| User | `TENANT#<id>` | `USER#<id>` | Magic-link + WebAuthn credentials |
| WebAuthn credential | `USER#<id>` | `CRED#<cred_id>` | Public key, sign counter, transports |
| Project | `TENANT#<id>` | `PROJECT#<id>` | Repo, config, weighting profile |
| Capability (current) | `PROJECT#<id>` | `CAP#<capability_key>` | Latest map entry + user overrides |
| Run | `PROJECT#<id>` | `RUN#<ts>#<run_id>` | Status, scores, coverage, bundle version |
| Run capability result | `RUN#<run_id>` | `CAP#<capability_key>` | Dimension scores, confidence |
| Finding | `PROJECT#<id>` | `FINDING#<fingerprint>` | Lifecycle state, first/last seen, issue URL |
| Run event | `RUN#<run_id>` | `EVENT#<seq>` | Live timeline; TTL 90d |
| Evidence | `RUN#<run_id>` | `EVID#<id>` | S3 key + metadata |

**GSI1 — capability history:** `GSI1PK = PROJECT#<id>#CAP#<key>`, `GSI1SK = <run_ts>` → per-capability score trend in one query.
**GSI2 — run queue/status:** `GSI2PK = STATUS#<status>`, `GSI2SK = <ts>` → operator view of active/queued runs.

Evidence artifacts (screenshots, HARs, traces, logs) go to S3 with per-tenant prefixes and presigned read URLs. Lifecycle policy: 90 days default, configurable by plan.

### 8.6 API surface (representative)

```
POST   /auth/request-link · POST /auth/verify
POST   /auth/webauthn/{register,login}/{options,verify}
GET    /projects · POST /projects · GET/PATCH/DELETE /projects/{id}
GET    /projects/{id}/capabilities · PATCH /projects/{id}/capabilities/{key}
POST   /projects/{id}/runs                  # start a run
GET    /runs/{id} · POST /runs/{id}/cancel
GET    /runs/{id}/events?stream=sse         # live timeline
GET    /runs/{id}/report · GET /runs/{id}/report.pdf
GET    /projects/{id}/compare?from=&to=     # delta report
GET    /projects/{id}/findings · PATCH /findings/{fp}   # dismiss / wontfix
POST   /runs/{id}/issues                    # opt-in GitHub filing
POST   /integrations/github/callback · POST /webhooks/github
POST   /internal/runs/{id}/events           # runner → control plane (mTLS)
```

---

## 9. UI/UX requirements

All UI goes through the `frontend-design` skill; light theme only, per `fullstack-app`. Vue 3, Composition API, Pinia, pre-rendered public routes.

### 9.1 Screens

1. **Dashboard** — project cards: latest Product Score, grade, coverage, score sparkline, open-findings count, last-run status.
2. **New Project wizard** — (a) connect GitHub App & pick repo → (b) environment config: env vars, seed command, test credentials, optional staging URL → (c) integrations: Stripe test key, mail strategy → (d) scope, weighting profile, budget ceiling → (e) first run.
3. **Capability Map review** — editable tree grouped by surface. Add/merge/rename/remove/re-scope/re-prioritize. Shows inferred-but-unconfirmed capabilities distinctly, marks each entry's provenance (FR-1.6.1), and keeps user-excluded capabilities visible in a collapsed "Excluded from scoring" section with their stated reason. Removing a `critical` capability requires confirmation. Required on first run, skippable thereafter.
4. **Live run view** — phase timeline with per-phase status; streaming activity log (from `SDKMessage` events, human-readable, not raw tool JSON); evidence appearing as captured; running cost against budget; cancel.
5. **Report** — executive summary → dimension rollups (seven-axis) → capability tree with expandable dimension breakdowns → findings list filterable by severity/dimension/capability → coverage gaps → bring-up report → methodology & limitations.
6. **Finding detail** — evidence viewer (screenshot with annotation, HAR, log excerpt), repro steps, recommended fix, effort estimate, lifecycle history across runs, "File as GitHub issue", "Dismiss".
7. **Compare view** — two runs side by side: score deltas by capability and dimension, fixed/regressed/new findings, coverage change, capability adds/removes.
8. **Settings** — GitHub App, Stripe test keys, notifications, team members, usage & billing, weighting profiles.

### 9.2 UX principles

- **UX-1** A long-running agentic process must never look stalled. Show what it's doing right now, in plain language, at all times.
- **UX-2** Confidence, coverage, **and the recall estimate** are displayed with equal visual weight to the score. Never a bare number. Coverage and recall always appear together — "96% coverage" alone reads as "we looked at 96% of your product," which is a claim only recall can support (§6.4.1). Where the recall estimate is below the floor, the score surface says **low-confidence map** rather than relying on the reader to interpret a percentage.
- **UX-3** Every score is drillable to the findings that produced it, and every finding to its evidence. No unexplained judgments.
- **UX-4** Blocked and untested capabilities are visually distinct from passing ones and can never be mistaken for them.
- **UX-5** AI-simulated inputs (persona reactions) are labeled wherever they appear, including exports.
- **UX-6** Dangerous configuration (a non-test Stripe key, a production-looking URL) is refused at input time with a clear explanation, not accepted and failed later.
- **UX-7 (score leads).** The Product Score, its grade, Coverage %, and the delta since the last run are the hero element of both the dashboard card and the report — above the fold, largest type, no scrolling required. The prioritized fix list is exactly **one click** from every score surface (score → capability → findings), never more. Rationale: the score is what a user returns to, and returning is what makes retesting habitual; the fix list is consumed once per run. **On a first run, the score is framed as a baseline** ("your starting point — retest after fixes to see movement") rather than as a verdict, so a low opening score reads as a beginning rather than an indictment.
- **UX-8 (the score never travels alone).** Because the score leads (UX-7) and the map is user-editable (FR-1.6), every surface that shows a Product Score also shows what shaped it: Coverage %, capability-map edit counts, and any manipulation signal. This holds on shared links, PDFs, and JSON exports (FR-6.6) — a recipient of a shared report must be able to see that it is a self-configured assessment, not an independent audit. See R11.

---

## 10. Security, privacy & trust

### 10.1 Threat model highlights

| Threat | Mitigation |
|---|---|
| Malicious repo escapes the sandbox | §8.3 AR-1…AR-10; gVisor/Firecracker, no cloud creds, egress allowlist |
| Prompt injection via repo/page content into the agent | Untrusted-input framing; customer `.claude/` and `CLAUDE.md` never loaded; `canUseTool` enforcement; read-only repo mount |
| Cross-tenant data leakage | Per-tenant S3 prefixes and DynamoDB partitions; no shared sandbox state; **shared AgentDraft mailbox is the known exception — see FR-3.8 and R9** |
| Customer secrets leaked into reports/logs | Secret-scanning redaction on every artifact and transcript before persistence; secrets injected only at sandbox runtime |
| Accidental production testing | URL heuristics + explicit non-production attestation + live-Stripe-key blocking (FR-3.11) |
| Platform used to attack third parties | Egress allowlist; rate limits; abuse monitoring; ToS prohibition on testing repos you don't own |
| Agent runs up unbounded cost | `maxBudgetUsd`, `maxTurns`, per-tenant quotas, wall-clock kill |
| **Repo crafted to inflate its own score** | §10.5 — detection heuristics, adversarial corpus, score-integrity disclosure (FR-6.6). **In-scope for GA** |

### 10.2 Secrets handling

Customer-supplied secrets (env vars, Stripe test keys, test credentials) are encrypted at rest in SSM Parameter Store as `SecureString` under per-tenant paths with a customer-managed KMS key, never written to DynamoDB or logs, injected into the sandbox only at run start, and redacted from all transcripts, evidence, and reports by an automated scanner before persistence. Users can rotate or delete them at any time; deletion is immediate and irreversible.

### 10.3 Repository access

GitHub App installation (not PATs), requesting the minimum: `contents: read`, `metadata: read`, and `issues: write` **only if** issue filing is enabled for that project. Clones are shallow, ephemeral, and destroyed with the sandbox. Source is never persisted beyond the run.

### 10.4 Production-safety guardrails

The platform must never touch production. Enforced by: non-production attestation required for Mode B; heuristic detection of production-looking hostnames with an explicit block; Stripe live-key rejection at three layers (FR-3.11); no destructive operations against any external service; and a standing prohibition on production database credentials in project config.

### 10.5 Adversarial repositories & score manipulation *(resolves OQ-5 — in-scope for GA)*

There are two distinct threats here, and they need different answers on different timelines.

**Threat A — repo attacks the platform** (sandbox escape, credential theft, prompt injection into the agent). This is a **security boundary** and is launch-blocking from M2: AR-1…AR-10, untrusted-input framing, customer `.claude/`+`CLAUDE.md` never loaded, `canUseTool` enforcement, read-only mount, egress allowlist.

**Threat B — repo attacks the score** (content crafted to make the product look better than it is). This is an **integrity** problem, not a containment one — the attacker isn't escaping anything, they're feeding the evaluator flattering input. Detection ships by GA:

- **SM-1** Doc-sufficiency scoring (D4) is already empirical — a doc-only subagent must complete the task against the running product — so planted prose cannot lift D4 without the flow actually working. **This is the single strongest structural defense: wherever possible, score behavior, not claims.** Extend the same principle to every dimension that currently reads text.
- **SM-2** Heuristic detectors for score-directed content: agent-addressed instructions in code comments/README/config, self-assessment text asserting quality or scores, files whose only plausible audience is an evaluator, and unusual instruction-like density near capability definitions. Detections are logged and surfaced on the report (FR-6.6), never silently applied as a score penalty.
- **SM-3** Any detection routes the affected capability's findings through `critical-challenger` with the manipulation context attached, and lowers confidence rather than inventing a penalty.
- **SM-4** An **adversarial corpus** — repos deliberately built to game each dimension — joins the reproducibility harness (§11) and runs on every prompt or model change. The pass criterion is that a gamed repo scores no higher than its honest twin, within noise.
- **SM-5** `audit-marketing-claims` is applied to the product's own documentation, so claims unsupported by tested behavior become findings rather than credit.

The honest limitation, stated in the PRD because it will be stated by a customer eventually: a sufficiently determined repo owner can still influence a score, since the platform's inputs are entirely under their control. The defense reduces cheap manipulation and makes expensive manipulation visible. It does not make scores adversarially sound, and **scores must not be marketed as third-party-verifiable attestations** — see R11.

### 10.6 Compliance posture

v1 targets SOC 2 readiness (not certification): audit logging of all data access, encryption in transit and at rest, least-privilege IAM, documented incident response, and a data-retention policy with customer-initiated deletion. GDPR: customer data is repo-derived and deletable on request; a DPA is available. Nightlamp provides operational monitoring per `fullstack-app`.

---

## 11. Non-functional requirements

| # | Requirement | Target |
|---|---|---|
| NFR-1 | Quick-scope run completion | ≤20 min p90 |
| NFR-2 | Standard-scope run completion | ≤90 min p90 |
| NFR-3 | Live event latency (agent action → UI) | ≤2 s p95 |
| NFR-4 | Control-plane API latency | ≤300 ms p95 |
| NFR-5 | Concurrent runs per tenant | 3 (default plan), configurable |
| NFR-6 | Platform-wide concurrent sandboxes | 100 at launch, horizontally scalable |
| NFR-7 | Run reliability (completes without platform-side failure) | ≥97% |
| NFR-8a | Bring-up success rate — **reference corpus** (≥30 repos spanning supported archetypes, unfiltered) | ≥60% — this is the M2 gate (§13) |
| NFR-8b | Bring-up success rate — **repos with a working compose file** (favourable subset) | ≥85% |
| NFR-9 | Score reproducibility (same commit, **N≥5 runs**, Product Score spread max−min) | ≤5 points |
| NFR-10 | False-positive rate on Critical/High findings | ≤10% |
| NFR-11 | Report retention | 12 months; evidence 90 days (plan-dependent) |
| NFR-12 | Control-plane availability | 99.5% |
| NFR-13 | **Manipulation resistance** (§10.5 SM-4): gamed repo vs. honest twin, **mean Product Score difference over n≥10 paired runs**, tested for significance | No statistically significant advantage to the gamed twin (p ≥ 0.05), and mean difference ≤3 points — **GA gate** |
| NFR-14 | **Finding-set stability** (§6.2): Jaccard similarity of finding fingerprints across the same N≥5 repeat runs | ≥0.8 — **M0 gate** |
| NFR-15 | **Comprehension recall** (§6.4.1, FR-1.8): mapped capabilities ÷ independently-discovered surface, on the reference corpus | ≥85% — **M0 gate** |
| NFR-16 | **Cost per Standard-scope run** on a representative (30+ capability) repo | ≤10% of the run's list price — **M0 gate**, absolute figure set in M0 |

> **NFR-9 is the hardest and most important.** A scoring product whose scores wobble is worthless. Schema-constrained findings, pinned skill bundles, adversarial verification, and the §6.2 anchor redesign all exist to serve it. Note what does *not* serve it: deterministic Go-side scoring makes the scoring function pure but leaves the dominant variance source — the model-generated finding set — completely untouched (§8.2).
>
> **NFR-14 exists because NFR-9 can pass for the wrong reason.** Score variance can be accidentally low while the underlying findings churn completely — a run that reports twelve different defects but arrives at the same 74 has not reproduced anything, and the customer reading both reports side by side will notice long before any dashboard does. Finding-set stability is the measurement that catches this, and it must be tracked from M0 alongside the score spread.
>
> **NFR-13 was previously stated as "≤5 points higher, i.e. within NFR-9 noise" — a tautology.** If the noise floor is ±5, any manipulation smaller than the noise floor passes by construction, and the gate can never fail for the reason it exists. It is now a paired statistical test over repeated runs, which can actually detect a small consistent advantage.
>
> A reproducibility harness — a fixed corpus of repos re-run nightly with variance tracked — is a launch requirement, not a nice-to-have. The **adversarial corpus** (§10.5 SM-4) lives inside that same harness rather than as separate work, so NFR-13 is measured on every prompt and model change instead of only when someone remembers to check.

---

## 12. Success metrics

**Product health**
- Activation: % of signups that complete a first successful run (target ≥60%)
- Retention: % of projects with ≥2 runs (target ≥50%); ≥4 runs (target ≥30%)
- Improvement realized: median Product Score delta between a project's first and third run (target ≥+10) — *the single clearest proof the product works*
- Finding actioned rate: % of High/Critical findings that are fixed or filed (target ≥40%)

**Quality (internal)**
- Score variance on repeat runs (NFR-9) **and finding-set Jaccard across the same repeats (NFR-14)** — tracked together, since either alone can look healthy while the other fails
- Median cost per run against price (NFR-16), by scope preset
- False-positive rate on Critical/High (NFR-10), sampled by human review weekly
- `critical-challenger` rejection rate — a trend detector for prompt/model drift
- Bring-up success rate by repo archetype
- Coverage %: median across runs
- **Comprehension recall** (NFR-15, FR-1.8): mapped capabilities ÷ independently-discovered surface. **This is the primary comprehension metric** — it needs no users, is available from the first run, and it is the only figure that can detect capabilities neither the model nor the customer thought of. Target ≥85%; tracked per repo archetype, since recall will fail unevenly.
- **Comprehension accuracy** (FR-1.7): capability-map edit rate on first run — additions, removals, and re-scopes as a share of auto-detected capabilities. A useful *secondary* signal, with a stated blind spot: it only counts capabilities a user noticed were missing, so it cannot see the ones nobody imagined — which is exactly why NFR-15 leads and this follows. Target: <20% of capabilities edited by the median first-run user.
- **Manipulation-signal rate** (§10.5 SM-2): frequency of score-manipulation detections, tracked to distinguish a real attack trend from a noisy heuristic. Investigate any sustained rise in either direction.

**Economics**
- Median agent cost per run by scope, tracked against price
- Cost per run trend over time (must fall as orchestration matures)

---

## 13. Phasing

| Milestone | Scope | Exit criteria |
|---|---|---|
| **M0 — Spike (3–4 wks)** | TS runner + Agent SDK against **3–5 repos of different archetypes**, hardcoded config, no UI. Prove the four things that can kill the product before anything is built on top of them: map recall, score stability, finding stability, and unit cost. | **All four, or M1 does not start:** (1) NFR-15 recall ≥85% vs. hand-built ground-truth maps; (2) NFR-9 spread ≤5 points over N≥5 repeats; (3) NFR-14 finding-set Jaccard ≥0.8; (4) NFR-16 cost per Standard run measured and inside the ceiling |
| **M0p — Concierge pilot (runs in parallel with M0–M1)** | Deliver 5–10 quality reports to real teams **by hand**, using the same skills and rubric, output as a PDF. Charge for them. No platform required. | ≥5 delivered and ≥3 paid; score-vs-fix-list preference observed rather than assumed; OQ-1 pricing signal collected; reference corpus assembled from real repos |
| **M1 — Vertical slice (4–6 wks)** | Go control plane, DynamoDB, magic-link auth, minimal Vue UI, Mode B (URL only), D1/D2 only, single tenant | One real repo tested end to end through the UI |
| **M2 — Sandbox (4–6 wks)** | Mode A bring-up, gVisor isolation, egress proxy, secret injection & redaction, teardown/reaper | Untrusted-repo execution passes an external security review |
| **M3 — Full dimensions (6–8 wks)** | D3–D7: all specialist skills wired, persona panel, doc sufficiency testing, adversarial verification | All seven dimensions scored on the reference corpus; FP rate ≤10% |
| **M4 — Longitudinal (3–4 wks)** | Finding lifecycle, capability identity/rename matching, delta reports, compare UI | Fix→verify→regress cycle demonstrated on a live repo |
| **M5 — SaaS (6–8 wks)** | Multi-tenancy, GitHub App, WebAuthn, quotas, Stripe billing, auth/payment test paths, opt-in issue filing, exports | Closed beta with 10 external tenants |

**Auth and payment testing (FR-3.6…FR-3.14) land in M3, except the AgentDraft path (FR-3.8)**, which lands in **M5 with multi-tenancy** — it cannot be validated before tenants exist, since its gate is a cross-tenant leak test (FR-3.8.6). Until then, auth flows fall back to email paths 1 and 2 or are marked `blocked`.

**Adversarial defense splits across phases (§10.5).** Threat A — injection and sandbox hardening — is **launch-blocking in M2** and is not separable from the sandbox work. Threat B — score manipulation — builds through M4/M5: SM-2 detectors and SM-3 challenger routing land with the reporting surface, and the SM-4 adversarial corpus is added to the reproducibility harness as it grows. **NFR-13 is a GA gate**, not an M5 exit criterion — the closed beta may ship before it passes, public GA may not.

**M2 exit gate on Mode A:** measure automatic bring-up success across a real repo corpus (≥30 repos spanning the supported archetypes). **Below 60%, Mode A is deferred and v1 markets URL-only** — this is a measured decision, not a judgment call, and the corpus and measurement method are built in M2 alongside the sandbox.

> **Read NFR-8a, not NFR-8b, against this gate.** These measure different populations and the distinction has teeth: NFR-8b's "repos with a working compose file" is a favourable and nearly circular subset — those are precisely the repos where bring-up is easy. A build could satisfy NFR-8b at 85% and fail NFR-8a at 40% simultaneously, and a dashboard tracking only the former would show green while Mode A was failing most real customers. NFR-8a governs the gate; NFR-8b is a diagnostic for how much of the gap is setup complexity versus missing compose files.

**Why M0 grew and why the pilot runs in parallel.** The original plan spent 19–27 weeks building before contacting a user, and gated M0 on a two-run stability check — which one repo can pass by luck, and which says nothing about whether the map was *correct*, only whether it was *consistently* whatever it was. A comprehension agent that reliably misses the same 40% of a product scores beautifully reproducibly.

The four M0 gates and the concierge pilot together resolve more uncertainty than M1 and M2 combined, and cost a fraction of either:

| Uncertainty | Resolved by | Was resolved at |
|---|---|---|
| Is the Capability Map *correct*? | M0 gate 1 (recall vs. ground truth) | never — no recall metric existed |
| Are scores stable enough to sell? | M0 gates 2–3 | M0, but with N=2 on one repo |
| Do the unit economics close? (R5) | M0 gate 4 | M3, ~16 weeks in |
| Does anyone want this? | M0p | M5, ~30 weeks in |
| Score or fix list? (OQ-6) | M0p | decided, never tested |
| What will people pay? (OQ-1) | M0p | M5 |

The concierge pilot works here for a reason worth stating: **the product's output is deliverable by hand long before the platform exists.** The report is the value; the platform is the automation of the report. Selling the report first is the cheapest available test of whether the automation is worth 30 weeks — and it produces the reference corpus that M0, M2, and M3 all need regardless.

> The pilot is a **demand and pricing test, not a revenue plan.** Manual delivery does not scale and is not intended to; if it turns into a services business it has failed at its actual job. Its stop condition is explicit: once 5 reports are delivered and the score-vs-fix-list question is answered, it ends whatever the revenue looks like.

---

## 14. Risks

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| R1 | **Bring-up fails on most real repos.** Undocumented setup, private deps, missing services. | **High** | Mode B fallback; treat bring-up failure as a scored doc finding; publish a supported-archetype list; invest in a bring-up repair loop |
| R2 | **Score instability destroys trust.** Note the sharper form: scores can be *stable while findings churn*, so two reports agree on 74 and disagree on every defect — which reads as incompetence faster than a wobbling number does. | **High** | §6.2 anchor redesign (continuous or hysteresis) decided on M0 data; pinned skill bundles; schema-constrained findings; nightly reproducibility harness measuring **both** NFR-9 and NFR-14; publish a confidence interval (§6.3) if the point estimate cannot be earned — **taken 2026-08-19, ADR 0034**: the point estimate was not earned and every score now renders as an interval |
| R3 | **False positives.** Agents assert preferences as defects. | **High** | `critical-challenger` gate (FR-5.2); evidence-mandatory rule (FR-3.2); unreproducible → observation (FR-3.3) |
| R4 | **Sandbox escape.** Executing untrusted code multi-tenant. | **Critical** | §8.3 in full; external pentest before GA is a launch gate |
| R5 | **Unit economics don't work.** A Standard run may cost more in tokens than customers will pay. The largest single driver was persona panels convened *per capability* — on a 40-capability product that is 400–560 persona generations before any other work. | **High** | **NFR-16 is an M0 exit gate with a real number** — not "measure from M0" as an aspiration; panels re-scoped to per-journey (§7.4), typically 3–6 per product; scope presets; `maxBudgetUsd`; cache comprehension across runs; price after M0 cost data and M0p willingness-to-pay signal |
| R6 | **Run duration exceeds patience.** 90 min feels broken. | Medium | Live streaming UX (UX-1); incremental report sections as they finish; email on completion |
| R7 | **Prompt injection via customer repo.** | High | Untrusted-input framing; customer `.claude/` never loaded; `canUseTool` enforcement; read-only mount |
| R8 | **Skill drift.** Editing a skill silently re-scores every customer. | Medium | Vendored, versioned, changelogged skill bundles; version stamped on reports; cross-version delta warnings |
| R9 | **AgentDraft shared mailbox leaks across tenants.** Accepted deliberately: sub-addressing was chosen over a dedicated per-run catcher, so isolation depends on filtering correctness rather than on separate mailboxes. A single filter regression exposes another tenant's magic links — i.e. live session-grant credentials. | **High** *(accepted)* | All of FR-3.8.1–3.8.7 are launch gates, notably the automated cross-tenant leak test (FR-3.8.6) in CI and nightly. Path 3 ships last (M5) and is the **first** thing cut if the leak test cannot be made reliable. Revisit the dedicated-catcher option if the filtering surface grows |
| R10 | **`qa-agent` mutates the customer repo** per its own "fix all errors" directive. | High | FR-7.6: prompt override **plus** read-only mount |
| R11 | **The score is presented as more objective than it is.** Two forces push the same way: the map is user-editable (users shape their own denominator) and repo content is fully attacker-controlled (§10.5). A shared report could read as an independent audit when it is a self-configured self-assessment. | **High** | FR-1.6.2/1.6.3 edit disclosure; FR-6.6 non-strippable Score Integrity block on every export; §10.5 SM-1 (score behavior, not claims); **positioning constraint: never market scores as third-party-verifiable attestations, certifications, or badges** |
| R12 | **Adversarial-corpus work slips past GA** because it has no customer asking for it. | Medium | SM-4 corpus is built into the reproducibility harness (§11) rather than as standalone work, so it runs on every prompt/model change; make "gamed repo scores no higher than its honest twin" an explicit GA gate |
| R13 | **The map misses a large share of the product and nothing notices.** Coverage divides by the model's own map (§6.4.1), so a comprehension agent that reliably misses 40% of a product reports high Coverage, high stability, and high confidence — while the score describes a fraction of the thing the customer thinks was assessed. This is the failure mode that produces a confidently wrong report, which is worse for trust than an obviously broken one. | **High** | FR-1.8 independent recall estimation by route/schema/CLI enumeration; NFR-15 as an **M0 gate** measured against hand-built ground-truth maps; recall and the named miss list published on the report and in the Score Integrity block; runs below the recall floor labeled **low-confidence map** on the score surface |
| R14 | **Six things must all go right, and the plan tested them in the wrong order.** Comprehension accuracy, bring-up, score stability, false-positive rate, unit economics, and demand are each independently uncertain and several are rated High. Conjunctive risk compounds quietly: the plan can look healthy at every milestone and still be built on an assumption that was never tested. | **High** | Reordered so the cheapest disconfirming evidence comes first (§13): recall, stability, and cost gate M0; demand and pricing run in parallel via M0p. Each has a named falsifier and a stop condition rather than a milestone that can be declared complete |
| R15 | **The moat is the copyable part.** §1 claims the wedge is breadth of judgment plus a longitudinal score. Breadth is a prompt-engineering advantage that a platform vendor (GitHub, Anthropic, Cursor) can replicate as a feature; accumulated per-project score history is the part that compounds and cannot be copied. | Medium | Treat the longitudinal loop as the durable asset, not a late milestone — M4 sequencing should be revisited if a credible competitor ships breadth first; compete on history and trend, not on dimension count |

---

## 15. Open questions

| # | Question | Blocks | Recommendation |
|---|---|---|---|
| **OQ-1** | Pricing model: per-run, per-repo/month, or seats? | M5 | Decide on **M0's measured cost (NFR-16) plus M0p's willingness-to-pay signal** — both now available in the first month rather than at M3/M5. Per-repo/month with a run allowance most likely matches the retest-centric value. |
| ~~**OQ-2**~~ | ~~Is Mode A worth the cost, or should v1 ship URL-only?~~ | — | **RESOLVED.** Build Mode A in M2, deferred to v2 if measured bring-up is below 60% on a ≥30-repo corpus. See §2 and §13. |
| ~~**OQ-3**~~ | ~~Multi-tenant `agentdraft-email` via sub-addressing, or our own per-run mail catcher?~~ | — | **RESOLVED: sub-addressing**, against the original recommendation. FR-3.8.1–3.8.7 become launch gates and R9 is an accepted risk. Revisit if the leak test proves unreliable. |
| ~~**OQ-4**~~ | ~~Should the Capability Map be user-editable, or fully automatic?~~ | — | **RESOLVED: editable, with provenance.** FR-1.1, FR-1.6, FR-1.7. Editability means users shape their own denominator, so removals are soft, edit counts are disclosed on every report, and deltas are computed on the intersection of capability sets. |
| ~~**OQ-5**~~ | ~~How aggressively should we defend against a deliberately adversarial repo?~~ | — | **RESOLVED: in-scope for GA.** Injection hardening (Threat A) is launch-blocking from M2; score-manipulation detection (Threat B) ships by GA per §10.5 SM-1…SM-5, with the adversarial corpus in the reproducibility harness. Residual exposure and the positioning constraint are recorded in R11. |
| ~~**OQ-6**~~ | ~~Does the target market want a *score* or a *fix list*?~~ | — | **RESOLVED: score leads**, fix list one click away. See UX-7. **Tested in M0p, not assumed** — the earlier version of this row deferred validation to "the M1 beta," which did not exist in §13 and still doesn't; M1 is a single-tenant vertical slice. The concierge pilot is where the decision meets a real reader. If first-run scores read as an indictment, the mitigation is softening first-run framing, not demoting the score. |
| ~~**OQ-7**~~ | ~~Mobile app testing (N3) — real demand or a distraction?~~ | — | **RESOLVED: deferred to v2.** v1 is web-only. Mobile-web rendering stays in scope via viewport emulation (D5, FR-3.1, persona panel); native app testing does not. See N3. |

**Remaining open: OQ-1 only**, and deliberately so — pricing is blocked behind M3 cost data (R5), and choosing a model before real per-run cost is known would lock in a number we'd have to walk back. Everything else above is decided and encoded in the body of this PRD.

---

## Appendix A — Capability Map schema (abridged)

```json
{
  "type": "object",
  "required": ["capabilities", "product_summary", "detected_stack"],
  "properties": {
    "product_summary": { "type": "string" },
    "detected_stack": {
      "type": "object",
      "properties": {
        "languages": { "type": "array", "items": { "type": "string" } },
        "frameworks": { "type": "array", "items": { "type": "string" } },
        "auth_mechanism": { "enum": ["magic_link","password","oauth","webauthn","sso","none","unknown"] },
        "payment_provider": { "enum": ["stripe","paddle","lemonsqueezy","paypal","none","unknown"] },
        "third_party_deps": { "type": "array", "items": { "type": "string" } }
      }
    },
    "capabilities": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["capability_key","name","surface","criticality","intended_behavior","acceptance_criteria"],
        "properties": {
          "capability_key": { "type": "string", "pattern": "^[a-z]+:[^:]+:[a-z0-9-]+$" },
          "name": { "type": "string" },
          "description": { "type": "string" },
          "surface": { "enum": ["web","api","cli","mobile","background"] },
          "entry_points": { "type": "array", "items": { "type": "string" } },
          "user_roles": { "type": "array", "items": { "type": "string" } },
          "criticality": { "enum": ["critical","high","medium","low"] },
          "intended_behavior": { "type": "string" },
          "acceptance_criteria": { "type": "array", "items": { "type": "string" }, "minItems": 1 },
          "doc_references": { "type": "array", "items": { "type": "string" } },
          "dependencies": { "type": "array", "items": { "type": "string" } },
          "confirmed": { "type": "boolean", "description": "false = inferred from code but not corroborated by docs or tests" },
          "provenance": {
            "enum": ["auto","user_added","user_edited","user_removed"],
            "default": "auto",
            "description": "FR-1.6.1. Set by the platform, never by the comprehension agent. user_removed is a soft exclusion: retained and visible, excluded from scoring."
          },
          "provenance_actor": { "type": "string", "description": "user id for any non-auto provenance" },
          "provenance_at": { "type": "string", "format": "date-time" },
          "exclusion_reason": { "type": "string", "description": "required when provenance = user_removed" }
        }
      }
    }
  }
}
```

## Appendix B — Finding schema (abridged)

```json
{
  "type": "object",
  "required": ["capability_key","dimension","severity","title","user_impact",
               "location","expected_behavior","observed_behavior","evidence","recommendation"],
  "properties": {
    "capability_key": { "type": "string" },
    "dimension": { "enum": ["functional","reliability","usability","documentation","visual","performance","security"] },
    "finding_type": { "type": "string", "description": "kebab-case class, used in fingerprinting" },
    "severity": { "enum": ["critical","high","medium","low"] },
    "title": { "type": "string", "maxLength": 120 },
    "user_impact": { "type": "string", "description": "Concrete consequence for a real user" },
    "location": {
      "type": "object",
      "required": ["kind","value"],
      "properties": {
        "kind": { "enum": ["file","route","endpoint","component","doc","command"] },
        "value": { "type": "string" },
        "line": { "type": "integer" }
      }
    },
    "expected_behavior": { "type": "string" },
    "observed_behavior": { "type": "string" },
    "reproduction_steps": { "type": "array", "items": { "type": "string" }, "minItems": 1 },
    "evidence": {
      "type": "array", "minItems": 1,
      "items": {
        "type": "object",
        "required": ["kind","ref"],
        "properties": {
          "kind": { "enum": ["screenshot","log","api_response","test_output","doc","email"] },
          "ref": { "type": "string" },
          "caption": { "type": "string" }
        }
      }
    },
    "recommendation": { "type": "string", "description": "Specific fix. Must name a location and a target behavior." },
    "effort_estimate": { "enum": ["S","M","L"] },
    "source": { "enum": ["reproduced","specialist","simulated_persona","static_analysis","unconfirmed"] },
    "confidence": { "enum": ["tested","partial","inferred"] }
  }
}
```

> `evidence` has `minItems: 1` and `recommendation` is required — FR-3.2 and FR-6.3 are enforced by the schema at the tool-call layer, not by post-hoc validation.

> **FR-3.3 (unreproducible = not a bug).** `source: "unconfirmed"` records a suspected defect that could not be reproduced. Whenever `source` is `"reproduced"`, `reproduction_steps` becomes required (`minItems: 1`) via an `if`/`then` on the schema — you cannot claim a defect reproduced without saying how. `unconfirmed` carries no such requirement, since by definition there are no steps that reliably reproduce it. `internal/scoring.Score` excludes every `unconfirmed` finding from dimension scoring (it never affects a `DimensionResult` score or the Product Score) and reports it in a separate `unconfirmed_findings` section instead — the same treatment `confidence: "blocked"` gets on a `DimensionResult`.

## Appendix C — Dimension result schema (abridged)

```json
{
  "type": "object",
  "required": ["capability_key","dimension","score","confidence","rationale"],
  "properties": {
    "capability_key": { "type": "string" },
    "dimension": { "enum": ["functional","reliability","usability","documentation","visual","performance","security"] },
    "score": { "type": "integer", "minimum": 0, "maximum": 5 },
    "confidence": { "enum": ["tested","partial","inferred","blocked"] },
    "blocked_reason": { "type": "string" },
    "rationale": { "type": "string" },
    "scenarios_run": { "type": "integer" },
    "finding_fingerprints": { "type": "array", "items": { "type": "string" } }
  }
}
```

## Appendix D — Skill inventory

**Skills used by the platform** (vendored and version-pinned):

| Skill | Phase | Role |
|---|---|---|
| `product-manager` | 1 | Capability Map derivation, acceptance criteria, criticality |
| `qa-agent` | 2, 3 | Environment bring-up, functional/reliability testing, triage rubric, severity vocabulary |
| `visual-qa-agent` | 4 | D5 — visual quality, responsive, a11y |
| `performance-engineer` | 4 | D6 — latency, CWV, bundle, queries |
| `security-engineer` | 4 | D7 — authZ/N, exposure, input handling, secrets |
| `ui-ux-cx-engineer` | 5 | **D3 score owner** — heuristic rubric, journey friction, microcopy |
| `persona-panel` | 5 | D3 **finding candidates only** (FR-4.4) — first-impression, segment cross-tabs; one panel per journey |
| `audit-marketing-claims` | 6 | D4 — claim/behavior discrepancy against README, landing, pricing |
| `critical-challenger` | 7 | Adversarial verification of findings and severities |
| `issue-maintainer` | 10 | GitHub issue creation, labeling, dedup |
| `agentdraft-email` | 3 | Real-SMTP auth flows — path 3 only, gated on FR-3.8.1–3.8.7 (M5) |
| `stripe:test-cards`, `stripe:stripe-best-practices` | 3 | Payment fixtures and integration expectations |
| `skills-discovery` (MCP) | runtime | Dynamic skill selection for unusual product types |

**Skills used to build the platform itself:**
`fullstack-app` (stack and conventions) · `frontend-design` (all UI) · `architect` (system design, ADRs, threat model) · `security-engineer` (sandbox design review — R4 launch gate) · `sre` (SLOs, runbooks, incident readiness) · `cost-optimizer` (R5 unit economics) · `branding-manager` (naming) · `marketing-director` + `product-hunt-launcher` (launch) · `legal-page-reviewer` (ToS, DPA, privacy — material given customer-code execution).
