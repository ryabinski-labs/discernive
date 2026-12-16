/**
 * URL for the local, dev-only MailHog inbox UI that LoginPage.vue's "Open
 * MailHog" link points at (rendered only when `import.meta.env.DEV`).
 *
 * Read from `VITE_MAILHOG_URL` rather than hard-coded, so this can never
 * desync from wherever the compose stack actually publishes MailHog's web
 * UI the way a second hard-coded literal did before (it pointed at
 * MailHog's *container-internal* port instead of the host port the compose
 * file actually publishes).
 *
 * Defaults to `http://localhost:21589` — the `MAILHOG_UI_PORT` default in
 * the root `docker-compose.yml` / `.env.example` (moved from 21585 by
 * `docs/adr/0010-compose-stack-external-network-and-mailhog-port.md`; see
 * also root `README.md` § Local docker-compose stack). Kept in sync with
 * `docker-compose.yml` by `src/config/__tests__/mailhog.spec.ts`, which
 * reads the compose file directly rather than trusting this comment.
 */
export const MAILHOG_URL: string = (import.meta.env.VITE_MAILHOG_URL ?? 'http://localhost:21589').replace(
  /\/+$/,
  '',
)

/** Just the host:port portion of {@link MAILHOG_URL}, for display (e.g. "localhost:21589"). */
export const MAILHOG_HOST: string = MAILHOG_URL.replace(/^https?:\/\//, '')
