# 0053 — The environ block is not the environment

Status: accepted

## Context

ADR 0037 gave every child process running repository-supplied code an
environment built from a six-name allowlist. It works. The child's environment
really is clean: `env` from inside a repository command shows `PATH`, `HOME`,
`TMPDIR`, `TZ`, `LANG`, `LC_ALL` and nothing else, whatever the caller passes.

It is the wrong place to hold the line, and #278 measured exactly how wrong.
Under `LocalProcessSandbox` a repository command runs **as a child of the
runner process, under the same uid, in the same PID namespace**.
`/proc/<pid>/environ` is readable by the process owner. So this:

```sh
cat /proc/1/environ | tr '\0' '\n' | grep -E '^(AWS_|GEMINI_)'
```

returned the whole `discernive-runner-runtime` secret — `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `GEMINI_API_KEY` — through the `Bash` tool the
platform hands the model on purpose. One read. No escape, no exploit, and
nothing the deny policy in `sdk/client.ts` inspects: it screens `git
commit`/`push`, `rm -rf`, mutating HTTP under a non-destructive policy and
`gh`/`glab` writes. Reads of `/proc` are not among them, and a denylist that
tried to name them would be guessing at `cat`, `head`, `xxd`, `grep -r`,
`python -c`, a symlink, and a shell redirect.

The blast radius is whatever the leaked IAM principal reaches in account
`123456789012`, which includes `discernive-production-table` — every tenant's
runs, findings and evidence. The mitigating fact is that a deliberately
hostile repository is not today's traffic. The aggravating one is that this
platform's entire premise is executing repositories it has not vetted.

### Why the allowlist could not see it

Because `/proc/<pid>/environ` is not a view of the environment. It is a
verbatim read of the byte range `[env_start, env_end)` recorded in
`/proc/<pid>/stat`: the block the kernel wrote onto the initial stack at
execve(2). Nothing in libc rewrites that block — setenv(3) allocates a new
string and repoints the `environ` array, unsetenv(3) shifts pointers — so a
process cannot clear it by deleting variables, and **deleting them looks like
it worked**.

That property produced a false negative in this issue's own first probe, and
it is the trap anyone writing a test here will fall into: the probe planted
its canaries with `process.env.X = ...`, which never wrote into the block, and
so reported no leak while the leak was open. A canary has to arrive as real
process environment — the way `envFrom: secretRef` delivers one — or the test
passes whether or not the code under it does anything.

## Decision

**A process removes the platform's secrets from its own exec-time environ
block, at startup, before it can execute anything that came from a
repository.**

A process may write its own address space through `/proc/self/mem`. Both
runtimes now do: `backend/internal/procenv` for the Go dispatcher and
`runner/src/sandbox/environ-scrub.ts` for the Node runner. Each reads
`env_start`/`env_end` out of `/proc/self/stat`, parses the block into
`NAME=VALUE` records, and overwrites the **value** bytes of every entry whose
name is not on a short keep list — leaving each `NAME=` prefix and every NUL
terminator where it was, so the record stays well-formed and getenv(3) reports
the variable as present and empty.

Three consequences of that shape are deliberate:

- **A keep list, not a secret list.** Same argument as ADR 0037: a denylist of
  secret names is correct only until someone adds a secret to the pod, and
  nothing about adding it would say so. The keep list holds ten names, each of
  which is read through getenv(3) *after* startup by something that is not our
  code — libc's per-exec lookups, ICU's lazy timezone and locale reads, shell
  bookkeeping. `AWS_REGION` and `TABLE_NAME` are not secrets and are scrubbed
  anyway, because the value of an allowlist is that it does not invite a
  judgment call about which non-secrets are harmless.

- **Go needs no repair afterwards; Node does.** The Go runtime copies every
  string out of the block before `main`, so `os.Getenv` is unaffected. Node
  reads through getenv(3), which returns pointers *into* the block, so a
  blanked value would read as `''` across the whole runner — the run would
  lose its own API key. `scrubEnviron` therefore snapshots `process.env` first
  and repoints `process.env` at that object, reaching the same end state Go
  gets for free: the process serves its environment from memory it owns.

- **Each scrub verifies itself.** A write that returns no error and changes
  nothing is exactly what a wrong address range produces, so both
  implementations re-read `/proc/self/environ` — through the same file an
  attacker would open, not through anything they control — and report whether
  any scrubbed value is still there. An unverified scrub logs at warn rather
  than claiming success.

Both scrubs are **advisory, never fatal**. A dispatcher that cannot scrub its
own environment is still a working dispatcher carrying a known, documented
exposure; making it fatal would convert a defence-in-depth measure into a new
way for the platform to be down, and `minReadySeconds` would then fail the
deploy on top of it.

## Consequences

**What this closes.** The read is gone. A repository command can no longer
recover a platform credential with one `cat`, and the property is pinned by a
test that spawns a real child to read a real `/proc` entry, asserts the leak
reproduces *before* the scrub, and asserts a setenv-planted canary never
reaches the block at all — so the plant cannot quietly degrade into the form
that always passes.

**What this does not close, and must not be described as closing.** A child
running as the same uid can still reach the parent's heap through ptrace(2)
or `/proc/<pid>/mem`, where the secrets live for as long as the process needs
them. This raises the cost of the read from one `cat` to process-memory
inspection. It is not a boundary and does not satisfy **AR-8**; the hand-off's
`sandbox.isolation` string now says so in the same sentence that reports the
scrub, because a clause that named only the half that was fixed would be
precisely the absence-rendered-as-completeness this platform exists to catch.

**What is still owed — and neither remaining fix is a code change.** #278
ranked four fixes and this is not the first of them. The two that matter
remain, and this section originally ranked them as though a developer could
simply pick one up. That was wrong in a way worth correcting here rather than
leaving for the next reader to discover:

1. **Shrink the prize.** `db/client.go:65` builds a
   `NewStaticCredentialsProvider`, so the pod holds a long-lived access key
   pair rather than a scoped, expiring credential. Replacing it caps the loss
   from any future read, including the ones this ADR does not close.

   **What this ADR first said, and what the repository already knew.** This was
   described as "the larger change and the more valuable one", which reads as
   the obvious next task. It is not available as one. `infra/production/iam.tf`
   records why, beside the monitor's own key: *"There is no IRSA/OIDC pod
   identity on this DOKS cluster (docs/adr/0014), so this static key is the
   same mechanism every other in-cluster identity already uses."* All four
   identities — `ecr_pull`, `api_runtime`, `runner_runtime`, `monitor_runtime`
   — are static IAM users **by design**, because the cluster offers nothing
   else. Scoping the key down or having it assume a short-lived role narrows
   the window but leaves a base credential in the same readable process, so it
   reprices the loss rather than capping it.

2. **Land the kernel boundary** — `PodmanSandbox` / `EphemeralVmSandbox`, ADR
   0038 as revised by ADR 0039, tracked as #189. That is what removes the read
   rather than repricing it, and it is blocked on the same cluster. ADR 0039
   found DOKS cannot host a kernel-isolating `RuntimeClass`; ADR 0042 then
   measured a pod failing to `open()` `/dev/kvm` with the device present, the
   permission bits granting it and the group supplied — the device cgroup
   allowlist is what refuses, and only a privileged container or a device
   plugin changes that.

So the honest statement is that **both remaining fixes are infrastructure
decisions, not development tasks**: a device plugin plus a dedicated node pool
(ADR 0042 prices that at about $48/month recurring), or moving this workload
off DOKS. Writing them as a ranked backlog implied a developer could pick one
up, and the effect of that error is a reader planning against an option this
repository had already refuted in two places. This ADR buys time for whichever
decision gets made. It does not substitute for either, and it cannot be
followed by a code change that does.

The three fixes #278 also considered and this ADR declines, with reasons:
running repository code under a different uid (the pod runs as a single
non-root uid with `capabilities: drop: ["ALL"]`, so it cannot `setuid` to
anything); `hidepid=2` on `/proc` (needs a remount, so `CAP_SYS_ADMIN` — the
one capability that must not come back); and a deny rule on `/proc` reads in
the tool policy (a denylist against `cat`, which is not a mechanism).

**No exposure occurred on account of this work.** The canaries in the probe
and in the tests are synthetic strings; no real secret was read, printed or
logged, and nothing ran against the cluster. The standing rule is that a
suspected exposure names the secret and recommends rotation, so, explicitly:
`discernive-runner-runtime` does not require rotation for this.

Refs #278, #189, ADR 0037, ADR 0038, ADR 0039, PRD §8.3 AR-6/AR-8.
