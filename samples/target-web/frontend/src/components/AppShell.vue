<script setup>
import { useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'

const auth = useAuthStore()
const router = useRouter()

async function handleLogout() {
  await auth.logout()
  router.push('/login')
}
</script>

<template>
  <div class="shell">
    <header class="shell__header">
      <div class="shell__bar">
        <router-link class="shell__brand" to="/">Notewell</router-link>
        <nav v-if="auth.isAuthenticated" class="shell__nav" aria-label="Primary">
          <router-link to="/notes">Notes</router-link>
          <router-link to="/profile">Profile</router-link>
        </nav>
        <div class="shell__actions">
          <template v-if="auth.isAuthenticated">
            <span class="shell__user">{{ auth.user?.name }}</span>
            <button type="button" class="btn btn--secondary" @click="handleLogout">Log out</button>
          </template>
          <template v-else>
            <router-link class="btn btn--secondary" to="/login">Log in</router-link>
            <router-link class="btn btn--primary" to="/signup">Sign up</router-link>
          </template>
        </div>
      </div>
    </header>
    <main class="shell__main">
      <slot />
    </main>
  </div>
</template>

<style scoped>
.shell {
  min-height: 100%;
  display: flex;
  flex-direction: column;
}
.shell__header {
  border-bottom: 1px solid var(--line);
  background: var(--paper-raised);
  position: sticky;
  top: 0;
  z-index: 10;
}
.shell__bar {
  max-width: var(--bp-lg);
  margin: 0 auto;
  padding: var(--space-3) var(--space-5);
  display: flex;
  align-items: center;
  gap: var(--space-5);
  flex-wrap: wrap;
}
.shell__brand {
  font-family: var(--font-display);
  font-size: 1.2rem;
  font-weight: 700;
  color: var(--ink);
  text-decoration: none;
}
.shell__nav {
  display: flex;
  gap: var(--space-4);
  flex: 1 1 auto;
}
.shell__nav a {
  color: var(--ink-soft);
  text-decoration: none;
  font-weight: 600;
  font-size: 0.9rem;
  padding: var(--space-2) 0;
  border-bottom: 2px solid transparent;
}
.shell__nav a.router-link-active {
  color: var(--ink);
  border-bottom-color: var(--accent);
}
.shell__actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-left: auto;
}
.shell__user {
  color: var(--ink-soft);
  font-size: 0.85rem;
}
.shell__main {
  flex: 1;
}

@media (max-width: 480px) {
  .shell__bar {
    padding: var(--space-3) var(--space-3);
    gap: var(--space-3);
  }
  .shell__nav {
    order: 3;
    flex-basis: 100%;
    justify-content: center;
    gap: var(--space-5);
  }
  .shell__user {
    display: none;
  }
}
</style>
