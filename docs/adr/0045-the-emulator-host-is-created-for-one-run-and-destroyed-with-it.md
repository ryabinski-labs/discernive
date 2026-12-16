# 0045 — The emulator host is created for one run and destroyed with it

Status: proposed

Follows [ADR 0042](0042-the-emulator-host-is-not-the-cluster.md), which
established *where* mobile work runs and left *when the machine exists*
unanswered. Depends on
[ADR 0039](0039-doks-cannot-host-a-kernel-isolating-runtimeclass.md) for why the
cluster is not a candidate, and on
[ADR 0040](0040-an-app-never-reached-on-a-device-blocks-its-capabilities.md) for
what a run must report when no device was reached.

## Context

ADR 0042 answered OQ-M1 by measurement: DigitalOcean's regular droplets expose
nested virtualisation, a pod on `runner-cluster` cannot open `/dev/kvm` even
where the node can, and so **the emulator host is not the cluster**. A
dedicated droplet booted an accelerated device in about 103 seconds, built a
React Native app in under nine minutes, installed it in 40 seconds and reached
an interactive screen inside it.

What that ADR did not decide is the machine's lifecycle. It recorded the shape
in a consequence — *"a dedicated host is billed hourly and destroyed, so
bring-up measurement costs cents rather than a standing $48/month"* — and then
built exactly one, by hand, for one measurement. `infra/mobile-bringup/README.md`
is explicit that this was deliberate:

> Nothing in the platform reads this. It is not Terraform and deliberately not
> wired into `infra/terraform`: this host is created for one measurement and
> destroyed with it, and giving it managed state would invite it to persist.

So the ephemeral pattern already exists and is already proven — as a manual
three-step runbook (`doctl compute droplet create`, place a single-use JIT
runner registration, `gh workflow run`, `doctl compute droplet delete`) driving
a workflow that is explicitly *"not part of CI and nothing gates on it"*.

The question this ADR answers is whether a **production run** may do the same
thing automatically, and what "the host" is that becomes ephemeral.

### The constraint that decides the shape

`runner/src/mobile/device.ts` connects to the emulator over
`createConnection({ port, host: '127.0.0.1' })`. The device is local to the
runner process, not addressed as a remote host. And
`backend/internal/dispatch/exec_executor.go` executes a run as a **child
process of the dispatcher**, which lives in the `discernive-runner` pod.

Put together, those two facts remove the option most people reach for first.
You cannot leave the runner in the cluster and lend it a device somewhere else,
because nothing in the mobile module knows how to address a device that is not
on its own loopback. Attaching a remote one is not a configuration change; it
is a change to what `device.ts` is, plus exposing ADB — an unauthenticated
protocol that grants arbitrary shell on the device and file transfer to and
from it — across a network the platform does not control.

**So the unit that becomes ephemeral is the run, not the device.** A mobile run
does not borrow a machine; it executes on one.

### Why this is worth deciding now rather than later

Three current facts make the standing-host alternative expensive in a way that
is easy to miss:

- **Mobile capability blocks are not rare, they are total.** Every Android
  capability on a mobile repository is currently blocked before the build
  starts, because the pod the run executes in has no JDK and could not open
  `/dev/kvm` if it had one. Low coverage on a mobile repository today says
  nothing about the product.
- **A device is shared host state.** Ports, installed packages and their data
  outlive a run. FR-M4 asks for one device per run isolated from every other
  run on the host, and `device.ts` implements port-pair selection and teardown
  by hand to approximate it. A host that exists for exactly one run gets that
  isolation from the machine boundary instead of from careful bookkeeping —
  the strongest form of the property, and the cheapest to argue for.
- **A standing host is a standing bill against intermittent demand.** ADR 0042
  priced the in-cluster equivalent at about $48/month recurring for a tainted
  `s-4vcpu-8gb` pool. Mobile runs are episodic; a machine sized for the
  emulator sits idle between them.

## Decision

**A run that needs a device creates its own host, executes on it, and destroys
it. The platform holds no standing emulator capacity.**

Four parts, each of which is a commitment about a failure mode rather than a
convenience.

### 1. The host is created by the dispatcher, from the capability map

The trigger is a run whose capability map contains a `mobile` surface — the
same signal that already gates `run_command` on a `cli` surface and the browser
on a `web` surface in `phases/testing.ts`. Not a project-level flag: the map is
produced by comprehension from the repository, so a repository that stops being
a mobile app stops paying for a droplet without anyone remembering to change a
setting.

A run with no mobile surface must not create a host, and must not be slowed by
the check.

### 2. Teardown is owed by a reaper, not by the happy path

The `defer`-shaped version of this is wrong, and it is wrong in the direction
that costs money silently. A dispatcher that crashes, a pod evicted by the
cluster optimiser — which this repository has already been bitten by, twice —
or a run killed mid-flight all leave a 4-vCPU droplet running with nobody
holding the handle.

So every host is created **tagged with the run id**, and a sweeper reconciles
tags against live runs on an interval, exactly as
`backend/internal/dispatch/sweeper.go` already reconciles leases. The happy
path deletes its own host; the sweeper is what makes the guarantee. An
untagged droplet in the account is a defect in this mechanism and must fail
loudly rather than be tidied away by hand.

**A leaked host must be visible before it is expensive.** The reaper emits its
count, and a non-zero count with no live run is an alert, not a log line.

### 3. Evidence is persisted before the host is destroyed, and teardown is gated on it

This is the part an ephemeral host makes strictly more dangerous, and it lands
on a hop ADR 0042 already flags as unproven: no run has yet handed a device
artifact to the control plane, stored it in the evidence bucket and served it
back by `evidence_id`. The chain is proven to the recorder's own `all()` and to
files on disk, and no further.

On a standing host an unpersisted artifact is recoverable — it is still on the
disk. On an ephemeral one it is gone with the machine, and the report renders
the absence as a run that captured nothing. Given how much of this platform's
history is a gap reported as a result, that is not an acceptable default.

**Teardown therefore waits on persistence and reports its own failure.** A host
that cannot confirm its artifacts reached the control plane is still destroyed
— the reaper's guarantee is unconditional, or it is not a guarantee — but the
run is marked degraded with a reason that names the lost evidence, rather than
completing with a quiet hole in it.

### 4. The image is pre-baked; per-run setup is boot, not install

The spike installs the Android SDK, emulator and system image *from the
workflow*, deliberately, because a failure inside cloud-init on a host with no
shell "returns one bit twenty-five minutes late, while a failure in the
workflow is a red step with a log". That reasoning is correct for a
measurement taken four times and wrong for a path taken on every mobile run:
it puts a multi-minute download in front of every single one.

A snapshot with the SDK, the emulator, the system image and a pre-created AVD
already on it moves that cost to image build time. The diagnosability the spike
was protecting is kept a different way — the *runner* still verifies the
toolchain up front and names what is missing, which is what
`mobile/toolchain.ts` already does.

**The security posture of `infra/mobile-bringup/` carries over unchanged**, and
is not up for renegotiation because the host is now automatic: no SSH key,
`ssh_pwauth: false` because a droplet with no key gets a mailed root password
and password auth left on, `sshd` disabled before the runner registers, and a
read-only status endpoint that runs no shell, accepts no input, serves a fixed
allowlist and never serves the one credential on the box. The cloud-init file
stays pure ASCII, and the assertion that it is stays in the create path — four
droplets died to that lesson, and cloud-init reports `status: done` while
discarding the entire config.

## Options considered

| | lifecycle | where the run executes | recurring cost | why not |
|---|---|---|---|---|
| **A. Ephemeral per-run host** *(chosen)* | created per run, destroyed with it | on the host | none; per-run only | — |
| B. Standing dedicated droplet | always on | on the host | ~$48/mo at `s-4vcpu-8gb` | Pays for idle against episodic demand, and re-introduces cross-run device state as a bookkeeping problem rather than a machine boundary. Wins only if per-run boot proves too slow. |
| C. Standing host, runner pod attaches over remote ADB | always on | in the cluster | ~$48/mo | Requires rewriting `device.ts` away from loopback and exposing ADB — unauthenticated shell and file transfer — over a network. Rejected on the security cost alone. |
| D. Tainted KVM node pool in the cluster | always on | in the cluster | ~$48/mo | Already recorded and declined by ADR 0042: it needs a KVM device-plugin DaemonSet and puts `/dev/kvm` on a shared-kernel node, which is the concern [#240](https://github.com/ryabinski-labs/discernive/issues/240) was opened about. |
| E. Status quo — manual host per measurement | manual | on the host | none | Mobile capabilities stay blocked on every production run. This is not a resting state, it is the current defect. |

**B is the reversal target, not a rejected idea.** If per-run boot plus image
restore proves slow enough to dominate a mobile run's wall clock, or if
teardown reliability cannot be demonstrated, a standing host bought at ~$48/mo
is the correct retreat and requires no change to where the run executes.

## Consequences

- **Cost becomes proportional to mobile testing performed**, and zero when none
  is. The exact per-run figure is not established here — see item 1 below.
- **FR-M4's isolation stops being bookkeeping.** One host per run gives one
  device per run by construction. `device.ts`'s port-pair selection and
  teardown checks stay, as the thing that proves it rather than the thing that
  achieves it.
- **The cluster optimiser stops being a mobile risk.** A droplet outside
  `runner-cluster` is not drained by a consolidation sweep, so the eviction
  class that has twice taken out the runner pod does not reach mobile work.
- **A new failure mode is bought: the host that will not die.** It is bounded
  by the reaper and by alerting on leaked tags, and that is the mechanism this
  decision most depends on being real.
- **A mobile run's latency grows by host creation.** Roughly 100 s of droplet
  boot on ADR 0042's measurement, plus image restore, ahead of the ~9-minute
  build that already dominates. It is a real regression against a hypothetical
  warm host and an improvement over the current state, which is that the
  capability is blocked.
- **Credentials reach a machine the platform created minutes earlier.** The
  no-SSH, no-shell posture is what bounds that, and it is why part 4 refuses to
  loosen it for convenience.
- **`dispatch`'s environment allowlist has to be extended deliberately.**
  `runnerEnvironment()` is a positive allowlist that *replaces* the child's
  environment; a new provider token or host address added anywhere else is
  silently dropped, and the failure surfaces mid-run as an unrelated-looking
  error.

## What this ADR does not answer

Stated explicitly, because a partial answer presented as a whole one is the
failure mode this platform exists to catch.

1. **The per-run cost is not measured, and the billing granularity is an
   assumption.** The ~$48/month figure is ADR 0042's, for a monthly
   `s-4vcpu-8gb`. Whether the provider bills a 35-minute droplet as 35 minutes
   or as an hour changes the unit economics by roughly 2x, and nothing here
   verifies it. **Evidence needed:** one billed run, read off the invoice, not
   off a pricing page.
2. **No production run has ever created a host.** Everything ADR 0042 measured
   was driven from a manually created droplet by a workflow that gates nothing.
   The dispatcher creating, waiting on, executing against and destroying a host
   is entirely unbuilt, and CI cannot cover it — this platform's own history
   says a green suite over fixtures proves nothing about a path that only
   exists live.
3. **Teardown reliability is asserted, not demonstrated.** The reaper is the
   load-bearing part of this decision and does not exist. Until it has been
   observed reclaiming a host after a killed dispatcher, the guarantee in part
   2 is a design intention.
4. **Boot latency on a pre-baked image is unmeasured.** 103 seconds is the
   figure for a droplet from a stock Ubuntu image whose Android SDK was
   installed afterwards by the workflow. A snapshot large enough to hold an
   emulator and a system image may restore slower than a stock image boots, and
   nobody has taken that number.
5. **The iOS half is untouched.** ADR 0042 notes the droplet has no Xcode and
   that the iOS target has never been built at all. Nothing here changes that:
   an ephemeral Linux host is an Android answer, and iOS needs macOS hardware
   whose lifecycle is a different decision with a different cost structure.
6. **Concurrency is unbounded by anything stated here.** Two mobile runs mean
   two droplets. There is no account-level cap in this design, and a runaway
   dispatcher would create hosts as fast as it claimed runs.
