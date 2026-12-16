# ADR 0038: the sandbox boundary is inside the runner, not around it

## Status

Accepted, amended in one place by
[ADR 0039](0039-doks-cannot-host-a-kernel-isolating-runtimeclass.md).

The boundary this ADR fixes is unchanged. Only the third implementation below
moved: `KubernetesJobSandbox` is **withdrawn** — DOKS manages the worker node's
container daemon configuration and overwrites changes to it, so no
kernel-isolating `RuntimeClass` can be installed there durably. A per-run
ephemeral VM (`EphemeralVmSandbox`) replaces it. Read 0039 before acting on the
landing order or on any `RuntimeClass` in this document.

## Context

PRD §8.3 AR-1…AR-10 require a per-run, kernel-isolated sandbox, and issue #189
tracks it as an M2 blocker. Nothing in `infra/` implements any of it today.

The obvious reading of "one ephemeral sandbox per run" (AR-1) is "put the
runner in the sandbox". Two things rule that out.

**AR-8 forbids it in as many words:** "Zero platform secrets in the sandbox —
no model-provider key (**the runner holds it and proxies**), no AgentDraft key,
no platform Stripe key, no DB credentials." The parenthetical is the whole
architecture. The runner is the party that holds `GEMINI_API_KEY`, and it also
holds `RUNNER_HMAC_SECRET` — the key that authenticates every run's events and
hand-off, not merely its own (ADR 0036) — and `RUNNER_SNAPSHOT_TOKEN`, which
reads the customer's source. A runner inside the sandbox is a sandbox holding
the platform's keys.

**ADR 0008 shaped the process tree the other way.** The dispatcher and the
runner CLI ship in one image and the dispatcher `exec`s the runner as a child
process in the same container. There is no per-run pod to harden. Undoing that
would reintroduce the costs ADR 0008 weighed and rejected, and would still
leave AR-8 unsatisfied.

ADR 0037 already had to draw this line once, at the process level: `Bash`,
recall's `--help` enumeration, and `run_command` execute repository-supplied
code, and they were handed the runner's whole environment. The fix built each
child's environment from an allowlist. That is the same boundary this ADR is
about, enforced with the only mechanism available at the time.

## Decision

**The trusted runner stays outside the sandbox. What goes inside is the
execution of repository-supplied code.**

Concretely, that is the three call sites ADR 0037 fenced:

| call site | what it executes |
|---|---|
| `sdk/gemini/builtin-tools.ts` `Bash` | a shell command chosen by the model, in the repository |
| `phases/recall/cli-help.ts` | an executable the repository's `package.json` names |
| `tools/cli-capture.ts` `run_command` | the product under test |

Each stops spawning locally and instead asks a `Sandbox` to execute for it.
`Sandbox` is a seam with three implementations, landed in order:

1. **`LocalProcessSandbox`** — today's behaviour exactly, no isolation. It
   exists so the seam can land with zero behaviour change, and so every
   intermediate state has a name that does not sound like a boundary.
2. **`PodmanSandbox`** — rootless Podman with user namespaces (AR-3), the
   repository mounted read-only (AR-4), resource and wall-clock ceilings
   (AR-7), guaranteed teardown (AR-9).
3. **`KubernetesJobSandbox`** — a per-run Job under a kernel-isolating
   `RuntimeClass` (AR-2), which is the only implementation that may support an
   isolation claim. **Withdrawn by ADR 0039**, which replaces it with
   `EphemeralVmSandbox`; the "only implementation that may support an isolation
   claim" property transfers to the replacement, and no `RuntimeClass` may
   enter this repository's manifests until a handler demonstrably backs it.

`buildChildEnv` (ADR 0037) does not go away when a real sandbox lands. It is
defence in depth on the near side of the boundary: the value that never leaves
the runner cannot be leaked by a sandbox that fails open.

## Consequences

**The runner's own deployment does not change.** AR-2's `RuntimeClass` applies
to the per-run sandbox, not to `infra/kubernetes/production/runner.yml`. That
is what keeps this incremental rather than a rewrite of the run path.

**AR-5 becomes tractable.** A default-deny egress allowlist is only writable
because the runner's own traffic — the model API, the control plane, the
snapshot download — is on the *other* side of the boundary and never passes
through it. The allowlist has to cover what a repository's build legitimately
reaches (package registries, the declared third-party deps) and nothing else.

**A partial implementation must not license a claim.** #189 records the risk
(R4) that "a partial implementation is worse than none if it licenses isolation
claims". Every step before the isolating implementation ships with the sandbox
implementation named in the run's own evidence, so a report can never imply an
isolation property the run did not have.

**The browser is deliberately unresolved.** `tools/browser.ts` drives pages
served by the *target*, not code from the repository, so it sits outside this
boundary as drawn. A target page is still untrusted input, and Chromium is a
large attack surface; whether the browser moves inside is left to the egress
work (AR-5/AR-6), where its network position has to be decided anyway.

## Alternatives considered

**Sandbox the whole runner.** Breaks AR-8 directly, unless the runner is split
into a trusted signer and an untrusted driver. That split is a much larger
change: the evidence chain — envelope signing, the attempt fence, the
recorder's raw bytes — would have to be re-established across a new process
boundary, and every one of those is load-bearing for a guarantee this product
sells.

**A per-run pod for the whole runner (undo ADR 0008).** Same AR-8 problem, plus
the per-run image pull and cold start ADR 0008 rejected.

**Rely on `buildChildEnv` and the existing NetworkPolicy.** They are real
controls and they are not kernel isolation. A repository that achieves code
execution still runs as the runner process, on its filesystem, with its network
position. AR-2 exists because standard container isolation is explicitly "not
sufficient for untrusted code".
