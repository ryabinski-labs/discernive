# 0024 — a green main releases itself

Status: accepted

Supersedes the guard in `tests/production_deployment_artifacts.bats` that read
"production image publishing requires a manual release".

## Context

There was continuous integration and there was a deploy workflow, and nothing
in between. Shipping a commit meant two `workflow_dispatch` runs, in order, by
someone who remembered both:

1. `publish-production-images.yml` with the full commit SHA, to build and push
   `discernive/api:git-<sha>` and `discernive/runner:git-<sha>`.
2. `deploy-production.yml` with the same SHA.

Every deploy in the workflow's history was hand-triggered. The predictable
consequence is what the repository looked like on 2026-08-16: the last deploy
ran at 10:07Z, `#170` merged at 10:56Z and `#172` at 19:33Z, and neither was in
production. Nobody had decided not to ship them. The question "is this live?"
had no answer short of comparing an ECR tag against `git log`, so in practice
it went unasked.

Two failure modes came from the gap itself rather than from anyone's
diligence. Forgetting step 1 deployed manifests naming a tag that was never
built — `kubectl` accepts them and the truth arrives five minutes later as a
rollout timeout (closed separately by the ECR pre-check). And main moving
between the two dispatches meant the images and the deploy could describe
different commits, which is why step 1 grew a `git_sha` input at all.

The counter-argument for keeping it manual was that a deploy should be a
decision. That argument holds only if someone is actually making the decision
each time. Here the decision had degenerated into "whenever somebody notices",
which is not a safety property — it is just latency with a story attached.

## Decision

A push to `main` whose CI run goes green publishes that commit's images and
deploys it, with no human step.

**Triggered by CI completing, not by the push.** `publish-production-images.yml`
gains a `workflow_run` trigger on the `CI` workflow, filtered to `main`. A
`push:` trigger would start building images alongside the very run deciding
whether the commit is any good, and on a single-runner pool the two contend
for the same host. The job additionally requires
`workflow_run.conclusion == 'success'` and `workflow_run.event == 'push'` —
the event fires for failures, cancellations, and the `pull_request` runs that
also target `main`, none of which describe a commit that is on `main` and
passed.

**The deploy is called, not chained.** `deploy-production.yml` gains a
`workflow_call` entry point taking the same `git_sha` it already took from
`workflow_dispatch`; the publish workflow calls it with the SHA it resolved.
Hanging a second `workflow_run` off the publish workflow was rejected: that
event carries a *branch head*, so a dispatch that deliberately published an
older commit would then deploy whatever `main` happened to be — reintroducing
exactly the drift the `git_sha` input exists to close. Calling passes the
commit by value, and the ECR verification in the deploy still proves the
images for that commit exist.

**One release at a time, never cancelled.** `concurrency: production-release`
on the caller and `production-deploy` on the deploy job, both with
`cancel-in-progress: false`. Two merges a minute apart must not deploy
concurrently, because whichever `kubectl apply` lands last decides what
production runs regardless of which commit is later. And a job that has begun
mutating the cluster has to reach its rollout checks rather than be abandoned
half-applied — which is why cancellation is wrong here even though it is right
for CI.

**Manual dispatch keeps working, unchanged in meaning.** Re-releasing an older
commit is still a `workflow_dispatch` with a `git_sha`. A `deploy` boolean
(default true) covers the case where images are wanted without a deploy.
Dispatching `deploy-production.yml` on its own is still possible and still
verifies its images first.

**The SHA is resolved once and validated.** A single step computes
`inputs.git_sha || workflow_run.head_sha || github.sha`, rejects anything that
is not 40 hex characters, and exports it; the checkout, the image tag and the
deploy all read that one output. A short SHA would check out and tag happily
and then fail the deploy's ECR lookup, which builds the tag from the full form.

## Consequences

**Production tracks main within one CI cycle.** That is the point, and it is
also the cost: there is no longer a window in which a merged commit is
knowingly held back. Anything that must not ship on merge has to not be merged
— a flag, a branch, or a `deploy: false` dispatch.

**The drift gate now red-lights `main`, not just a deploy someone chose to
run.** `terraform plan -detailed-exitcode` fails the deploy when production no
longer matches `infra/production/`, and everything under that directory is
still applied by hand. Under manual deploys, drift was discovered when someone
tried to ship. Now it surfaces on the next merge and stays red until applied.
This is an improvement in honesty and a real increase in how loudly unapplied
infrastructure complains. It is not a licence for a workflow to apply it: no
workflow gains apply rights over DNS, IAM or CloudFront.

**A release consumes shared fleet capacity on every green main.** Image builds
use a Docker-capable general-purpose runner, while deployment can use any
Linux/X64 runner. Releases remain serialized against each other but no longer
wait for one named host.

**Rollback is still `workflow_dispatch` with the previous SHA**, and is
unaffected by any of this — the images for older commits remain in ECR under
immutable tags. Automatic rollback on a failed verification step was
considered and not built: the deploy's own `rollout status` and public-path
checks fail the run and leave the previous ReplicaSet in place for the API and
runner, but the frontend `s3 sync --delete` and CloudFront invalidation are
not transactional, so an automatic reversal would have to be written and
tested rather than assumed. Recorded here as the next thing this workflow is
missing.
