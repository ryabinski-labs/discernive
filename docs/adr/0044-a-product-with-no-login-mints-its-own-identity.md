# 0044 — A product with no login mints its own identity, and the run must hold it

Status: accepted

## Context

The platform models exactly two ways a run can be authenticated. `ModeBCredentials`
in `runner/src/env/readiness.ts` is a union of `PasswordCredentials` and
`MagicLinkCredentials`, and `ResolvedAuthState.kind` in `runner/src/env/types.ts`
has two values:

```ts
/** `'anonymous'` when no test credentials were supplied; `'credentialed'` once a login smoke check has passed. */
readonly kind: 'anonymous' | 'credentialed';
```

Both are shapes of the same assumption: a product has accounts, and a run
becomes a user by presenting a stored secret to a login endpoint. ADR 0032's
capability schema never shared that assumption — `auth_mechanism` has admitted
`'none'` since it was written — but nothing downstream of comprehension can act
on it.

A third shape exists and is not rare. In an end-to-end-encrypted product there
is nothing for a server to authenticate *against*: the client generates a
keypair, and the public half **is** the account. There is no registration to
perform, no password to store, and no email to read. Identity is minted, not
presented.

### What that costs today, measured against a real target

`example-app` is such a product. Its identity is an X25519 keypair generated in the
client, and its server derives the account name from the public half:

```go
// server/internal/mailbox/auth.go
if len(pubHex) < 16 || deviceID != "device-"+pubHex[:16] {
    return "", errors.New("mailbox: fetch proof key does not match device id")
}
```

Every endpoint that does anything — `/v1/mailbox/{deviceID}`,
`/v1/prekeys/{deviceID}`, `/v1/fcm-token/{deviceID}`, across `POST`, `GET` and
`DELETE` — is gated on `VerifyFetchAuth`, a MAC computed with that private key
over a Diffie-Hellman shared secret. What is reachable without one is
`GET /healthz`, `GET /v1/params` and `GET /v1/turn-credentials`.

Configuring such a product today means leaving the credentials section of the
new-project form blank, because neither option it offers exists. That produces
`{ kind: 'anonymous', loginVerified: false }` — a state whose documented
meaning is *"no test credentials were supplied"*, indistinguishable from an
operator who forgot to fill the field in.

**The failure that follows is worse than a coverage gap.** Blank credentials do
not block anything. The run proceeds, calls the product's whole API without a
proof, and records each rejection as a functional (D1) failure *against the
product*. A report then says the product is broken when the platform simply had
no way to authenticate. ADR 0040 and the `blocked` machinery in
`runner/src/env/blocked.ts` exist precisely so that a platform shortfall is
never printed as a product defect; this path routes around both.

### Why holding the identity is the hard part

An identity that is minted rather than presented lives where the client put it
— browser origin storage — and two things in the runner are built on the
assumption that a session is a cookie or a bearer token.

`TargetSessionStore` (`runner/src/tools/target-session.ts`) is the run's single
answer to "is this authenticated", and it stores exactly one thing:

```ts
export class TargetSessionStore {
  private readonly cookies = new Map<string, StoredCookie>();
```

There is no `localStorage`, no IndexedDB, no `storageState`. A key the app
wrote to origin storage is invisible to it.

And the browser does not outlive a batch. `runner/src/phases/testing.ts:1017`:

> A Chromium left running outlives the batch and, in a pod with several
> batches, accumulates.

So a device minted while testing batch 1 is destroyed before batch 2 launches
its own Chromium. Without somewhere durable to keep it, a no-login product
would register a *new* identity per batch — every batch a stranger, with none
of the state the previous batch created, which makes any capability about
continuity (a delivered message, a claimed prekey) untestable by construction.

## Decision

**A product may declare that it has no accounts, and the run mints one identity
at provisioning time and re-seeds every batch's browser with it.**

Three parts.

### 1. `self_provisioned` is a first-class auth state

`ResolvedAuthState.kind` gains a third value, `'self_provisioned'`, and
`ModeBCredentials` gains a `SelfProvisionedCredentials` member carrying no
secret — only the statement that this product has no login, and optionally the
origin whose storage holds the identity.

The point of the new state is that it is *not* `anonymous`. Anonymous means
nothing was supplied; self-provisioned means an identity was established and
verified, and a capability behind it is expected to work. Where a run cannot
establish one, that is a provisioning failure with its own reason —
`identity_not_minted` — and the capabilities block with an accurate cause
instead of failing as product defects.

### 2. The identity is minted once, at provisioning, and lives on the provider

`ModeBEnvironmentProvider` already holds a credential that must outlive a batch
and must never be serialised into the hand-off, and documents why:

> Exposed here rather than on the returned `TargetEnv` because a `TargetEnv` is
> serialized into the hand-off and the report, and this holds a bearer token for
> the product under test.

A minted identity is the same kind of thing and is kept the same way. Provisioning
loads the target in a browser, lets the app's own onboarding code run, and
captures the resulting origin storage as the readiness check for this auth mode
— the analogue of the login smoke check, and subject to the same shared
deadline. A run that comes back with no stored identity has not provisioned.

### 3. `TargetSessionStore` carries origin storage alongside cookies

The store gains an origin-storage half: captured from a context before it is
closed, re-applied to each new context before its first navigation, in the
shape Playwright's `storageState` uses.

Cookies stay a replace-not-merge (a cookie's absence is how a logout is
observed). Origin storage is seeded rather than replaced: the identity is
written once and the app then owns that origin's storage for the rest of the
batch. Overwriting it mid-batch would revert state the product legitimately
changed.

## Consequences

An E2E-encrypted product becomes testable through its own client, and a
no-login product stops being reported as a broken one.

**One structural limit stands, and is stated rather than rounded away.** Only
the app's own code can compute a per-request proof from a key it holds; the
runner cannot mint one from outside. So for a product of this shape,
`http_request` cannot authenticate against the API origin at all — its
authenticated surface is reachable *through the web client only*. This is a
real reduction in what an API-surface capability can claim, and belongs in the
report as a coverage statement, not as a silent pass. It is narrower than it
sounds, because for these products the client is the product; but a run must
say so.

**Amended 2026-08-25 — the run now says so.** The paragraph above described
the limit correctly and then left the runner scoring straight through it: a
capability on the API origin was tested with `http_request`, rejected for want
of a proof, and written up as a functional failure of the product. That is the
same false negative this ADR was opened to remove, surviving on the other half
of the target — the decision recorded the constraint without enforcing it, and
a constraint the report does not honour is a comment.

`phases/identity-reach.ts` makes it structural. Origin is what storage is
scoped by, so it is the exact boundary the identity stops at, not an
approximation of one: a capability whose entry points all resolve to an origin
the identity covers is tested normally, and one that names any other origin is
removed from the batch *before* the prompt is assembled and restated as
`blocked` with an `identity_out_of_reach:` reason. Findings raised against one
anyway are dropped, auditably, into `dropped`. A capability that straddles both
origins goes with the unreachable half — a result covering one of its two entry
points is not a verdict on the capability, and scoring it as one is the same
error in a smaller box.

The cost is over-blocking, and it is the survivable error of the two. An
endpoint needing no proof at all — a health check, a public parameters document
— is blocked here alongside the ones that do, and shows up as a coverage gap
rather than a score. Reporting "not tested" for something that would have
passed understates the run; reporting "failed" for something that was never
reachable asserts a defect that does not exist, and a reader acts on the
second.

The prompt was lying too, and separately: `describeTargetEnv` had no
`self_provisioned` branch, so it fell through to *"anonymous — no test
credentials were supplied"* for a run that held a verified identity. The prompt
was asking for the exact false negative. It now names the state, says which
tool carries the identity and which cannot, and instructs `BLOCKED:` over a
finding for an unsigned rejection.

Deliberately not done:

- **Reimplementing a target's signing scheme in the runner.** It would make
  `http_request` work for exactly one product and rot on the first protocol
  change. The proof belongs to the app.
- **Persisting the identity across runs.** A run stays reproducible from its
  own inputs. Two runs of a no-login product are two different users, which is
  the honest reading — and for a product whose account is a keypair, cheap.
- **Inferring the mode from `auth_mechanism: 'none'` in the capability map.**
  Comprehension's reading of the product is evidence, not authorisation, and
  provisioning happens before there is a map to read. The operator declares it.

**Amended 2026-08-25 — a client does not always mint when it is merely
loaded.** Decision 2 above says provisioning "loads the target in a browser,
lets the app's own onboarding code run, and captures the resulting origin
storage". That is one sentence containing an assumption nobody checked: that
onboarding is *code that runs*, rather than a *screen someone completes*.

Measured against the same product this ADR was written from, it is false.
`app.example.dev` loaded and left `localStorage` empty — nothing is minted until
a person types a display name and presses a button, because
`getOrCreateIdentity` is called from exactly two places and the one a fresh
browser reaches is guarded on an identity that already exists. So the check
read empty storage, concluded `identity_not_minted`, and failed provisioning
against a product working exactly as designed. That is this ADR's own failure
mode — a platform gap reported as a product defect — reappearing one layer in
from where it was fixed.

A selector supplied at project-creation time was the cheap answer and the wrong
one: it is per-product configuration that goes stale on the product's next
redesign, and it only ever handles the shapes that were anticipated. So
`env/onboarding.ts` drives the first-run screen with a model, the way the
testing phase drives everything else, and a load that mints nothing is now the
start of the check rather than the end of it.

This is the only place a model acts on a target *before* the testing policy
exists, so the bounds are stated in that module and enforced in the tools'
closures rather than requested in a prompt: three tools and no others, actions
refused off the app's own origin, a hard action ceiling, and — the one that
matters most — every further action refused the moment the identity appears.
The mint is both the goal and the stop condition, which is what keeps a
provisioning step from wandering into the product proper and writing server
state on a production target. What remains is honest to state: between the
first action and the mint, the model is clicking on a live product. That is
inherent to provisioning an identity at all rather than something this loop
introduced.

`identity_keys` also gained a trailing-`*` prefix form, for the same reason and
from the same product: a client that supports more than one identity stores
each under a key containing that identity's own name (`example-app.identity.me`),
so the exact string is not knowable when the project is configured. Without it
the only options were a key that never matches or none at all — and "none at
all" is the weak rule this ADR already warns a theme preference satisfies. A
bare `*` is refused, because that is the weak rule wearing the strong rule's
clothes.

## Amendment — minting an identity is not the same as being able to carry one

The first live run against a no-login product exposed the failure mode this ADR
was written to prevent, arriving by a route the identity check could not see.
Run `191d9f05` provisioned example-app successfully, tested six web capabilities,
and filed six critical findings saying the application fails to render. The
application renders. The run had broken it.

`identityPresent` asserts that a *key name* the operator configured exists in
the origin's `localStorage`. Example's client writes `example-app.identity.me`, so
the check passed — but the value is a ciphertext, and the AES-GCM key that
opens it lives in IndexedDB as a non-extractable `CryptoKey`. What the run
carries between browsers is `localStorage`. Every testing batch therefore
received the blob and no key, `crypto.subtle.decrypt` raised `OperationError`
on load, and the model scored a blank page six times over. Score 0, grade F,
against a product with nothing wrong with it.

The decision this amends is the one in the section above: a key name was
treated as sufficient evidence of an identity. It is evidence that storage was
*written*, which is a different claim, and the two come apart for any client
that encrypts what it stores.

**What changed.** The mint check now ends by rehearsing the hand-off. The
captured state is seeded into a second, fresh context exactly as a batch would
seed it, the app is loaded again, and the two loads are compared — errors the
restored load raised and the minting load did not, and whether the app still
rendered. `handoffVerdict` in `env/self-provisioned.ts` holds that comparison,
and a disproven hand-off fails provisioning as `identity_not_portable`, with
its own readiness row so the table shows which half failed. The comparison is
differential on purpose: an absolute "the restored page must render" rule
cannot tell a product broken by the hand-off from one that was already broken,
and only the first is this check's to report.

**Why this is detected and not repaired.** Carrying IndexedDB as well does not
work. A non-extractable `CryptoKey` exists to be unreadable by script, so
nothing can serialise it — measured against Playwright 1.62, whose
`storageState({ indexedDB: true })` captures such a value as `{}` and restores
a plain object where the key should be. No widening of what is copied makes
this class of identity portable. The repair that would work is to stop moving
the identity at all: one browser held across provisioning and every batch,
which is a change to the shape of the testing phase and not to this module.
Until that exists, a run against such a product stops with a reason that names
the platform. That is the whole point — this ADR's stated failure mode is a
platform gap reported as a product defect, and an honest refusal is the correct
outcome where a grade would be a false one.

## Amendment — the identity does reach past its origin, through the product's own page

The consequences section above states a structural limit and then, two
amendments later, `phases/identity-reach.ts` enforces it: only the app's own
code can compute a proof, `http_request` is not the app's own code, so every
capability on another origin is removed from the batch and reported as a
coverage gap.

Both halves of that are correct about `http_request` and neither is correct
about the browser. A `fetch()` evaluated in the page is not the runner asking
the product a question from outside; it is the product's own execution context
making the call, and everything the client installed there applies to it — a
`globalThis.fetch` replaced with a signing wrapper, a service worker that signs
on the way past, a non-extractable `CryptoKey` in IndexedDB that page code may
*use* while nothing may serialise it, cookies and CORS credentials for the
origin. That last one is the same key the previous amendment found could not be
carried between browsers. It never needed to be carried. It needed to be
*used where it already is*.

`tools/page-request.ts` and `browser_request` do that, and the thing they
carefully do not do is the thing this ADR lists under "deliberately not done":
no signing scheme is reimplemented, and the runner still cannot mint a proof.
It borrows an environment that already can.

**The safety property is kept by inverting when the decision is made.** The
origin rule is a *prediction*, and it was the only thing available while the
runner's sole HTTP client ran in Node. A batch with a browser can do better
than predict, so an off-origin capability is now **deferred** rather than
removed: kept in the batch, tested, and judged afterwards on whether its
endpoints actually answered. `PageReachLedger` records what did;
`deferredCapabilityReached` admits a capability only when **every** off-origin
it names answered on one of **that capability's own** entry-point paths.

The strictness is not decoration. A witness keyed by origin alone would be
unsound in the one direction that matters: a health check needs no proof,
answers 200 to anybody, and would witness its whole origin — after which a 401
from a genuinely gated endpoint beside it is admitted as a product defect.
That is this ADR's own failure mode rebuilt out of better parts, so a witness
covers one origin and one path and nothing transfers between them.

What is unchanged is the default. No witness produces exactly the blocked
result the prediction produced, with a `blocked_reason` that additionally says
the platform tried — a distinction a reader needs in order to decide whether to
trust a coverage gap. The run can now be generous, but only where it holds
evidence, and the residual error is still over-blocking: an endpoint the model
never called, or called by a path that does not match how comprehension wrote
its entry point, stays blocked. That is the survivable half of the tradeoff
this ADR already made, inherited on purpose.

Two smaller decisions worth recording:

- **A 5xx witnesses reach.** Only 401 and 403 mean "prove who you are".
  Treating a 500 as out of reach would suppress a genuine defect in the name of
  a limit that did not apply — the request got past the door and broke
  something behind it.
- **`browser_request` is offered for a `self_provisioned` run and no other.**
  It is a second HTTP client, and the first one earns its discipline:
  `http_request` owns the run's cookie jar, attaches the session only on
  origins it is allowed to, and offers `anonymous: true` so a negative
  authorization test is possible at all. A page-context request has none of
  that by construction, which is exactly what makes it necessary here and the
  wrong default everywhere else, where it would let a model route around the
  tool that keeps those guarantees. The gate is enforced in the runtime as well
  as by withholding the declaration, on the same terms `click`/`fill` are.

Still deliberately not done: **inferring reach from a successful page load.**
Rendering proves the client started; it does not prove the client signed
anything. Only a request that was made and answered does, which is why the
ledger holds requests and not pages.
