# 0051 — A capability is served somewhere in particular

Status: accepted (implemented in #329)

## Context

Example reviewed run `e315b7bb…` (2026-08-27, 155 capabilities) against
their own production and repository, and disproved six of its claims. Four
of the six are one defect.

Their project is configured with the two origins the model allows:

```
base_url      = https://app.example.dev/
api_base_url  = https://mbx.example.dev
```

Their product is served from at least five:

| Service | Origin | What the run did |
|---|---|---|
| web app | `app.example.dev` | correct |
| mailbox | `mbx.example.dev` | correct |
| discovery (`bootstrapd`) | `bootstrap.example.dev` | probed at `mbx`; reported "no endpoint answered with anything other than a refusal to accept the caller" (High). `GET /v1/params` answers 200, unauthenticated, at its real origin |
| relay (`relayd`) | `relay.example.dev:9090`, **raw TCP** | probed over HTTPS at `mbx`. `net.Listen("tcp", addr)` — only `/metrics` and `/healthz` are HTTP. Two High findings against an HTTP API that does not exist |
| blog (`blogpublish`) | `example.dev` / `publish.example.dev` | four `api:blog:*` capabilities probed at `mbx`. `view-contract` needs no identity at all |
| invites | SES Lambda, no HTTP endpoint | probed at `mbx`, blocked on identity. `mailboxd` registers no invite route |

`backend/internal/db/capability.go` has no host field. The runner probes
every capability at `config.targetEnv.baseUrl`
(`runner/src/phases/testing.ts`). So a capability's origin is not a property
of the capability — it is a property of the run, and there are two of them.

This has happened before. `APIBaseURL`'s own doc comment records run
`dd0d91df` (2026-08-13) losing all 44 of its `api:*` capabilities to a CDN
answering the SPA shell for every path, "reported as 44 separately-worded
blocks rather than one missing setting (issue #150)". The fix then was to
add a second origin. The model still stops at two, so the same bug returns
for any product with three.

The failure mode is what makes it expensive: a wrong-origin probe does not
fail loudly. It gets someone else's 404, someone else's 401, or an SPA
shell with 200 and `text/html`. Every one of those reads as a real finding
about the product, and is written up with full confidence.

## Decision

A capability carries the origin it is served from.

1. **`Project.AllowedOrigins []string`** replaces the `BaseURL` +
   `APIBaseURL` pair as the authorization boundary. Operator-declared,
   attested, and each entry checked by `safety.Checker.CheckHostname` on
   the way in — exactly the rules `BaseURL` obeys today. `BaseURL` remains
   as the default origin and the web surface's origin; `APIBaseURL` is
   retained as an alias for a single-entry allowlist so no existing project
   has to be migrated.

2. **`Capability.Origin string`** (optional). Written by the comprehension
   phase from the repository evidence it is *already reading* — a listener
   address, a deployment manifest, a service's own config. Empty means "the
   project default", which is every capability on a single-origin product.

3. **A model-authored origin is validated, not trusted.** An `Origin` that
   is not in `AllowedOrigins` is **demoted, not rejected**: the capability
   falls back to the default origin and the run discloses the demotion, the
   same way `RewrittenApplicability` discloses a rewritten applicability
   claim. A model must never be able to point the runner at a host the
   operator did not authorize, and a bad field must never fail a run.

4. **`Capability.Protocol`** — `http` (default) or `non_http`. A raw TCP
   listener and an event-driven Lambda are not HTTP APIs. A `non_http`
   capability is `blocked` with a stated reason **before the testing phase
   opens**, not after a probe invents a failure for it.

5. **Readiness probes once per distinct origin**, not once per capability.
   Example is five probes for 155 capabilities.

   The result is **advisory**: it is recorded and reported, and it does not
   block anything. `checkHttp` wants 2xx/3xx on `/`, and a service origin
   answering 404 there is completely ordinary — `bootstrap.example.dev`
   serves `GET /v1/params` and very plausibly nothing at its root. Blocking
   a capability because its origin's root path 404s would be this same
   false negative in a new place, so the check earns its keep by telling a
   reader which origin was already refusing connections when a finding
   against it appears, not by making the decision itself. A secondary
   origin that is down is likewise never a provisioning failure: the base
   URL is the target, the rest of the product is still testable, and
   failing the run would trade one wrong finding for no report at all.

## Cost

This must not turn one wrong bill line into a bigger one. It does not, and
the reason is that the current behaviour is the expensive one.

**No new model calls.** The origin is derived in comprehension, which
already reads the repository for exactly this kind of evidence. It is an
additional field on an object that phase already emits — not a new query,
not a new phase, not a per-capability round trip.

**Strictly fewer model turns.** The saving is item 4. Today a capability
that cannot be reached still enters a testing batch and spends a full
producer turn per dimension inventing a finding about it. Example had
roughly fourteen such capabilities across relay, invites, blog and
discovery. Under this decision they are `blocked` before the batch is
built, and cost nothing.

**Cost per successful task is the unit, not cost per request.** A finding
that the customer disproves has an infinite cost per successful task: the
tokens were spent, the answer was wrong, and it generated rework on both
sides. Four of Example's six disproved claims are in that category.

**Probe cost is bounded by origins, not capabilities** (item 5), so the
readiness cost of a five-service product is five HTTP requests, not 155.

The measurement that settles it: total input/output tokens and `blocked`
count for a Example-shaped run before and after, plus the count of findings
whose origin was demoted under item 3.

## What implementation changed

Three things were decided while building this that the decision above did
not settle, recorded here rather than left in commit messages.

**The resolvers exist twice.** Go for the control plane, TypeScript for the
runner — and the runner's is the copy that decides where a probe is sent, so
a divergence between them is not cosmetic. Neither copy owns the answer:
`runner/src/phases/capability-origin.cases.json` does, and both suites
assert against it verbatim, expected reason text included. Same arrangement
as `capability_map.schema.json`, canonical in `runner/src/schemas` and
mirrored into the backend under a byte-for-byte conformance test.

**`CheckHostname` is a production-target guard, not an IP filter.** Item 1
says `AllowedOrigins` "passes the same `safety.Checker.CheckHostname` gate
`BaseURL` does", and that is exactly what it does — no more. That gate
refuses production-looking hostnames; it does not refuse private or
link-local addresses, and `http://169.254.169.254` is accepted for
`base_url` today. `allowed_origins` is deliberately no stricter and no
looser: **parity with `base_url` is the contract**, and the tests assert
parity rather than an absolute safety property. Widening what that gate
refuses is a separate decision with its own argument. What this field does
buy is narrower and still worth having: a capability's origin is written by
a model, this list is written by an operator, and a claim that is not on it
is demoted rather than dialed.

**A full URL in the `origin` field is normalized, not dropped.** A bare
`mbx.example.dev` is refused because its scheme would have to be invented,
and that invention is where a wrong host comes from. `https://mbx.example.dev/v1/params`
invents nothing — the host is written out and the path is simply in the
wrong field — so it is reduced to its origin rather than losing a real
capability's real host to punctuation.

## Consequences

- Every `api:*` finding in a report from before this change is suspect
  whenever the product has more than two origins. Run `e315b7bb…`'s
  `api:relay:*`, `api:blog:*`, `api:invites:*` and `api:discovery:*`
  findings are known-false and should be voided rather than re-litigated.
- `recall_estimate` improves for free on multi-origin products: an entry
  point that could never be matched because it was probed at the wrong host
  stops counting as a miss.
- A single-origin product is unaffected. `Origin` empty, `Protocol` default,
  one readiness probe — byte-identical behaviour to today.
- `AllowedOrigins` widens what one project may dial, so it is the new place
  that argument lives. It is why item 1 puts every entry through the same
  `CheckHostname` gate as `BaseURL` — with the limits of that gate stated
  above — and item 3 refuses to let a model add one. Enforcement is at the
  tool layer (`http-capture.ts` and `browser.ts` resolve every request
  against the attested set); `ResolveOrigin` decides which attested origin a
  capability is described as living on, and can never extend the set.
