import './styles/main.css'

import { createPinia } from 'pinia'
import { createApp } from 'vue'

import App from './App.vue'
import { initTheme } from './composables/useTheme'
import { router } from './router'
import { bootstrapSession } from './stores/sessionBootstrap'

// Before createApp, not from a component's onMounted: the `data-theme`
// attribute has to be on <html> for the first paint, or a viewer who chose
// dark gets one frame of light while Vue boots.
initTheme()

const app = createApp(App)
app.use(createPinia())

// Confirm a persisted access token (frontend/src/stores/session.ts reads it
// from localStorage at store creation) is still valid *before* the router —
// and therefore its requiresAuth guard (src/router/guards.ts) — is
// installed. Installing the router is what triggers its first navigation,
// so this ordering is what makes a reload or a direct URL land on the
// requested screen instead of a login bounce raced against GET /auth/me.
async function bootstrap() {
  await bootstrapSession()
  app.use(router)
  await router.isReady()
  app.mount('#app')
}

void bootstrap()
