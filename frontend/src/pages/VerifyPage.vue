<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api, ApiError } from '../api/client'
import AppCard from '../components/AppCard.vue'
import AppWordmark from '../components/AppWordmark.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import { consumePostLoginRedirect } from '../router/postLoginRedirect'
import { useSessionStore } from '../stores/session'

// The /auth/verify callback the magic-link email points at (AC2/AC3).
// Reachable while signed out by definition — it's how signing in finishes —
// so it carries meta.public: true, not meta.requiresAuth, in its route.

interface VerifyResponse {
  session_token: string
  user: { user_id: string; email: string; tenant_id?: string }
}

const route = useRoute()
const router = useRouter()
const session = useSessionStore()

const status = ref<'verifying' | 'error'>('verifying')
const errorMessage = ref('')

async function verify() {
  const token = typeof route.query.token === 'string' ? route.query.token : ''

  if (!token) {
    status.value = 'error'
    errorMessage.value = 'This sign-in link is missing its token.'
    return
  }

  try {
    const response = await api.post<VerifyResponse>('/auth/verify', { token })
    session.setSession(response.session_token, {
      id: response.user.user_id,
      email: response.user.email,
    })

    const redirect = consumePostLoginRedirect()
    void router.replace(redirect ?? { name: 'dashboard' })
  } catch (error) {
    status.value = 'error'
    errorMessage.value =
      error instanceof ApiError
        ? 'This sign-in link is invalid or has expired.'
        : 'Something unexpected happened while signing you in.'
  }
}

onMounted(verify)

function requestNewLink() {
  void router.push({ name: 'login' })
}
</script>

<template>
  <section class="verify-page">
    <div class="verify-page__card-wrap">
      <AppCard>
        <div class="verify-page__stack">
          <div class="verify-page__brand brand-standin"><AppWordmark /></div>

          <!-- Outside the v-if on purpose: the heading names the page, not
               the attempt, so it has to survive the verifying -> error
               transition. Same shape as LiveRunPage's header. -->
          <h1 class="verify-page__title">Signing in</h1>

          <template v-if="status === 'verifying'">
            <p class="verify-page__status">Signing you in…</p>
            <LoadingSkeleton variant="text" width="70%" />
            <LoadingSkeleton variant="text" width="45%" />
          </template>

          <ErrorBanner
            v-else
            title="Couldn't sign you in"
            :description="errorMessage"
            retry-label="Request a new link"
            @retry="requestNewLink"
          />
        </div>
      </AppCard>
    </div>
  </section>
</template>

<style scoped>
.verify-page {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100%;
  padding: var(--space-10) var(--space-6);
}

.verify-page__card-wrap {
  width: 100%;
  max-width: 22rem;
}

.verify-page__stack {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.verify-page__brand {
  margin-bottom: var(--space-2);
}

.verify-page__title {
  font-size: var(--text-xl);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
  margin: 0;
}

.verify-page__status {
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}
</style>
