# Runbook: `dispatch-failure-rate`

> Runs are failing at a rate that suggests the platform, not one target.

## What this means

Of the runs that reached a terminal state in the window, more than the
threshold share failed. The alert body lists the distinct `failure_reason`
strings with counts, and that list is the fastest triage available: the reason
string already names the stage that failed.

Cancelled runs are in neither half of the ratio. A human stopping a run is
neither a platform success nor a platform failure, and counting cancellations
in the denominator would let a busy operator dilute a real failure rate below
the threshold.

**What it does not mean.** It does not, on its own, mean the platform is
broken. One customer whose staging environment is down produces failed runs
that are entirely the platform working correctly. The minimum sample size stops
a single bad run from paging anyone, but it cannot tell the two apart —
separating them is step 1.

## What to check

### 1. One project, or many?

This is the whole question. The alert body's failure-reason list usually
answers it on its own — identical reasons across every failure means one cause.

```sh
aws dynamodb query \
  --table-name "$TABLE_NAME" --index-name GSI2 \
  --key-condition-expression 'GSI2PK = :pk AND GSI2SK >= :since' \
  --expression-attribute-values '{":pk":{"S":"STATUS#failed"},":since":{"S":"<window start, RFC3339>"}}' \
  --query 'Items[].{project:project_id.S,run:run_id.S,reason:failure_reason.S}'
```

All one `project_id` → that customer's target or credentials, not the platform.
Say so, and close the alert. Many projects → keep going.

### 2. What stage is failing?

`failure_reason` is written by `FailRun` and names the stage verbatim
(`dispatch: resolving project …`, `dispatch: executing run …`). Group by it.

- **`resolving project`** — the API cannot read project state, or a credential
  cannot be unwrapped. Check `SECRETS_MASTER_KEY_LOCAL` is byte-identical in
  `discernive-api-runtime` and `discernive-runner-runtime`; a mismatch fails
  credentialed runs with `cipher: message authentication failed` while
  uncredentialed ones keep passing, which is exactly this alert's shape.
- **`executing run`** — the runner subprocess is dying. Go to step 3.

### 3. Is the runner dying, and how?

```sh
kubectl logs deploy/discernive-runner --since=1h | grep -Ei 'error|fatal|exit'
kubectl get pods -l app.kubernetes.io/name=discernive-runner
```

Restarts climbing → the container is crash-looping and the run failures are a
symptom.

### 4. Is the model provider the cause?

```sh
kubectl logs deploy/discernive-runner --since=1h | grep -Ei 'quota|429|unauthorized|invalid api key'
```

An expired or rotated `GEMINI_API_KEY` fails every live run at once.
`RUNNER_REQUIRE_LIVE_MODEL=true` in production means a missing credential is a
refused run rather than a silent fixture replay — which is the intended
behaviour, and it looks like this alert.

## What to do

**Safe without waking anyone:**

- **One project.** Nothing to do to the platform. Tell the customer their
  target or credentials are the cause, and note it — a run failing because a
  staging environment is down is a product experience problem worth recording,
  not an incident.
- **Crash-looping runner.** Roll back the runner deployment if the restarts
  began with a rollout.
- **Expired model credential.** Rotate the secret and restart the runner.

**Wake someone if:**

- Failures span every project and no single stage explains them.
- The failure reason is a `cipher: message authentication failed` — that is a
  key mismatch between two deployments, and the wrong guess about which side to
  change can make project credentials permanently unreadable.

## Afterwards

If the cause was a credential mismatch between the API and dispatcher, the boot
guard in `backend/cmd/dispatcher/main.go` (`checkSecretsMasterKey`) is supposed
to turn that into a crash-loop the deploy catches. It cannot verify the two
processes hold the *same* key — nothing short of a trial decrypt could — so a
same-but-wrong pair still gets through. That limit is known and documented
there; if it bit you, say so on the issue rather than re-discovering it.
