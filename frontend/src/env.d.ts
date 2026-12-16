/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Base URL the API client prefixes every request with. Defaults to '/api'
   *  (same-origin, handled by the Vite dev proxy or the prod reverse proxy). */
  readonly VITE_API_URL?: string
  /** URL of the local dev-only MailHog inbox UI (see src/config/mailhog.ts).
   *  Defaults to 'http://localhost:21589' — docker-compose.yml's published
   *  MAILHOG_UI_PORT. */
  readonly VITE_MAILHOG_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
