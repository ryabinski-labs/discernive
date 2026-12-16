# Runbook: `api-unready`

> `GET /readyz` has failed consecutive probes, or the API is unreachable.

## What this means

`/readyz` is dependency-aware: it returns 503 when the replica answering it
cannot reach its DynamoDB table. `/healthz` deliberately checks nothing and is
the liveness probe, which is why a replica that had lost its database once
still reported Ready — that split is in `backend/internal/routes/readyz.go` and
is the reason this alert probes readiness and not health.

Kubernetes already reads `/readyz`, but a readiness failure only removes a
replica from the Service. That is a routing decision, not a page. When *every*
replica fails it, the Service has no endpoints and the product is down for
every caller — silently, because nothing in the request path is left to log an
error. This alert is what turns that into a message.

The monitor probes the in-cluster Service address, not the public hostname. A
probe of `https://api.discernive.com` from inside the cluster would hairpin
into the PROXY-protocol ingress and fail for a reason that has nothing to do
with readiness — the same trap that caused the 2026-08-10 outage.

**What it does not mean.** It does not mean runs are failing. A run already in
flight talks to the API through the same Service, so it will be affected, but a
stalled run raises its own alert (`run-stalled`) and has its own cause.

## What to check

### 1. What does readiness actually say?

The alert body carries the last failure verbatim, including the body `/readyz`
returned, which names the dependency that failed. If it says the table is
unreachable, start at step 3.

```sh
kubectl get endpoints discernive-api
kubectl get pods -l app.kubernetes.io/name=discernive-api
```

No endpoints, or every pod `0/1 Running` → total outage, confirmed.

### 2. Is it the whole deployment, or one replica?

```sh
kubectl describe pods -l app.kubernetes.io/name=discernive-api | grep -A5 'Readiness'
```

One replica unready with the others serving is not an outage: the PodDisruptionBudget
holds `minAvailable: 1` and traffic is being routed away correctly. Watch it;
do not intervene yet.

### 3. Can the API reach DynamoDB?

The API image is distroless — no shell, no `wget`, so you cannot exec into it.
Check from outside:

```sh
kubectl logs deploy/discernive-api --since=15m | grep -E '"path":"/readyz"|status":503'
aws dynamodb describe-table --table-name "$TABLE_NAME" --query 'Table.TableStatus'
```

The readiness log line names which dependency failed — that is the one fact the
endpoint was built to carry.

### 4. Did something just change?

```sh
kubectl rollout history deploy/discernive-api
kubectl get events --sort-by=.lastTimestamp | tail -20
```

A rollout in the last few minutes makes this a bad deploy until proven
otherwise.

## What to do

**Safe without waking anyone:**

- **Bad rollout.** Roll back. `minReadySeconds` on the Deployment means a
  boot-crash should already have failed the rollout rather than shipping behind
  it, so a rollout that reached this state is worth undoing quickly and
  diagnosing afterwards.

  ```sh
  kubectl rollout undo deploy/discernive-api
  ```

- **One unready replica, others serving.** Delete the pod and let it be
  rescheduled.

- **Missing or wrong configuration.** The API refuses to boot on several
  misconfigurations by design (`MAIL_MODE` outside `smtp` in production, the
  local default master key). Those produce a crash-loop, not an unready
  replica — check `kubectl logs --previous` and fix the manifest rather than
  restarting.

**Wake someone if:**

- The table is unreachable from the API but reachable from your own credentials.
  That is an IAM or network change, and guessing at it makes things worse.
- Readiness recovers and fails repeatedly. Flapping is a different problem from
  being down and it will not fix itself.

## Afterwards

If this fired during a deploy, the deploy verification should have caught it:
`.github/workflows/deploy-production.yml` curls both `/healthz` and `/readyz`
after the rollout, and `tests/production_deployment_artifacts.bats` pins that
it does. A deploy that went green while readiness was failing is a gap in that
check.
