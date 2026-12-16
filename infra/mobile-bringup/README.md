# The mobile bring-up host

The recipe for the throwaway host that took the #247 M6a measurements recorded
in [ADR 0042](../../docs/adr/0042-the-emulator-host-is-not-the-cluster.md).

It is committed for one reason: the measurement it produced -- boot 102 s,
build under 9 min, install 40 s, launch 12 s, and an app reached on a real
device -- is a number M6b has to re-take on real hardware, and a host that
exists only in a session transcript is a measurement nobody can repeat. The
droplet it built is destroyed. This file is what survives it.

Nothing in the platform reads this. It is not Terraform and deliberately not
wired into `infra/terraform`: this host is created for one measurement and
destroyed with it, and giving it managed state would invite it to persist.

## Using it

```sh
# 1. Create the host. 4 vCPU is not arbitrary -- the emulator itself reports
#    "AVD will run more smoothly with 4 CPU cores" at 2, and whether 2 vCPU
#    suffices is still open (ADR 0042, "does not answer" item 4).
doctl compute droplet create mobile-spike-247 \
  --region nyc3 --size s-4vcpu-8gb --image ubuntu-24-04-x64 \
  --user-data-file infra/mobile-bringup/cloud-init.yaml --wait

# 2. Generate a single-use JIT runner registration and place it. The four
#    labels must ALL be passed: generate-jitconfig stores exactly what it is
#    given, and omitting the three defaults leaves a runner that can never
#    match `runs-on: [self-hosted, linux, x64, mobile-spike]`.
gh api -X POST repos/OWNER/REPO/actions/runners/generate-jitconfig \
  -f name=mobile-spike-247 -F runner_group_id=1 \
  -f 'labels[]=self-hosted' -f 'labels[]=linux' \
  -f 'labels[]=x64' -f 'labels[]=mobile-spike' \
  --jq .encoded_jit_config > jitconfig.b64
# ... place at /opt/jitconfig.b64 on the host and restart spike-runner.

# 3. Dispatch the workflow, then destroy the droplet.
gh workflow run 'mobile bring-up spike (#247)'
doctl compute droplet delete 594526454
```

## Two things that will cost you a day if you skip them

**The file must be pure ASCII.** cloud-init decodes user-data as latin-1. One
UTF-8 em dash inside a comment arrives as a C1 control character, YAML rejects
it, and cloud-init discards the *entire* config as "empty cloud config" while
reporting `status: done`. Four droplets died this way. Validating with Python's
`yaml.safe_load` does not catch it, because Python decodes UTF-8. Assert ASCII
before creating the droplet:

```sh
LC_ALL=C grep -n '[^\x00-\x7F]' infra/mobile-bringup/cloud-init.yaml && exit 1
```

**The JIT runner is single-use.** It deregisters after exactly one job. A second
push finds no runner and queues until the workflow's timeout. Re-place
`/opt/jitconfig.b64` and restart `spike-runner` before every dispatch.

## What is deliberately not here

No SSH key, and `runcmd` disables `sshd` before the runner registers. A droplet
created with no SSH key does not get *no* SSH -- DigitalOcean generates a root
password, mails it, and leaves password authentication on; `ssh_pwauth: false`
closes that explicitly.

What replaces a shell is `/opt/status.py`: a read-only endpoint on :8080 that
runs no shell, accepts no input, serves a fixed allowlist of log files, expires
after an hour, and does not serve `/opt/jitconfig.b64` -- the one credential on
the box.

The Android SDK, emulator and system image are installed by the *workflow*, not
by cloud-init, for the same reason: a failure inside cloud-init on a host with
no shell returns one bit twenty-five minutes late, while a failure in the
workflow is a red step with a log.
