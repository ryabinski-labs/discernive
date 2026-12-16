# frontend

Vue 3 + Vite, `<script setup lang="ts">` only, Pinia for cross-page state, Vue Router
guards for protected routes, public routes pre-rendered. Light theme only — see
`docs/CONVENTIONS.md` § UI rules.

- `src/pages/` — routed views
- `src/components/` — shared SFCs (`PascalCase.vue`) — primitives: `AppButton.vue`,
  `EmptyState.vue`, `InlineNotice.vue`
- `src/composables/` — `useThing.ts`
- `src/stores/` — Pinia stores (`useThingStore`) — `session.ts` holds the access
  token and current user, persisted to `localStorage` so a reload or direct URL
  doesn't sign the user out; `sessionBootstrap.ts` re-validates a persisted token
  against `GET /auth/me` once at app boot
- `src/router/` — route table assembly, the auth guard, and route definitions
- `src/api/` — the single centralised fetch client (auth headers, 401 redirect) —
  components never call `fetch` directly
- `prerender.config.ts` — public, static routes to pre-render, derived from the
  route table itself

## Setup

```bash
cd frontend
npm install
cp .env.example .env   # optional — dev proxy target / port overrides
npm run dev             # http://localhost:22912
```

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Vite dev server on `22912`, proxies `/api/*` to `VITE_API_PROXY_TARGET` |
| `npm run build` | Type-safe production build → `dist/` |
| `npm run preview` | Serve the production build locally |
| `npm run type-check` | `vue-tsc --noEmit` |
| `npm test` | `vitest run` |
| `npm run lint` | ESLint (flat config, typescript-eslint + eslint-plugin-vue + Prettier) |

`make test-web` / `make lint` (repo root) drive these.

## Router auto-registration

Every file in `src/router/routes/*.ts` default-exports a `RouteRecordRaw[]`.
`src/router/index.ts` collects them all via `import.meta.glob('./routes/*.ts', {
eager: true })` and assembles the route table — it is the **only** file that
imports `vue-router`'s `createRouter`. Adding a screen means adding a file to
`src/router/routes/`; no existing file changes. Catch-all routes (path containing
`*`) are stably sorted to the end regardless of filename, so a 404 route always
resolves last no matter what other route files land later.

Route `meta` fields:

- `public: boolean` — required. `true` marks a route pre-renderable and reachable
  without auth; read by `prerender.config.ts`.
- `requiresAuth?: boolean` — the auth guard (`src/router/guards.ts`) redirects to
  `/login` when true and there's no active session.
- `title?: string` — document/prerender label.
- `hidden?: boolean` — never shown in navigation, still directly routable.

`src/router/routes/_fixture.ts` is a proof-of-mechanism fixture (stripped from
production builds via `import.meta.env.PROD`) that
`src/router/__tests__/route-registration.spec.ts` mounts a real router against to
assert the auto-registration guarantee holds.

## API client

`src/api/client.ts` is the single module allowed to call `fetch`. It:

- Prefixes every request with `VITE_API_URL` (default `/api`, same-origin — goes
  through the dev proxy below, and through whatever reverse-proxies `/api` in prod).
- Attaches `Authorization: Bearer <token>` from the Pinia session store
  (`src/stores/session.ts`) when a token is present.
- On a `401` response: clears the session store and redirects to `/login`
  (preserving the current path as `?redirect=`), then throws.
- Normalises every failure — network error, unparsable body, or the backend's
  `{"error":{"code","message","details"}}` envelope — into a single `ApiError` with
  `status`, `code`, `message`, `details`. Components branch on `code`, never on raw
  status text.

No request carries `credentials: 'include'` — the backend never sets a cookie
(`backend/` has no `Set-Cookie` anywhere), so it would do nothing.

## Session persistence

`session.ts` writes the access token to `localStorage` on `setSession()` and
removes it on `clearSession()` (logout, or any `401` the API client observes).
This is a **deliberate M1, single-tenant demo choice**, not an oversight: it's
what lets a reload or a direct URL (e.g. pasting `/projects/new` into the
address bar) keep the user signed in instead of bouncing to `/login`, with no
backend changes required. Migrating to an httpOnly refresh cookie — which
needs backend `Set-Cookie` support plus CORS credential wiring — is deferred;
it's M5-shaped work, not part of this task. See `docs/adr/` for the recorded
decision.

At app boot (`main.ts`), before the router (and therefore
`router/guards.ts`'s `requiresAuth` guard) is installed, `stores/sessionBootstrap.ts`
checks whether `session.ts` rehydrated a token from storage and, if so, calls
`GET /auth/me` exactly once to confirm it's still valid and populate the
current user. A token the server rejects (`401`) is cleared the same way a
`401` from any other endpoint is, and the pending navigation falls through to
the guard's normal "not authenticated" redirect (`/login?redirect=<path>`).

## Pre-rendering

`prerender.config.ts` exports `prerenderRoutes`, filtered from the live route table
(`src/router/index.ts`) to routes with `meta.public === true` and no `:`/`*` in the
path. It can't drift from what's actually public because it's computed, not
hand-maintained. Wiring an actual static-HTML render pass (Puppeteer/SSG) onto this
config is left to the build-pipeline task that needs it — this task ships the
config and its test (`src/router/__tests__/prerender.spec.ts`), not a working
prerender executor.

## Environment variables

| Variable | Used by | Purpose |
|---|---|---|
| `VITE_PORT` | `vite.config.ts` | Dev/preview server port. Default `22912` (this task's currently assigned port range is `22912-22927`). |
| `VITE_API_PROXY_TARGET` | `vite.config.ts` | Where the dev server proxies `/api` to. Default `http://localhost:24049`. |
| `VITE_API_URL` | `src/api/client.ts` | Base URL prefix for API requests. Default `/api` (same-origin). Leave unset in dev. |
| `VITE_MAILHOG_URL` | `src/config/mailhog.ts` | URL of the local dev-only MailHog inbox UI, linked from the Login screen's "Open MailHog" note (dev builds only). Default `http://localhost:21589` — matches the root `docker-compose.yml`'s published `MAILHOG_UI_PORT`; kept in sync by `src/config/__tests__/mailhog.spec.ts`. |

See `.env.example`.

## Docker

`Dockerfile` builds a non-root (`USER node`) dev image that runs the Vite dev
server with HMR against a mounted source tree — matching how `docker-compose.yml`'s
`frontend` service uses it. Production is pre-rendered static output served from
S3 + CloudFront, not this image (see `docs/PRD.md`).

## What's not implemented yet

This task is app shell, router auto-registration and the API client only:

- No real backend exists yet, so `LoginPage.vue`'s magic-link form and any live
  `/api/*` call will fail with a `network_error` `ApiError` until `backend/` lands.
  That's expected — the UI surfaces the failure with a real inline error, not a
  crash.
- No passkey/WebAuthn sign-in control exists anywhere in the app — WebAuthn is
  M5 (see `docs/PRD.md`). Magic-link email is the only sign-in method.
- `DashboardPage.vue` is a placeholder shell (empty state only) — project listing
  is a future task.
