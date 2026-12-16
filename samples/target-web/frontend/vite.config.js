import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// target-web's frontend — see ../README.md. In dev, /api and /healthz
// proxy to the Go backend (default port 7101, override with
// TARGET_WEB_BACKEND_PORT) so the SPA and API share an origin without
// needing CORS. In production the Go backend serves this app's build
// output directly (see ../Dockerfile) and no proxy is involved.
const backendPort = process.env.TARGET_WEB_BACKEND_PORT || '7101'

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      '/api': `http://localhost:${backendPort}`,
      '/healthz': `http://localhost:${backendPort}`,
    },
  },
  build: {
    outDir: 'dist',
  },
})
