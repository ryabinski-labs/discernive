# Product Evaluation Against the PRD — 2026-08-10

Scope: `docs/PRD.md` v1 draft, the ADRs, `docs/m0-verdict.md`, the shipped Go
control plane, the TypeScript runner, the Vue frontend, the production
Kubernetes/Terraform configuration, and the live production deployment at
`app.discernive.com` — including run `3fbae453e6d0f82c9799f957a61fdd8c`
observed while it executed.

This extends `docs/system-gap-review-2026-08-10.md` rather than replacing it.
That review's register is still accurate; this one adds what the live
production inspection found, corrects two of its entries, and records what has
now been fixed.

## Verdict

The build is an honest M1 vertical slice with unusually strong measurement
foundations — independent recall estimation (FR-1.8) is genuinely implemented
against route tables, OpenAPI/GraphQL schemas and CLI help; scoring is
deterministic, strategy-versioned and unit-tested; the Score Integrity block
(FR-6.6) is real and non-strippable; redaction fails closed. The interface is
disciplined and states its own limits better than most shipped products do.

It is also, as of this review, **not delivering a single successful run in
production**, and the reason is a one-line configuration defect, not a design
problem. Two dimensions of seven are implemented (D1/D2), the PRD's defining
security control (§8.3's per-run kernel-isolated sandbox) does not exist, and
the M0 gates that were supposed to precede M1 returned a no-go on score and
finding reproducibility. Nothing here should be marketed as an isolated,
third-party-verifiable assessment.

## Live production incident (found during this review)

Production is at commit `2878dc4`. The runner pod logs show every
control-plane call failing:

```
runner: event delivery failed for "run_started": network error posting to
  https://api.discernive.com/internal/runs/.../events: fetch failed
runner: [intake] Intake failed: intake_failed: fetch failed.
runner run: finished run "3fbae453..." — status=completed, findings=0, capabilities=0
```

**Root cause.** `CONTROL_PLANE_URL` was changed from the in-cluster Service
address to `https://api.discernive.com` in `b078941`, to satisfy the runner's
own "snapshots must be downloaded over HTTPS" rule. That hostname resolves to
`203.0.113.10` — the cluster's **own** ingress LoadBalancer, whose Service
carries `service.beta.kubernetes.io/do-loadbalancer-enable-proxy-protocol:
true` with `externalTrafficPolicy: Cluster`. A pod dialling it is DNAT'd
straight to an ingress-nginx pod that expects a PROXY-protocol preamble the
connection does not carry, so it is dropped. Every event, every snapshot
download, and every result hand-off fails.

**Consequence chain, each link independently worth fixing:**

1. Snapshot intake fails, so the run maps zero capabilities.
2. The deployed runner converts that prerequisite failure into
   `status: completed` with an empty hand-off — the exact incident ADR 0015
   was written to prevent. That fix is merged (`dfcb260`) but **not deployed**.
3. The result POST fails too, so the run is never marked terminal. It sits at
   `running` while the runner process has already finished.
4. The event client retried the undeliverable head event forever, wedging
   every event behind it — including the `run_failed` that would have
   explained the outage — so `flush()` never resolved and the process never
   exited.
5. The UI showed `Running · still working — last update 2s ago` with one
   `Run was enqueued.` line, for the entire run. The heartbeat kept the stream
   looking healthy while it carried nothing.

**Correction to the prior review.** It recorded "Production target was
described as non-production" and the HTTPS snapshot repair as complete. The
repair introduced this outage; the deployment that carries the honest-failure
semantics has not shipped.

## Second live defect: SSE is invisible across replicas

`infra/kubernetes/production/api.yml` runs `replicas: 2`. SSE fan-out is
in-process (`internal/runs/hub.go`, ADR 0006, written when the API was a
single replica). A client streaming from replica A never receives an event the
runner posted to replica B: one durable replay happens at connect, and after
that only the local Hub feeds the stream. The connection stays open, the
heartbeat keeps arriving, and the live-run view sits still — which is worse
than looking broken, because UX-1's whole point is that a long agentic run
must never look stalled.

## Gap register

Priority is by product consequence, not by effort. "Fixed here" means this
review's change set; it still needs deploying.

### P0 — the product cannot be honest or safe without these

| # | Gap | PRD | State |
| --- | --- | --- | --- |
| 1 | Runner cannot reach the control plane in production | §8.2 | **Fixed here** — Service DNS restored, HTTPS rule narrowed to permit cluster-internal names only, deploy-time assertion added |
| 2 | An undeliverable event wedges the queue and the process forever | FR-8.2, UX-1 | **Fixed here** — bounded retry bursts, then drop and advance; `flush()` releases on `close()` |
| 3 | Empty/failed runs still publish a `0/F` grade | §6.3, R11 | Fixed in `dfcb260`, **not deployed**. Report copy that asserted "every mapped capability scored" over an empty set **fixed here** |
| 4 | No per-run kernel-isolated sandbox — the runner executes repo work in a long-lived shared pod | §8.3 AR-1…AR-10, R4 | **Not implemented.** No gVisor, no per-run ephemeral sandbox, no rootless Podman, no egress allowlist proxy, no reaper. Until this exists, executing untrusted repositories is out of scope and isolation must not be claimed |
| 5 | Evidence references are not durable artifacts | FR-3.2, §8.5 | **Not implemented.** Findings carry `evidence[].ref` strings with no S3 object, hash, tenant authorization or viewer behind them. A finding cannot be verified after teardown, which undercuts the evidence-mandatory rule the schema enforces |
| 6 | Configured credentials never reach testing | FR-2.1 | **Not implemented.** `internal/secrets` seals project credentials correctly and nothing ever unseals them — `dispatch.targetEnvVars` forwards only the base URL and attestation. Any product whose capabilities sit behind a login cannot be exercised |
| 7 | Scope presets were cosmetic | FR-8.1, NFR-1/2 | **Partly fixed here** — the turn ceiling and wall-clock timebox now reach the runner and bound each phase. Per-preset capability selection and dimension selection ("Quick = critical capabilities, D1/D2/D7") remain unimplemented |
| 8 | No real browser execution | FR-3.4 | **Not implemented.** No `chrome-devtools` MCP, no Playwright. D1/D2 findings are not produced by driving the product |

### P1 — trust, operability and the loop that makes the product retain

| # | Gap | PRD | State |
| --- | --- | --- | --- |
| 9 | SSE process-local across 2 replicas | NFR-3, UX-1 | **Fixed here** — the open stream re-reads the durable event log on a 2s cursor poll, deduped by the same `lastSeq` watermark. No Redis dependency added; the Hub still serves same-replica events instantly |
| 10 | API readiness was process-only | NFR-12 | **Fixed here** — `GET /readyz` checks DynamoDB and names the failing dependency; K8s readiness repointed; deploy canary asserts it. `/healthz` stays dependency-free liveness |
| 11 | Attempt fencing | — | Not implemented. A stale attempt can still write events/results for a re-leased run |
| 12 | Capability Map is read-only in the UI | FR-1.1, §9.1.3, OQ-4 | **Half-shipped.** The API implements add/patch/delete/restore with provenance; no screen calls any of it. The empty state promised "add capabilities by hand" — an action nothing can perform; **copy fixed here**, the editing UI is not built |
| 13 | Map diff on re-run | FR-1.5 | Not implemented |
| 14 | D3–D7 and adversarial confirmation | §6.1, §7.5 | Not implemented (M3). Reports must state the five unevaluated dimensions explicitly, not omit them |
| 15 | Methodology & Limitations report section | FR-6.5 | Not implemented. Run metadata is retained but never rendered as the required section |
| 16 | Export is JSON only | FR-6.4 | No PDF, no tokenized revocable share link |
| 17 | Compare view and Settings screens | §9.1.7, §9.1.8 | Not implemented; no `/projects/{id}/compare` endpoint. Delta scoring (§6.6) has no user surface, and R15 names longitudinal history as the only durable moat |
| 18 | GitHub issue filing | §7.7 | Not implemented |
| 19 | Scheduled and webhook triggers | FR-8.3 | Not implemented |
| 20 | Monitoring, alerting, runbooks, restore drill | §10.6, NFR-12 | Not implemented. This outage was found by a human reading pod logs, which is the finding |
| 21 | Score reproducibility | NFR-9/NFR-14 | M0 returned no-go. Scores remain experimental; publishing an interval (§6.3) is the PRD's own stated fallback and has not been taken |

### P2

Multi-tenancy is `default`-tenant oriented (M5). WebAuthn absent (M5). Active
DynamoDB queue coexists with unused SQS/DLQ. Dashboard does not lead with the
score (UX-7): a project row shows repo and run status, and the score is only
reachable after selecting the project — no card, sparkline, or open-findings
count as §9.1.1 specifies.

## What this review changed

| Area | Change |
| --- | --- |
| `infra/kubernetes/production/runner.yml` | `CONTROL_PLANE_URL` back to cluster Service DNS, with the hairpin reason recorded inline |
| `runner/src/repo/snapshot.ts` | HTTPS requirement narrowed rather than dropped: `*.svc.cluster.local` joins `localhost` as exempt; lookalike public hosts still rejected (tested) |
| `runner/src/transport/client.ts` | Bounded retry bursts per event (`maxResumeBursts`, default 5), then drop and advance; `close()` releases pending `flush()` waiters |
| `backend/internal/routes/runs.go` | SSE streams poll durable storage every 2s alongside the Hub, closing the cross-replica gap |
| `backend/internal/routes/readyz.go`, `internal/db/client.go`, `cmd/api/main.go` | `GET /readyz` with a real DynamoDB check; readiness probe and deploy canary repointed |
| `backend/internal/dispatch/exec_executor.go`, `runner/src/cli/commands/run-command.ts` | `--max-turns` / `--timebox-minutes` forwarded from the project's scope preset and enforced per phase |
| `frontend/src/pages/ReportPage.vue` | A run that mapped nothing now says so, instead of reporting no gaps and no misses |
| `frontend/src/pages/CapabilityMapPage.vue` | Empty state no longer offers an action that does not exist |
| `.github/workflows/deploy-production.yml`, `tests/production_deployment_artifacts.bats` | Deploy verifies `/readyz` and asserts the runner's control-plane URL, so this outage cannot silently return |

## Recommended sequence

1. **Deploy `dfcb260` plus this change set together.** Deploying the
   assessment-validity fix without the connectivity fix converts every run
   from a false `0/F` into a correct failure — better, but still zero
   successful runs. Deploying connectivity without validity restores the false
   grade path.
2. **Then re-run the Example Math project** and confirm, in order: runner events
   appear live, comprehension produces a map, recall reports a real estimate,
   and the report renders a score with coverage attached.
3. **Credential injection (gap 6) next.** It is the difference between testing
   a landing page and testing a product, and it is comparatively small: the
   sealing half already exists.
4. **Evidence artifacts (gap 5), then the sandbox (gap 4)** before any
   external repository is accepted.
5. Do not restart D3–D7 (gap 14) until NFR-9/NFR-14 are answered — adding five
   more model-generated dimensions to a finding set that has not demonstrated
   stability multiplies the variance the M0 verdict already flagged.

## Positioning constraints this evaluation reaffirms

- No claim of sandbox isolation until §8.3 exists.
- No claim that a score is third-party-verifiable (R11), and no badge.
- Reports must name the five dimensions that were not evaluated, rather than
  presenting a two-dimension assessment as a product quality score.
- Coverage never travels without recall, and neither travels without the run
  mode — all three are enforced in code today and must stay that way.
