<script setup lang="ts">
import { RouterLink, RouterView } from 'vue-router'

import AppButton from './components/AppButton.vue'
import AppShell from './components/AppShell.vue'
import { api } from './api'
import { useSessionStore } from './stores/session'

const session = useSessionStore()

async function signOut(): Promise<void> {
  try {
    await api.post('/auth/logout')
  } catch {
    // Clear the local session even if the server is unreachable; the token
    // will expire on its own and 401 handling clears it on the next request.
  }
  session.clearSession()
}
</script>

<template>
  <AppShell>
    <template #nav>
      <RouterLink to="/" class="app-nav-link">Overview</RouterLink>
      <RouterLink to="/dashboard" class="app-nav-link">Dashboard</RouterLink>
      <RouterLink to="/projects/new" class="app-nav-link">New project</RouterLink>
      <RouterLink to="/settings/integrations" class="app-nav-link">Integrations</RouterLink>
      <RouterLink to="/settings/passkeys" class="app-nav-link">Passkeys</RouterLink>
    </template>

    <template #footer>
      <div class="app-session">
        <template v-if="session.isAuthenticated">
          <span class="app-session__user" :title="session.user?.email">{{ session.user?.email }}</span>
          <AppButton variant="ghost" @click="signOut">Sign out</AppButton>
        </template>
        <AppButton v-else variant="secondary" :to="{ name: 'login' }">Sign in</AppButton>
      </div>
    </template>

    <RouterView />
  </AppShell>
</template>

<style scoped>
.app-nav-link {
  display: flex;
  align-items: center;
  height: var(--space-8);
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-text-muted);
  text-decoration: none;
}

.app-nav-link:hover {
  background: var(--color-surface-sunken);
  color: var(--color-text);
}

.app-nav-link:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.app-nav-link.router-link-exact-active {
  background: var(--color-accent-wash);
  color: var(--color-accent-hover);
  font-weight: var(--weight-semibold);
}

.app-session {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  padding: 0 var(--space-2);
}

.app-session__user {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}
</style>
