# ADR 0039: DOKS cannot host a kernel-isolating RuntimeClass, so AR-2 leaves Kubernetes

## Status

Accepted. Extends [ADR 0038](0038-the-sandbox-boundary-is-inside-the-runner.md),
which it amends in one place: the third implementation in its landing order.

This ADR is the deliverable of the #234 spike. It is a finding and a
recommendation, not a deployment. Nothing in `infra/` changes with it.

## Context

ADR 0038 fixed *what* the sandbox contains — the execution of
repository-supplied code at three call sites — and named three implementations
to land in order, the third being **`KubernetesJobSandbox`: a per-run Job under
a kernel-isolating `RuntimeClass` (AR-2), which is the only implementation that
may support an isolation claim.**

That third step assumed a `RuntimeClass` backed by `runsc` could exist on the
cluster production runs on. #189 recorded the assumption as an open risk —
"kernel isolation on the DigitalOcean managed cluster may constrain the runtime
choice" — and #234 was scheduled ahead of #231–#233 precisely because a
negative answer changes the architecture rather than the schedule.

The answer is negative.

## Findings

### 1. `runsc` cannot be installed on a DOKS node pool in any supported or durable form

DigitalOcean documents the worker node's container runtime as something it
owns. From [The Managed Elements of DigitalOcean Kubernetes][managed]:

> Once you've added them, we manage their configuration, including the:
> Operating system, Installed packages, File system, Local storage,
> **Container daemon configuration**, Machine size.

and, in the same document:

> While it *is* technically possible to access and alter the worker nodes at
> this time, your changes are overwritten by the reconciler and do not persist.
> In the future, you may not be able to change them at all.

Installing `runsc` means placing a binary on each node and adding a handler to
`/etc/containerd/config.toml`, then restarting containerd. That is the managed
surface, named explicitly, with the reconciler's behaviour stated.

Corroborating evidence from the cluster and the DO API, gathered 2026-08-21:

| check | result |
|---|---|
| `kubectl get runtimeclass` | `No resources found` — nothing pre-installed |
| `doctl kubernetes options versions` | supported features are `cluster-autoscaler, docr-integration, ha-control-plane` — on *every* offered version, including the newest. No sandbox or runtime-class feature exists to enable |
| node inventory | 4 × `s-2vcpu-4gb`, Debian 13 trixie, kernel 6.12.96, containerd 2.2.3 — identical, and all DO-built |
| cluster | `runner-cluster`, nyc3, 1.36.3-do.0, **auto-upgrade enabled** |

### 2. Even the unsupported hand-install would not survive this cluster's node churn

Node ages at the time of the spike were **6d2h, 45h, 17h, and 6h53m**, with one
node already cordoned (`node.kubernetes.io/unschedulable`, added
`2026-08-21T04:30:26Z`) and a `cluster-optimizer-node-gc` DaemonSet recycling
nodes continuously. The cluster is on `1.36.3-do.0` while `1.36.3-do.2` is
offered, with auto-upgrade on — so the whole pool is replaced unattended.

Nodes here turn over on a timescale of **hours**. A node-level mutation would
have to be re-applied by a privileged DaemonSet on every new node, racing
kubelet readiness, on a surface DigitalOcean states it will overwrite. That is
not a foundation for a security boundary.

### 3. The `RuntimeClass` *object* can still be created, which is the dangerous shape

`kubectl auth can-i create runtimeclass` → `yes`. The API object is free; the
handler behind it is what cannot exist. A manifest containing
`runtimeClassName: gvisor` reads to a human reviewer — and to an auditor — as
kernel isolation, while producing pods that either fail to schedule or, worse,
fall through to `runc` depending on how the handler is configured.

This is #189's R4 in its most literal form. **No `RuntimeClass` may be added to
this repository's manifests until a handler demonstrably backs it.**

### 4. DigitalOcean runs gVisor — in App Platform, not in DOKS

DO upgraded App Platform's gVisor deployment to the systrap platform and
reported large throughput gains. So this is a product-surface gap, not a
technical impossibility at DO: the company operates gVisor at scale and does
not expose it through DOKS. Worth a feature request. It is not a plan.

### 5. Untrusted repository code currently shares a kernel with two other products

Not the question #234 asked, but found while answering it and more urgent than
the answer. The cluster is shared. At the time of the spike,
`discernive-runner` was co-scheduled on `default-worker-pool-3mhpo7` with:

- `example-app/mailboxd-0` — another product's mail daemon
- `steada/example-valkey-0` — another product's Valkey instance
- `default/browserless`
- the node's `cilium`, `coredns`, `csi-do-node` and `metrics-server` pods

The node pool carries no taints and no labels. A container escape from
repository-supplied code today reaches other products' data on the same host,
and `csi-do-node` on the same node speaks to block storage.

### 6. AR-3's rootless Podman does not fit the production runner pod as configured

Also outside #234's question, and it lands on #232 directly. Read from inside
the running production runner pod (read-only; no writes, no restart):

| prerequisite | observed | consequence |
|---|---|---|
| `/proc/sys/user/max_user_namespaces` | `15515` | unprivileged user namespaces are permitted — the one prerequisite that holds |
| `/etc/subuid` | absent | no subordinate UID range, so no multi-UID mapping |
| `newuidmap` / `newgidmap` | absent | and they are setuid helpers, which cannot function under `NoNewPrivs: 1` / `allowPrivilegeEscalation: false` |
| `/dev/fuse` | absent | no `fuse-overlayfs`; Podman falls back to the `vfs` driver, which copies every layer, onto an `emptyDir` `/tmp` |
| `CapBnd` / `CapEff` | `0000000000000000` | nothing can regain a capability |
| `Seccomp` | `0` | **the runner pod runs with no seccomp filter at all** |

AR-3 asks for "rootless Podman inside the sandbox with user namespaces for the
product's own containers". What is actually available in this pod is a
single-UID mapping on the `vfs` storage driver. That is a materially weaker
thing than AR-3 describes, and #232 must be written knowing it rather than
discovering it.

The `Seccomp: 0` line is a separate, unrelated gap: a `RuntimeDefault` seccomp
profile is one line of YAML and is simply missing.

## Decision

**AR-2 is not reachable on DOKS. `KubernetesJobSandbox` is withdrawn as ADR
0038's third implementation and replaced by a per-run ephemeral virtual
machine.**

ADR 0038's *boundary* is unchanged, exactly as #234 predicted: it is about what
is isolated, not how. The trusted runner still stays outside; what goes inside
is still the execution of repository-supplied code at the three call sites; the
`Sandbox` seam landed in #237 is unaffected and needs no change. Only the third
implementation's name and mechanism move.

The revised landing order:

1. **`LocalProcessSandbox`** — landed (#230 / #237). No isolation.
2. **`PodmanSandbox`** — #232, unchanged in intent but see finding 6: it must
   be specified against a single-UID `vfs` mapping, or the runner pod's
   `securityContext` must change first.
3. **`EphemeralVmSandbox`** — a fresh VM per run, destroyed at the end.
   Hypervisor isolation, which is *stronger* than the gVisor `RuntimeClass`
   AR-2 names, and needs no `RuntimeClass` at all.

Separately and immediately, **the runner moves to a dedicated tainted node
pool**. This is supported on DOKS today (`doctl kubernetes cluster node-pool
create --taint --label`) and costs $18–24/month, because DOKS states
"scale-to-zero is not supported" so at least one node runs continuously.

It removes finding 5. **It is not kernel isolation and must never be described
as satisfying AR-2** — it changes who shares the kernel, not whether the kernel
is shared.

## Consequences

**PRD §8.3 AR-2 is satisfied by a different mechanism than it names.** AR-2
reads "gVisor `RuntimeClass` (or Firecracker microVM)". The parenthetical is
the path that remains open, and a microVM is the stronger of the two. The PRD
text does not need amending; this ADR records which branch was taken and why.

**#233 (AR-5/AR-6/AR-10) gets harder.** Those requirements were drafted against
Kubernetes primitives — NetworkPolicy between concurrent sandboxes, a per-run
proxy as a sidecar. Off-cluster VMs need an equivalent built from the VM
provider's firewall and a proxy the runner operates. #233 should be re-scoped
once #232 lands.

**#235 (external security review) is unaffected and still gates every claim.**
Nothing in this ADR licenses an isolation claim. `LocalProcessSandbox` is what
production runs today, and the hand-off's `sandbox.isolation` field says
"None." in as many words.

**AR-9's reaper changes shape.** "A reaper Lambda sweeps orphans every 5
minutes" was written for cloud resources and now genuinely applies: an orphaned
VM costs money in a way an orphaned pod does not.

## Alternatives considered

**A second DOKS cluster.** Buys blast-radius separation and nothing for AR-2 —
it is the same managed product with the same reconciler. Costs another control
plane and duplicates ingress, cert-manager and the ECR-pull machinery. The
dedicated node pool above buys the same separation for a fraction of the work.

**Self-managed Kubernetes on DO Droplets.** Gives full control of containerd,
so `runsc` is installable and durable, and keeps everything on one provider.
Rejected: it means owning a control plane, etcd backups, CNI and the upgrade
path, and DOKS's managed Cilium is what enforces the NetworkPolicy that
`runner.yml` already depends on. That is a large permanent operational burden
taken on to obtain a weaker isolation primitive than option 3 gives for less.

**GKE Sandbox / GKE Agent Sandbox.** gVisor as a first-class managed feature,
and Google now ships a variant aimed at exactly this workload. Genuinely the
lowest-effort route to AR-2 as literally written. Rejected for now because it
means a second cloud, a second identity and network story, and cross-cloud
egress for the snapshot download and the control-plane hand-off — a larger
change than the one it avoids. Revisit if option 3 proves expensive.

**Firecracker-backed serverless (Fargate, Fly Machines, Vercel Sandbox).**
Firecracker boots in roughly 125 ms with under 5 MiB of overhead, so the
per-run cost is latency measured in fractions of a second, not the tens of
seconds a full VM boot costs. This is the same shape as option 3 with the VM
lifecycle outsourced, and is the first thing to price against it.

## What this spike did not establish

Stated rather than omitted, because a spike that reports only what it measured
reads as more complete than it is:

- **No performance number was measured.** gVisor's own performance guide gives
  charts, not multipliers, and states that CPU-bound work is unaffected while
  syscall-bound and VFS-heavy work carries the cost. A run's sandboxed workload
  — process spawn, dependency install, a test suite, file I/O — is squarely the
  bad case. Nothing here should be read as "the overhead is small". (DO's
  reported "2× on Node.js, 7× on WordPress" is systrap versus gVisor's older
  ptrace platform, *not* gVisor versus native, and must not be quoted as an
  overhead figure.)
- **No per-run cost model was built** for option 3. Boot latency, hourly
  billing granularity and image-pull cost per run are all unpriced.
- **Nothing was tested.** No `RuntimeClass` was created, no node was modified,
  no VM was booted. The conclusion rests on DigitalOcean's documented behaviour
  and on read-only cluster inspection.
- **The browser remains unresolved**, exactly as ADR 0038 left it.

[managed]: https://docs.digitalocean.com/products/kubernetes/details/managed/
