<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api, ApiError } from '../api/client'
import AppButton from '../components/AppButton.vue'
import AppCard from '../components/AppCard.vue'
import AppWordmark from '../components/AppWordmark.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import TextField from '../components/TextField.vue'
import {
  hasPlatformAuthenticator,
  isWebAuthnSupported,
  loginWithPasskey,
  PasskeyCancelled,
  passkeysEnabled,
} from '../composables/useWebAuthn'
import { MAILHOG_HOST, MAILHOG_URL } from '../config/mailhog'
import { consumePostLoginRedirect, rememberPostLoginRedirect } from '../router/postLoginRedirect'
import { useSessionStore } from '../stores/session'

// Sign-in is passwordless: an emailed magic link, or a passkey (WebAuthn) for
// a returning user who has registered one. There is no password to store and
// no API-key sign-in.
type Status = 'idle' | 'loading' | 'sent' | 'error'

const route = useRoute()
const router = useRouter()
const session = useSessionStore()

const email = ref('')
const status = ref<Status>('idle')
const passkeyStatus = ref<'idle' | 'loading'>('idle')

// The passkey option needs two yeses: the browser can run the ceremony, and
// the deployment has a relying party. Browser support alone would offer a
// button that a passkeys-off deployment can only answer with
// `not_configured`. `platformPasskey` only decides the label — a user with a
// roaming security key has no platform authenticator and must still be able
// to use it.
const passkeySupported = ref(false)
const passkeyAvailable = ref(true)
const platformPasskey = ref(false)

onMounted(async () => {
  passkeySupported.value = isWebAuthnSupported()
  if (!passkeySupported.value) return
  const [enabled, platform] = await Promise.all([passkeysEnabled(), hasPlatformAuthenticator()])
  passkeyAvailable.value = enabled
  platformPasskey.value = platform
})

const emailErrorMessage = ref('')
const passkeyErrorMessage = ref('')
// True only when the server says this deployment has passkeys off. That is
// permanent until an operator changes it, so the copy must not say "try
// again" — the same rule internal/routes/errors.go states for this class.
const passkeysOff = ref(false)
const submittedEmail = ref('')

// One banner serves both flows, but with the title the flow that failed
// earned: a passkey failure must never be titled "Couldn't send the link",
// because the address was never the problem. Starting either flow clears the
// other's error, so at most one of these is ever set.
const banner = computed(() => {
  if (emailErrorMessage.value) {
    return { title: "Couldn't send the link", description: emailErrorMessage.value }
  }
  if (passkeyErrorMessage.value) {
    return {
      title: passkeysOff.value ? "Passkey sign-in isn't available" : "Couldn't use that passkey",
      description: passkeyErrorMessage.value,
    }
  }
  return null
})

// Persisted (not just held here) because the user usually finishes the
// round trip — opening MailHog or a real inbox — in a different tab than
// this one. See src/router/postLoginRedirect.ts.
if (typeof route.query.redirect === 'string') {
  rememberPostLoginRedirect(route.query.redirect)
}

const isDev = import.meta.env.DEV

async function requestMagicLink() {
  status.value = 'loading'
  emailErrorMessage.value = ''
  passkeyErrorMessage.value = ''

  try {
    // AC1: always returns 200 whether or not the address is registered, so
    // account existence can never be enumerated by watching this endpoint —
    // see backend/internal/routes/auth.go.
    await api.post('/auth/magic-link', { email: email.value })
    submittedEmail.value = email.value
    status.value = 'sent'
  } catch (error) {
    status.value = 'error'
    emailErrorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'Something unexpected happened. Check your connection and try again.'
  }
}

async function signInWithPasskey() {
  passkeyStatus.value = 'loading'
  passkeyErrorMessage.value = ''
  emailErrorMessage.value = ''
  if (status.value === 'error') status.value = 'idle'

  try {
    const result = await loginWithPasskey()
    session.setSession(result.session_token, { id: result.user.user_id, email: result.user.email })
    const redirect = consumePostLoginRedirect()
    await router.replace(redirect ?? { name: 'dashboard' }).catch(() => undefined)
  } catch (error) {
    // Dismissing the browser prompt is a decision, not a failure. Showing an
    // error for it would tell the user something went wrong when they simply
    // changed their mind, and push them toward retrying a working passkey.
    if (error instanceof PasskeyCancelled) return
    // The status probe should have kept this button off a passkeys-off
    // deployment, but an answer can change under a page that is already
    // open. When it does, the option goes away and the reason is stated —
    // never dressed up as a passkey that failed to verify.
    if (error instanceof ApiError && error.code === 'not_configured') {
      passkeyAvailable.value = false
      passkeysOff.value = true
      passkeyErrorMessage.value =
        'Passkeys are not enabled on this deployment. Use the emailed sign-in link instead.'
      return
    }
    passkeyErrorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'That passkey could not be used. Try again, or sign in with an email link.'
  } finally {
    passkeyStatus.value = 'idle'
  }
}

function useAnotherEmail() {
  status.value = 'idle'
  emailErrorMessage.value = ''
  passkeyErrorMessage.value = ''
}
</script>

<template>
  <section class="login-page">
    <div class="login-page__card-wrap">
      <AppCard>
        <div class="login-page__stack">
          <div class="login-page__brand brand-standin"><AppWordmark /></div>

          <template v-if="status !== 'sent'">
            <div class="login-page__header">
              <h1 class="login-page__title">Sign in</h1>
            </div>

            <p class="login-page__subtitle">
              Enter your work email and we'll send you a link to sign in — no password to remember.
            </p>

            <form class="login-page__form" novalidate @submit.prevent="requestMagicLink">
              <TextField
                v-model="email"
                type="email"
                label="Email address"
                placeholder="you@company.com"
                autocomplete="email"
                required
              />

              <ErrorBanner v-if="banner" :title="banner.title" :description="banner.description" />

              <AppButton type="submit" variant="primary" :loading="status === 'loading'">
                Send me a sign-in link
              </AppButton>
            </form>

            <!--
              Offered alongside the email link, never instead of it, and only
              when the deployment has passkeys on — the status probe above
              keeps a button that can only answer `not_configured` off the
              page. A passkey is the faster path for a returning user, and
              the emailed link stays the way in on a new device and the
              recovery path if every passkey is lost.
            -->
            <div v-if="passkeySupported && passkeyAvailable" class="login-page__passkey">
              <div class="login-page__divider"><span>or</span></div>
              <AppButton
                variant="secondary"
                :loading="passkeyStatus === 'loading'"
                @click="signInWithPasskey"
              >
                {{ platformPasskey ? 'Use a passkey' : 'Use a passkey or security key' }}
              </AppButton>
              <p class="login-page__passkey-hint">
                Signs you in with the passkey you registered on this device — no email round trip.
              </p>
            </div>
          </template>

          <template v-else>
            <h1 class="login-page__title">Check your email</h1>
            <p class="login-page__subtitle">
              If an account exists for <strong>{{ submittedEmail }}</strong
              >, we've sent a link to sign in. It expires in 15 minutes.
            </p>
            <p v-if="isDev" class="login-page__dev-note">
              Dev mode — the local test inbox isn't real email. Open
              <strong>MailHog</strong> at
              <a class="login-page__dev-link" :href="MAILHOG_URL" target="_blank" rel="noreferrer">{{
                MAILHOG_HOST
              }}</a>
              to get the link.
            </p>
            <AppButton variant="ghost" @click="useAnotherEmail">Use a different email</AppButton>
          </template>
        </div>
      </AppCard>
    </div>
  </section>
</template>

<style scoped>
.login-page__passkey {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.login-page__divider {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  color: var(--color-text-muted);
  font-size: var(--text-xs);
}

.login-page__divider::before,
.login-page__divider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--color-border);
}

.login-page__passkey-hint {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.login-page {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100%;
  padding: var(--space-10) var(--space-6);
}

.login-page__card-wrap {
  width: 100%;
  max-width: 22rem;
}

.login-page__stack {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.login-page__brand {
  margin-bottom: var(--space-2);
}

.login-page__header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.login-page__title {
  font-size: var(--text-xl);
  font-weight: var(--weight-bold);
  color: var(--color-text);
  margin: 0;
}

.login-page__subtitle {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  line-height: var(--leading-normal);
  margin-top: calc(var(--space-2) * -1);
}

.login-page__form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.login-page__dev-note {
  padding: var(--space-3);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-md);
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  line-height: var(--leading-normal);
}

.login-page__dev-link {
  color: var(--color-accent);
  font-weight: var(--weight-semibold);
}
</style>
