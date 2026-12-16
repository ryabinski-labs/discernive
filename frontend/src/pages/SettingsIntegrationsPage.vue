<script setup lang="ts">
/**
 * Tenant settings → Integrations.
 *
 * The AgentDraft account this tenant tests passwordless products with lives
 * here, once, rather than in every project's credential bundle. Onboarding a
 * second product no longer means pasting the same avs_live_ key a second
 * time, and rotating the key is one edit that reaches every project on its
 * next run.
 *
 * The key is write-only by construction: the API seals it and returns
 * has_api_key, never the value, so this screen can show that a key exists and
 * when it last authenticated but can never redisplay it. That is why the key
 * field is optional on a re-save — editing the inbox address must not require
 * re-pasting a secret nothing can show you.
 */
import { computed, onMounted, reactive, ref } from 'vue'

import { api, ApiError } from '../api'
import AgentDraftLogo from '../components/AgentDraftLogo.vue'
import AppBadge from '../components/AppBadge.vue'
import AppButton from '../components/AppButton.vue'
import AppCard from '../components/AppCard.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import GitHubTokenCard from '../components/GitHubTokenCard.vue'
import InlineNotice from '../components/InlineNotice.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import TextField from '../components/TextField.vue'

// Wire shape of GET/PUT/DELETE /integrations/agentdraft — mirrors
// backend/internal/routes/integrations.go's agentDraftResponse. Hand-typed
// for the same reason ProjectResponse is (docs/CONVENTIONS.md).
interface AgentDraftIntegrationResponse {
  configured: boolean
  inbox_address?: string
  base_url?: string
  has_api_key: boolean
  inbound_enabled?: boolean
  verified_identity?: string
  verified_at?: string
  created_at?: string
  updated_at?: string
}

const DEFAULT_BASE_URL = 'https://api.agentdraft.io'

type LoadStatus = 'loading' | 'ready' | 'failed'

const loadStatus = ref<LoadStatus>('loading')
const loadErrorMessage = ref('')
const submitting = ref(false)
const removing = ref(false)
const submitErrorMessage = ref('')
const savedMessage = ref('')

const integration = ref<AgentDraftIntegrationResponse | null>(null)

const form = reactive({
  inboxAddress: '',
  baseUrl: '',
  apiKey: '',
})

const isConfigured = computed(() => integration.value?.configured === true)
const hasStoredKey = computed(() => integration.value?.has_api_key === true)

// A connected account whose agent cannot receive mail will store fine and then
// fail every magic-link run, because following the link means reading inbound
// mail. Saying so here is the difference between a five-second fix in the
// AgentDraft dashboard and a run that reports the product as broken.
const inboundDisabled = computed(() => isConfigured.value && integration.value?.inbound_enabled === false)

// A first save must carry a key; a re-save may leave it blank to keep the
// stored one. Mirrors the same rule in internal/integrations.Put, so the
// button disables for exactly the cases the API would refuse.
const canSubmit = computed(
  () =>
    form.inboxAddress.trim().length > 0 &&
    (hasStoredKey.value || form.apiKey.length > 0) &&
    !submitting.value,
)

function applyResponse(response: AgentDraftIntegrationResponse) {
  integration.value = response
  form.inboxAddress = response.inbox_address ?? ''
  // The default is shown as a placeholder rather than filled in, so saving an
  // untouched form stores "" and keeps following the default if it moves.
  form.baseUrl = response.base_url && response.base_url !== DEFAULT_BASE_URL ? response.base_url : ''
  form.apiKey = ''
}

async function load() {
  loadStatus.value = 'loading'
  loadErrorMessage.value = ''
  try {
    applyResponse(await api.get<AgentDraftIntegrationResponse>('/integrations/agentdraft'))
    loadStatus.value = 'ready'
  } catch (error) {
    loadErrorMessage.value =
      error instanceof ApiError ? error.message : 'Could not load your AgentDraft integration. Try again.'
    loadStatus.value = 'failed'
  }
}

onMounted(load)

async function onSubmit() {
  if (!canSubmit.value) return
  submitting.value = true
  submitErrorMessage.value = ''
  savedMessage.value = ''

  try {
    const response = await api.put<AgentDraftIntegrationResponse>('/integrations/agentdraft', {
      inbox_address: form.inboxAddress.trim(),
      // Omitted when blank so the API stores "" and resolves the default at
      // read time, rather than freezing today's default into the row.
      ...(form.baseUrl.trim() ? { base_url: form.baseUrl.trim() } : {}),
      // Omitted when blank so a re-save keeps the stored key (AC: editing the
      // address must not require re-pasting a secret).
      ...(form.apiKey ? { api_key: form.apiKey } : {}),
    })
    applyResponse(response)
    savedMessage.value = 'AgentDraft integration saved. Every project in this tenant uses it on its next run.'
  } catch (error) {
    submitErrorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'Could not save your AgentDraft integration. Check the address and key, then try again.'
  } finally {
    submitting.value = false
  }
}

async function onRemove() {
  removing.value = true
  submitErrorMessage.value = ''
  savedMessage.value = ''
  try {
    applyResponse(await api.delete<AgentDraftIntegrationResponse>('/integrations/agentdraft'))
    savedMessage.value = 'AgentDraft integration removed.'
  } catch (error) {
    submitErrorMessage.value =
      error instanceof ApiError ? error.message : 'Could not remove your AgentDraft integration. Try again.'
  } finally {
    removing.value = false
  }
}
</script>

<template>
  <section class="settings">
    <header class="settings__header">
      <h1 class="settings__title">Integrations</h1>
      <p class="settings__subtitle">
        Accounts this tenant connects to, configured once and shared by every project you create. A project
        can override the GitHub token; the mailbox is one account per tenant and cannot be varied.
      </p>
    </header>

    <AppCard>
      <div class="settings__card-header">
        <div class="settings__card-identity">
          <AgentDraftLogo size="md" />
          <div>
            <h2 class="settings__card-title">AgentDraft mailbox</h2>
            <p class="settings__card-desc">
              Lets a run complete a passwordless sign-in by reading the link your product emails. Required
              only for projects whose login is an emailed link or code.
            </p>
          </div>
        </div>
        <AppBadge v-if="isConfigured" tone="pass">Connected</AppBadge>
        <AppBadge v-else tone="untested">Not connected</AppBadge>
      </div>

      <LoadingSkeleton v-if="loadStatus === 'loading'" />

      <ErrorBanner
        v-else-if="loadStatus === 'failed'"
        title="Could not load your AgentDraft integration"
        :description="loadErrorMessage"
        retry-label="Retry"
        @retry="load"
      />

      <template v-else>
        <!--
          The message is wrapped in a single <span> because InlineNotice is a
          flex container: without it, each text node and the <a> become
          separate flex items and the sentence renders as columns.
        -->
        <InlineNotice v-if="inboundDisabled" tone="warn">
          <span>
            This AgentDraft agent has inbound mail disabled, so a run cannot receive the sign-in link. Enable
            inbound for the agent in the
            <a href="https://agentdraft.io/for-agents/email-flow-monitoring" target="_blank" rel="noreferrer"
              >AgentDraft dashboard</a
            >, then save again to re-check.
          </span>
        </InlineNotice>

        <InlineNotice v-else-if="isConfigured && integration?.verified_identity" tone="success">
          <span>
            Authenticated with AgentDraft as <code>{{ integration?.verified_identity }}</code
            ><template v-if="integration?.verified_at"> on {{ integration.verified_at }}</template
            >.
          </span>
        </InlineNotice>

        <form class="settings__form" novalidate @submit.prevent="onSubmit">
          <TextField
            v-model="form.inboxAddress"
            label="Bot inbox address"
            type="email"
            autocomplete="off"
            placeholder="agt_example@inbox.agentdraft.io"
            required
            hint="Your AgentDraft bot's own inbox. Register this as the test account's email in every product you assess — AgentDraft routes one address per agent."
          />

          <TextField
            v-model="form.apiKey"
            label="API key"
            type="password"
            autocomplete="new-password"
            placeholder="avs_live_..."
            :required="!hasStoredKey"
            :hint="
              hasStoredKey
                ? 'A key is stored. Leave blank to keep it, or paste a new one to rotate — rotating here reaches every project in this tenant.'
                : 'Create one in the AgentDraft dashboard with the mailbox:read and mailbox:write scopes. It is sealed on save and never shown again.'
            "
          />

          <TextField
            v-model="form.baseUrl"
            label="API base URL (optional)"
            type="url"
            autocomplete="off"
            :placeholder="DEFAULT_BASE_URL"
            hint="Leave blank unless you use a custom gateway. Enter the root only — the /v1 path is added for you."
          />

          <InlineNotice v-if="savedMessage" tone="success">{{ savedMessage }}</InlineNotice>
          <ErrorBanner
            v-if="submitErrorMessage"
            title="AgentDraft integration not saved"
            :description="submitErrorMessage"
          />

          <div class="settings__actions">
            <AppButton type="submit" :loading="submitting" :disabled="!canSubmit">
              {{ isConfigured ? 'Save changes' : 'Connect AgentDraft' }}
            </AppButton>
            <AppButton v-if="isConfigured" variant="ghost" :loading="removing" @click="onRemove">
              Remove
            </AppButton>
          </div>
        </form>

        <p class="settings__docs">
          <a href="https://agentdraft.io/docs#mailbox" target="_blank" rel="noreferrer">Mailbox API docs</a>
          <span aria-hidden="true"> · </span>
          <a href="https://agentdraft.io/onboarding/sign-in" target="_blank" rel="noreferrer">
            Get a key and mailbox
          </a>
        </p>
      </template>
    </AppCard>

    <GitHubTokenCard />
  </section>
</template>

<style scoped>
.settings {
  max-width: 44rem;
  margin: 0 auto;
  padding: var(--space-8) var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

.settings__title {
  margin: 0;
  font-size: var(--text-2xl);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.settings__subtitle {
  margin: var(--space-2) 0 0;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.settings__card-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3) var(--space-4);
  margin-bottom: var(--space-4);
}

/* The identity block takes the row on its own once the badge no longer fits
   beside it, rather than being squeezed into a column too narrow to read. */
.settings__card-identity {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  /* Takes the row on its own once the badge no longer fits beside it, rather
     than being squeezed into a column too narrow to read. */
  flex: 1 1 18rem;
  min-width: 0;
}

.settings__card-title {
  margin: 0;
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.settings__card-desc {
  margin: var(--space-1) 0 0;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.settings__form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  margin-top: var(--space-4);
}

.settings__actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.settings__docs {
  margin: var(--space-4) 0 0;
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.settings__docs a {
  color: var(--color-accent-hover);
}
@media (max-width: 480px) {
  .settings {
    padding: var(--space-6) var(--space-4);
  }
}
</style>
