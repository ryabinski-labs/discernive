<script setup lang="ts">
/**
 * Account settings → Passkeys.
 *
 * A passkey is the fast returning-user path; the emailed magic link stays the
 * way in on a new device and the recovery path if every passkey is lost. That
 * is why removing the last passkey is allowed here without ceremony — it
 * cannot lock anyone out.
 */
import { computed, onMounted, ref } from 'vue'

import { ApiError } from '../api'
import AppBadge from '../components/AppBadge.vue'
import AppButton from '../components/AppButton.vue'
import AppCard from '../components/AppCard.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import InlineNotice from '../components/InlineNotice.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import TextField from '../components/TextField.vue'
import {
  deletePasskey,
  isWebAuthnSupported,
  listPasskeys,
  PasskeyCancelled,
  passkeysEnabled,
  registerPasskey,
  type Passkey,
} from '../composables/useWebAuthn'

type LoadStatus = 'loading' | 'ready' | 'failed'

const loadStatus = ref<LoadStatus>('loading')
const loadErrorMessage = ref('')
const passkeys = ref<Passkey[]>([])

const newName = ref('')
const registering = ref(false)
const removingId = ref<string | null>(null)
const actionErrorMessage = ref('')
const actionMessage = ref('')

const supported = ref(true)
// The deployment's answer, not the browser's: browser support cannot register
// a credential on a deployment whose relying party is not wired, and offering
// the form there would turn a permanent configuration into a failed tap.
const deploymentEnabled = ref(true)
const canRegister = computed(() => supported.value && !registering.value)

function friendlyDate(value?: string): string {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString()
}

async function load() {
  loadStatus.value = 'loading'
  loadErrorMessage.value = ''
  try {
    passkeys.value = await listPasskeys()
    loadStatus.value = 'ready'
  } catch (error) {
    loadErrorMessage.value =
      error instanceof ApiError ? error.message : 'Could not load your passkeys. Try again.'
    loadStatus.value = 'failed'
  }
}

onMounted(async () => {
  supported.value = isWebAuthnSupported()
  deploymentEnabled.value = await passkeysEnabled()
  // With passkeys off, the list endpoint only answers `not_configured`; the
  // notice above is the whole page state, so there is nothing to load.
  if (deploymentEnabled.value) await load()
})

async function onRegister() {
  if (!canRegister.value) return
  registering.value = true
  actionErrorMessage.value = ''
  actionMessage.value = ''

  try {
    await registerPasskey(newName.value.trim())
    newName.value = ''
    actionMessage.value = 'Passkey registered. You can use it to sign in on this device.'
    await load()
  } catch (error) {
    // A dismissed prompt is a decision, not a failure.
    if (error instanceof PasskeyCancelled) return
    actionErrorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'That passkey could not be registered. Try again on this device.'
  } finally {
    registering.value = false
  }
}

async function onRemove(passkey: Passkey) {
  removingId.value = passkey.credential_id
  actionErrorMessage.value = ''
  actionMessage.value = ''
  try {
    await deletePasskey(passkey.credential_id)
    actionMessage.value = `Removed ${passkey.name || 'passkey'}.`
    await load()
  } catch (error) {
    actionErrorMessage.value =
      error instanceof ApiError ? error.message : 'Could not remove that passkey. Try again.'
  } finally {
    removingId.value = null
  }
}
</script>

<template>
  <section class="passkeys">
    <header class="passkeys__header">
      <h1 class="passkeys__title">Passkeys</h1>
      <p class="passkeys__subtitle">
        Sign in with your device instead of waiting for an email. You can register more than one — a laptop
        and a phone, say — and the emailed sign-in link keeps working either way.
      </p>
    </header>

    <AppCard v-if="!deploymentEnabled">
      <InlineNotice tone="warn">
        Passkeys are not enabled on this deployment, so none can be registered or signed in with here. Use the
        emailed sign-in link to reach your account.
      </InlineNotice>
    </AppCard>

    <template v-else>
      <AppCard>
        <InlineNotice v-if="!supported" tone="warn">
          This browser cannot create passkeys. Open this page in a current browser, or keep using the emailed
          sign-in link.
        </InlineNotice>

        <template v-else>
          <form class="passkeys__form" novalidate @submit.prevent="onRegister">
            <TextField
              v-model="newName"
              label="Name this passkey (optional)"
              autocomplete="off"
              placeholder="Work laptop"
              hint="Only you see this. It is how you'll recognise the passkey later when you want to remove it."
            />
            <AppButton type="submit" :loading="registering" :disabled="!canRegister">
              Register a passkey
            </AppButton>
          </form>
        </template>

        <InlineNotice v-if="actionMessage" tone="success">{{ actionMessage }}</InlineNotice>
        <ErrorBanner
          v-if="actionErrorMessage"
          title="Passkey not changed"
          :description="actionErrorMessage"
        />
      </AppCard>

      <AppCard>
        <h2 class="passkeys__section-title">Registered passkeys</h2>

        <LoadingSkeleton v-if="loadStatus === 'loading'" variant="row" />

        <ErrorBanner
          v-else-if="loadStatus === 'failed'"
          title="Could not load your passkeys"
          :description="loadErrorMessage"
          retry-label="Retry"
          @retry="load"
        />

        <EmptyState
          v-else-if="passkeys.length === 0"
          title="No passkeys yet"
          description="Register one above to skip the email round trip next time you sign in."
        />

        <ul v-else class="passkeys__list">
          <li v-for="passkey in passkeys" :key="passkey.credential_id" class="passkeys__item">
            <div class="passkeys__item-main">
              <span class="passkeys__item-name">{{ passkey.name || 'Passkey' }}</span>
              <AppBadge v-if="passkey.backed_up" tone="neutral">Synced</AppBadge>
            </div>
            <dl class="passkeys__meta">
              <div>
                <dt>Registered</dt>
                <dd>{{ friendlyDate(passkey.created_at) }}</dd>
              </div>
              <div>
                <dt>Last used</dt>
                <dd>{{ friendlyDate(passkey.last_used_at) }}</dd>
              </div>
            </dl>
            <AppButton
              variant="ghost"
              :loading="removingId === passkey.credential_id"
              @click="onRemove(passkey)"
            >
              Remove
            </AppButton>
          </li>
        </ul>
      </AppCard>
    </template>
  </section>
</template>

<style scoped>
.passkeys {
  max-width: 44rem;
  margin: 0 auto;
  padding: var(--space-8) var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

.passkeys__title {
  margin: 0;
  font-size: var(--text-2xl);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.passkeys__subtitle {
  margin: var(--space-2) 0 0;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.passkeys__section-title {
  margin: 0 0 var(--space-4);
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.passkeys__form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  margin-bottom: var(--space-4);
}

.passkeys__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin: 0;
  padding: 0;
  list-style: none;
}

.passkeys__item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.passkeys__item-main {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.passkeys__item-name {
  font-weight: var(--weight-medium);
  color: var(--color-text);
}

.passkeys__meta {
  display: flex;
  gap: var(--space-5);
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.passkeys__meta dt {
  font-weight: var(--weight-medium);
}

.passkeys__meta dd {
  margin: 0;
}
@media (max-width: 480px) {
  .passkeys {
    padding: var(--space-6) var(--space-4);
  }

  /* Stacked rather than wrapped. `space-between` positions the last item on
     its own wrapped line, which parked Remove at an arbitrary horizontal
     offset — aligned neither to the name above it nor to the row's edge. */
  .passkeys__item {
    flex-direction: column;
    align-items: flex-start;
  }

  /* The two metadata pairs sit side by side until the viewport is too narrow
     for both, then stack instead of compressing the dates. */
  .passkeys__meta {
    flex-wrap: wrap;
    gap: var(--space-2) var(--space-5);
  }
}
</style>
