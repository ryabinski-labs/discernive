/// <reference types="vitest/config" />
import { fileURLToPath, URL } from 'node:url'

import vue from '@vitejs/plugin-vue'
import { defineConfig, loadEnv } from 'vite'

// This environment's assigned host port range is 22912-22927 (see AGENTS/task
// notes) — 22912 is reserved as the frontend dev server's default so it never
// collides with another task's stack. Override with VITE_PORT / VITE_API_PROXY_TARGET
// for a different local setup. DEFAULT_API_PROXY_TARGET points at the backend's
// docker-compose container port (see docker-compose.yml's "backend" service,
// owned by the auth-magic-link task) — not a port this task binds itself.
const DEFAULT_DEV_PORT = 22912
const DEFAULT_API_PROXY_TARGET = 'http://localhost:24049'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const port = Number(env.VITE_PORT) || DEFAULT_DEV_PORT

  return {
    plugins: [vue()],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    server: {
      host: true,
      port,
      strictPort: true,
      // Vite refuses any Host header it does not recognise — DNS-rebinding
      // protection, on by default. localhost and 127.0.0.1 are always allowed,
      // which is every developer's browser, so this looked like it needed no
      // configuration until CI reached the dev server by its *compose service
      // name*: a published port does not land on a containerised job's
      // loopback, so the qa-e2e job addresses http://frontend:21588 and got
      // `Blocked request. This host ("frontend") is not allowed.` back for
      // every request — 25 of 29 scenarios, all one cause.
      //
      // Naming the service is the narrow fix. `allowedHosts: true` would turn
      // the protection off outright, which is a bigger change than the problem.
      // Comma-separated, for a stack whose service is named something else.
      allowedHosts: (env.VITE_ALLOWED_HOSTS || 'frontend')
        .split(',')
        .map((host) => host.trim())
        .filter((host) => host.length > 0),
      // Only /api is proxied — the API client (src/api/client.ts) talks to
      // same-origin '/api/...' in dev and prod alike, so no CORS wiring is
      // needed anywhere in the app.
      proxy: {
        '/api': {
          target: env.VITE_API_PROXY_TARGET || DEFAULT_API_PROXY_TARGET,
          changeOrigin: true,
          // The backend (backend/internal/routes) registers every route bare
          // (e.g. "/auth/verify", not "/api/auth/verify") — strip the "/api"
          // prefix here so client.ts's same-origin "/api/..." calls actually
          // reach it, instead of 404ing against a path the backend never
          // registered.
          rewrite: (path) => path.replace(/^\/api/, ''),
        },
      },
    },
    preview: {
      host: true,
      port,
      strictPort: true,
    },
    test: {
      environment: 'jsdom',
      globals: true,
      css: false,
      setupFiles: ['./src/test/setup.ts'],
      coverage: {
        provider: 'v8',
        reporter: ['text', 'html', 'lcov', 'json-summary'],
        exclude: ['**/*.spec.ts', '**/routes/**', 'src/main.ts'],
        // Count every source file, not just the ones a test happens to
        // import — otherwise a whole untested page (e.g. one with zero
        // spec coverage) is silently absent from the denominator instead
        // of dragging the project-wide floor down where it belongs.
        all: true,
        include: ['src/**/*.{ts,vue}'],
        // CI's project-wide floor is 75% *line* coverage (see
        // .github/workflows/ci.yml) — vitest fails the run itself when the
        // threshold isn't met, so this needs no separate CI-side parsing.
        // Only `lines` is gated here to match that literal floor; branches/
        // functions/statements are reported (see above) but not gated.
        thresholds: {
          lines: 75,
        },
      },
    },
  }
})
