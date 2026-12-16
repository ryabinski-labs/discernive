# ADR 0012 — Persist the bearer access token in localStorage for M1

**Status:** Accepted
**Date:** 2026-08-08

## Context

`frontend/src/stores/session.ts` originally kept `accessToken` in bare Pinia
state with a comment claiming "refresh happens via an httpOnly cookie the API
client never touches directly." No such cookie exists anywhere in `backend/`
— `handleMe`/`handleVerify` (`backend/internal/routes/auth.go`) return the
session token in the JSON body only, and nothing in `backend/` ever writes a
`Set-Cookie` header. Combined with in-memory-only token state, this meant
every page reload — and every direct URL hit, e.g. pasting `/projects/new`
into the address bar — lost the session: `router/guards.ts`'s `requiresAuth`
guard saw `session.isAuthenticated === false` and bounced to `/login`, even
seconds after a successful sign-in. New Project, Capability Map, Live Run and
Report were all unreachable this way, which blocked the M1 demo.

The correct long-term shape for a hosted multi-tenant SaaS is an httpOnly
refresh cookie: the access token never touches JS-readable storage, so an XSS
payload can't exfiltrate a long-lived credential. But that requires backend
`Set-Cookie` support (SameSite/Secure attributes, refresh-token issuance and
rotation, a `/auth/refresh` endpoint) and CORS credential wiring
(`Access-Control-Allow-Credentials`, an explicit non-`*` origin) — none of
which exists yet, and none of which belongs in a session-persistence bugfix.

## Decision

For M1 (single-tenant demo, `AUTH_TENANT_ID` defaulting to `"default"` — see
ADR 0004), persist the bearer access token in `localStorage`:

1. `session.ts` reads the token from `localStorage` at store-creation time
   (so a reload starts already-authenticated), writes it on `setSession()`,
   and removes it on `clearSession()` — called on logout and on any `401`
   the API client observes.
2. `stores/sessionBootstrap.ts` runs once at app boot, before the router is
   installed: if a persisted token exists, it calls `GET /auth/me` to
   confirm the token is still valid and populate the current user. A `401`
   clears the token and lets the ordinary `requiresAuth` guard redirect to
   `/login?redirect=<path>`, exactly as if the visitor had never signed in.
3. `credentials: 'include'` was removed from `api/client.ts`'s two `fetch`
   calls — it did nothing (no cookie is ever set) and falsely implied
   cookie-based auth was in play.

## Consequences

- A reload or a direct URL to any `requiresAuth` route works immediately —
  no backend change was needed to fix the demo blocker.
- The access token is readable by any script running on the page (XSS risk)
  for as long as it lives in `localStorage`. This is the accepted tradeoff
  for M1's single-tenant demo scope; it is not acceptable to carry into a
  multi-tenant, customer-facing milestone unchanged.
- Migrating to an httpOnly refresh cookie is deferred, explicitly, to when
  backend cookie/CORS support lands (M5-shaped work per the task that
  produced this ADR). That migration will need: a `Set-Cookie` refresh token
  from `backend/internal/routes/auth.go`, a `/auth/refresh` endpoint,
  `credentials: 'include'` restored on the two `api/client.ts` fetch calls
  it actually protects, and removal of `session.ts`'s `localStorage`
  read/write — at which point this ADR is superseded, not merely amended.

## Alternatives considered

- **Keep the token in memory only, fix nothing.** Rejected: this is the
  status quo that caused the bug — it cannot survive a reload or a direct
  URL by construction, regardless of any router/guard logic.
- **Build the httpOnly-cookie flow now.** Rejected for this task: it touches
  `backend/internal/auth`, `backend/internal/routes/auth.go`, and CORS
  configuration in `backend/cmd/api/main.go` — a materially larger, differently
  scoped change than "persist the session," and explicitly out of scope per
  the task that produced this ADR.
- **`sessionStorage` instead of `localStorage`.** Rejected: `sessionStorage`
  is cleared per-tab, so it wouldn't survive the "open the magic-link email
  in a new tab" flow `router/postLoginRedirect.ts` already exists to
  support, and would still fail a literal reload in some browsers' restore
  semantics. `localStorage` is also what `postLoginRedirect.ts` already uses
  for the same cross-tab reason, so this keeps one storage mechanism instead
  of introducing a second.
