# 0023 — the browser tool carries a WebAuthn virtual authenticator

Status: accepted

## Context

A product whose sign-in is a passkey was untestable, and the report said so in
the wrong words.

`navigator.credentials.create()` and `.get()` need an authenticator. Headless
Chromium has none, so both reject with `NotAllowedError` before a single line
of the product's own code runs — and many products never get that far, because
`PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()` returns
false and the passkey path is not offered at all. Every capability behind that
path came back blocked.

That is a platform defect wearing a finding's clothes. "Blocked" in a report
means *this product could not be exercised*; here the product was fine and the
runner was the thing missing a capability. Worse, it is indistinguishable in
the output from a target that genuinely cannot do passkeys — which is a real
verdict this platform should be able to reach.

Chrome DevTools Protocol has carried a `WebAuthn` domain for exactly this since
Chrome 79, and Playwright exposes it through `BrowserContext.newCDPSession`.

## Decision

Attach a virtual authenticator to the page as it is created, from
`createBrowserRuntime`, with these options:

| Option | Why this value |
|---|---|
| `protocol: 'ctap2'` | What every current passkey implementation speaks. |
| `transport: 'internal'` | Makes it a *platform* authenticator, so `isUserVerifyingPlatformAuthenticatorAvailable()` resolves true and the product offers the passkey path in the first place. |
| `hasResidentKey: true` | Discoverable credentials — what usernameless "Sign in with a passkey" requires. |
| `hasUserVerification: true`, `isUserVerified: true` | UV succeeds with no fingerprint or PIN. |
| `automaticPresenceSimulation: true` | The touch is simulated, so nothing waits on a gesture that will never come. |

Two boundaries around it:

**Only when interactions are permitted.** Under a non-destructive policy the
model has no `click`/`fill` to drive a registration form with, so an
authenticator buys nothing — and a credential store is state this run has no
business creating on the target.

**Best-effort, always.** CDP is Chromium-only; the stub context tests inject
has no `newCDPSession` at all; an older Chromium may not carry the domain. None
of those may cost a navigation. A run without an authenticator is exactly as
capable as every run before this change, which is why `preparePage` is
contractually forbidden from throwing.

The model is told, through `BROWSER_PASSKEY_INSTRUCTIONS` appended to the
session instructions when — and only when — the authenticator is attached.
Without that it sees a passkey prompt, assumes it needs hardware it does not
have, and reports the capability blocked anyway: the fix would be present and
invisible.

## Consequences

- Passkey registration, sign-in and re-authentication are testable capabilities
  rather than permanent blockers. `api:auth:login-with-passkey` is the first one
  this closes.
- Credentials live in the authenticator attached to that one page. The session
  holds a single page for the whole run, so a credential registered early is
  still there for a later sign-in — but a design that ever recreates the page
  would silently lose them, and would need to re-attach.
- A product that *should* refuse WebAuthn — because it is deliberately
  unsupported, or gated behind a flag — now produces that refusal as a real
  observation instead of being masked by the runner's own inability.
- Reversing this is a one-line change (drop the `preparePage` hook), and the
  cost of reversing it is the blocked capabilities coming back. That is why
  this is recorded rather than left in the diff.
- Not covered: cross-device passkeys (`transport: 'usb'`/`'hybrid'` and the QR
  hand-off), which need a second device the runner does not have. A product
  whose only passkey path is cross-device is still legitimately blocked.
