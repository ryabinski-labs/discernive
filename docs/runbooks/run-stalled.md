# Runbook: `run-stalled`

> A run has been in `running` for longer than its timebox plus grace.

This is the alert written for the 2026-08-10 outage. Read
`docs/product-evaluation-2026-08-10.md` once, in daylight, before you are ever
paged by it — the shape of that incident is the shape of this alert.

## What this means

A dispatcher claimed the run and is still alive: it is refreshing its lease, so
`internal/dispatch.Sweeper` has correctly left the run alone. The run is simply
not finishing. Two causes produce this:

- **The runner cannot reach the control plane.** Events, snapshot downloads and
  the terminal result hand-off all POST back to `CONTROL_PLANE_URL`. When that
  route is broken the run makes no progress, posts no error, and the event
  client retries the head event forever — so the `run_failed` that would have
  explained it never gets through either. This is exactly 2026-08-10.
- **The run is genuinely slow.** A large target, a degrading model provider, or
  a timebox set lower than the work needs.

**What it does not mean.** It does not mean the API is down: the API was
healthy for the whole of 2026-08-10 and `/readyz` returned 200 throughout. If
`api-unready` is not also firing, do not start there. It also does not mean a
dispatcher died — that is the sweeper's job, and it produces a requeue or a
terminal failure, not this.

## What to check

The alert body carries the project ID, run ID, age and lease. Have them to hand.

### 1. Is the run actually moving?

Run events live under `PK = RUN#<run-id>`, `SK = EVENT#<zero-padded seq>`.

```sh
aws dynamodb query \
  --table-name "$TABLE_NAME" \
  --key-condition-expression 'PK = :pk AND begins_with(SK, :sk)' \
  --expression-attribute-values '{":pk":{"S":"RUN#<run-id>"},":sk":{"S":"EVENT#"}}' \
  --no-scan-index-forward --max-items 20
```

Events still arriving with increasing sequence numbers → the run is slow, not
stuck; skip to *What to do*. A single `Run was enqueued.` and nothing after it
→ the runner's route back is broken. That signature is 2026-08-10.

### 2. Can the runner reach the control plane from inside its own pod?

This is the check that identifies the incident, and it has to run from the
runner pod. The runner image is Alpine and has a shell and busybox `wget`; the
API image is distroless and has neither, so do not try to exec into that one.

```sh
kubectl exec deploy/discernive-runner -- \
  sh -c 'wget -qS -O /dev/null "$CONTROL_PLANE_URL/healthz"'
```

Hanging, or connection reset → the route is broken. Compare what the runner is
pointed at against the in-cluster Service:

```sh
kubectl exec deploy/discernive-runner -- printenv CONTROL_PLANE_URL
# expected: http://discernive-api.default.svc.cluster.local
kubectl get svc discernive-api -o jsonpath='{.spec.clusterIP}{"\n"}'
```

If `CONTROL_PLANE_URL` is the public hostname (`https://api.discernive.com`)
you have found it. That name resolves to the cluster's own ingress
LoadBalancer, whose Service carries
`service.beta.kubernetes.io/do-loadbalancer-enable-proxy-protocol: true` with
`externalTrafficPolicy: Cluster`. A pod dialling it is DNAT'd to an
ingress-nginx pod expecting a PROXY-protocol preamble the connection does not
carry, and the packet is dropped. That is commit `b078941` happening again.

### 3. Is the dispatcher alive and claiming?

```sh
kubectl logs deploy/discernive-runner --since=30m | grep -Ei 'dispatch|sweep'
```

### 4. Is the model provider degraded?

```sh
kubectl logs deploy/discernive-runner --since=30m | grep -Ei 'gemini|provider|quota|429'
```

Check this before blaming the network. A provider returning 429 for twenty
minutes produces the same silence.

## What to do

**Safe without waking anyone:**

- **Broken route (step 2).** Set `CONTROL_PLANE_URL` back to
  `http://discernive-api.default.svc.cluster.local` and restart the runner
  deployment. The rule the original change was trying to satisfy — snapshots
  download over HTTPS — is about the *target*, not the control plane.

  ```sh
  kubectl rollout restart deploy/discernive-runner
  ```

- **End the run honestly.** A stuck run showing "still working" is worse than a
  failed one, because it is lying to whoever is watching it. Cancel it from the
  app (`/runs/{id}/cancel` requires an operator session, so use the UI or a
  session token — it is not reachable by exec'ing into a pod).

- **Genuinely slow and progressing.** Do nothing. Note the project's timebox;
  the fix is configuration, not intervention.

**Wake someone if:**

- Every run is stalling, not one. That is a platform outage, not a run.
- The route is fine, the dispatcher is alive, and the run still produces no
  events. That is a failure mode nobody has seen, and it should be looked at
  while it is still reproducible.

## Afterwards

If the cause was a broken control-plane route, check that deploy verification
caught it — `.github/workflows/deploy-production.yml` asserts the runner's
control-plane URL for exactly this reason, pinned by
`tests/production_deployment_artifacts.bats`. If it did not fire, that
assertion has a gap, and closing the gap is the real fix.
