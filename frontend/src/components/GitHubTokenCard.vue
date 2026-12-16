<script setup lang="ts">
/**
 * Tenant settings → Integrations → GitHub access token.
 *
 * One fine-grained token for the whole account, which every project that has
 * no token of its own inherits at dispatch. A project may still carry its
 * own — see backend/internal/integrations/doc.go for why this credential has
 * an override and the AgentDraft mailbox does not.
 *
 * The token is write-only by construction: the API seals it and returns
 * has_token, never the value, so this card can show that a token exists, who
 * it authenticates as, and when it expires — and can never redisplay it.
 * That is also why there is no "leave blank to keep it" case: the token is
 * the whole integration, so an empty submission could only be a mistake.
 */
import { computed, onMounted, ref } from 'vue'

import { api, ApiError } from '../api'
import AppBadge from './AppBadge.vue'
import AppButton from './AppButton.vue'
import AppCard from './AppCard.vue'
import ErrorBanner from './ErrorBanner.vue'
import InlineNotice from './InlineNotice.vue'
import LoadingSkeleton from './LoadingSkeleton.vue'
import TextField from './TextField.vue'

// Wire shape of GET/PUT/DELETE /integrations/github-pat — mirrors
// backend/internal/routes/github_pat_integration.go's githubPATResponse.
// Hand-typed for the same reason ProjectResponse is (docs/CONVENTIONS.md).
interface GitHubPATIntegrationResponse {
  configured: boolean
  has_token: boolean
  verified_login?: string
  verified_at?: string
  expires_at?: string
  created_at?: string
  updated_at?: string
}

// A token this close to expiry is worth flagging while there is still time
// to replace it. Below this, every project in the account is days away from
// being unable to read its own repository.
const EXPIRY_WARNING_DAYS = 14

type LoadStatus = 'loading' | 'ready' | 'failed'

const loadStatus = ref<LoadStatus>('loading')
const loadErrorMessage = ref('')
const submitting = ref(false)
const removing = ref(false)
const submitErrorMessage = ref('')
const savedMessage = ref('')

const integration = ref<GitHubPATIntegrationResponse | null>(null)
const token = ref('')

const emit = defineEmits<{ (e: 'change', configured: boolean): void }>()

const isConfigured = computed(() => integration.value?.has_token === true)
const canSubmit = computed(() => token.value.trim().length > 0 && !submitting.value)

/**
 * GitHub reports expiry as "2026-12-01 07:00:00 UTC" in a response header,
 * which Date cannot parse directly on every engine. Rather than guess, an
 * unparseable value is shown verbatim and simply not used for the warning —
 * a date we cannot read is not a reason to hide it from the operator.
 */
const expiresAt = computed(() => {
  const raw = integration.value?.expires_at?.trim()
  if (!raw) return null
  const parsed = new Date(raw.replace(' UTC', 'Z').replace(' ', 'T'))
  return { raw, at: Number.isNaN(parsed.getTime()) ? null : parsed }
})

const expiryDaysLeft = computed(() => {
  const at = expiresAt.value?.at
  if (!at) return null
  return Math.floor((at.getTime() - Date.now()) / 86_400_000)
})

const expiryTone = computed<'warn' | 'success'>(() => {
  const days = expiryDaysLeft.value
  return days !== null && days <= EXPIRY_WARNING_DAYS ? 'warn' : 'success'
})

/**
 * Built here rather than as nested <template>s, because the branches differ
 * only in wording and the markup version put a space before its full stop —
 * "Authenticated with GitHub as octocat ." — every newline between an
 * element and the punctuation after it being a space in HTML.
 */
const expirySentence = computed(() => {
  const expiry = expiresAt.value
  if (!expiry) return 'This token does not expire.'
  const days = expiryDaysLeft.value
  if (days === null) return `It expires on ${expiry.raw}.`
  if (days < 0) {
    return `This token expired on ${expiry.raw} — replace it, or every project relying on it will fail to read its repository.`
  }
  if (days <= EXPIRY_WARNING_DAYS) {
    return `It expires on ${expiry.raw}, in ${days} day${days === 1 ? '' : 's'}. Replace it before then.`
  }
  return `It expires on ${expiry.raw}.`
})

function applyResponse(response: GitHubPATIntegrationResponse) {
  integration.value = response
  token.value = ''
  emit('change', response.has_token === true)
}

async function load() {
  loadStatus.value = 'loading'
  loadErrorMessage.value = ''
  try {
    applyResponse(await api.get<GitHubPATIntegrationResponse>('/integrations/github-pat'))
    loadStatus.value = 'ready'
  } catch (error) {
    loadErrorMessage.value =
      error instanceof ApiError ? error.message : 'Could not load your GitHub token. Try again.'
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
    const response = await api.put<GitHubPATIntegrationResponse>('/integrations/github-pat', {
      token: token.value.trim(),
    })
    applyResponse(response)
    savedMessage.value =
      'GitHub token saved. Every project without a token of its own uses it on its next run.'
  } catch (error) {
    submitErrorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'Could not save your GitHub token. Check the token, then try again.'
  } finally {
    submitting.value = false
  }
}

async function onRemove() {
  removing.value = true
  submitErrorMessage.value = ''
  savedMessage.value = ''
  try {
    applyResponse(await api.delete<GitHubPATIntegrationResponse>('/integrations/github-pat'))
    savedMessage.value =
      'GitHub token removed. Projects without a token of their own can no longer read their repository.'
  } catch (error) {
    submitErrorMessage.value =
      error instanceof ApiError ? error.message : 'Could not remove your GitHub token. Try again.'
  } finally {
    removing.value = false
  }
}
</script>

<template>
  <AppCard>
    <div class="github-token__header">
      <div class="github-token__identity">
        <!-- A key, not the GitHub mark: this card is about the token, and
             the glyph should say which of a vendor's several credentials
             this is. -->
        <svg
          class="github-token__glyph"
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
        >
          <rect class="github-token__glyph-bg" x="2" y="2" width="20" height="20" rx="5" />
          <circle class="github-token__glyph-bow" cx="9.5" cy="10" r="3" stroke-width="1.6" />
          <path
            class="github-token__glyph-blade"
            d="M11.8 11.9L18 18M15.4 15.5L14 16.9M17 17.1L15.6 18.5"
            stroke-width="1.6"
            stroke-linecap="round"
          />
        </svg>
        <div>
          <h2 class="github-token__title">GitHub access token</h2>
          <p class="github-token__desc">
            Lets a run read your private repositories. Every project uses this unless you give that project a
            token of its own.
          </p>
        </div>
      </div>
      <AppBadge v-if="isConfigured" tone="pass">Connected</AppBadge>
      <AppBadge v-else tone="untested">Not connected</AppBadge>
    </div>

    <LoadingSkeleton v-if="loadStatus === 'loading'" />

    <ErrorBanner
      v-else-if="loadStatus === 'failed'"
      title="Could not load your GitHub token"
      :description="loadErrorMessage"
      retry-label="Retry"
      @retry="load"
    />

    <template v-else>
      <!--
        Wrapped in a single <span> because InlineNotice is a flex container:
        without it every text node becomes its own flex item and the sentence
        renders as columns.
      -->
      <InlineNotice v-if="isConfigured && integration?.verified_login" :tone="expiryTone">
        <span>
          Authenticated with GitHub as <code>{{ integration?.verified_login }}</code
          >. {{ expirySentence }}
        </span>
      </InlineNotice>

      <!--
        The grants are a list rather than a sentence in the field's hint
        because they are a checklist the operator works through on another
        site. GitHub's own token form asks for repository access and each
        permission separately, and a run fails identically whichever one is
        missing, so each has to be nameable on its own.
      -->
      <section class="github-token__grants" aria-labelledby="github-token-grants-title">
        <h3 id="github-token-grants-title" class="github-token__grants-title">What to grant</h3>
        <dl class="github-token__grants-list">
          <div class="github-token__grant">
            <dt>Repository access</dt>
            <dd>Only select repositories — the ones you want assessed.</dd>
          </div>
          <div class="github-token__grant">
            <dt>Contents</dt>
            <dd>
              Read-only. A run resolves your branch to a commit, then downloads that commit's source archive.
            </dd>
          </div>
          <div class="github-token__grant">
            <dt>Metadata</dt>
            <dd>Read-only. GitHub grants this alongside Contents; it cannot be removed.</dd>
          </div>
        </dl>
        <p class="github-token__grants-note">
          Nothing else — no write access, and no account or organization permissions. If the repository
          belongs to an organization, an owner may have to approve the token first; until they do, GitHub
          reports that repository as not found rather than as forbidden.
        </p>
      </section>

      <form class="github-token__form" novalidate @submit.prevent="onSubmit">
        <TextField
          v-model="token"
          label="Fine-grained personal access token"
          type="password"
          autocomplete="new-password"
          placeholder="github_pat_..."
          :required="!isConfigured"
          :hint="
            isConfigured
              ? 'A token is stored. Paste a new one to rotate it — rotating here reaches every project without its own token.'
              : 'Sealed on save and never shown again. Classic tokens (ghp_...) are not accepted.'
          "
        />

        <InlineNotice v-if="savedMessage" tone="success">{{ savedMessage }}</InlineNotice>
        <ErrorBanner
          v-if="submitErrorMessage"
          title="GitHub token not saved"
          :description="submitErrorMessage"
        />

        <div class="github-token__actions">
          <AppButton type="submit" :loading="submitting" :disabled="!canSubmit">
            {{ isConfigured ? 'Replace token' : 'Connect GitHub' }}
          </AppButton>
          <AppButton v-if="isConfigured" variant="ghost" :loading="removing" @click="onRemove">
            Remove
          </AppButton>
        </div>
      </form>

      <p class="github-token__docs">
        <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer"
          >Create a fine-grained token</a
        >
        <span aria-hidden="true"> · </span>
        <a
          href="https://docs.github.com/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens"
          target="_blank"
          rel="noreferrer"
        >
          About fine-grained tokens
        </a>
      </p>
    </template>
  </AppCard>
</template>

<style scoped>
.github-token__header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3) var(--space-4);
  margin-bottom: var(--space-4);
}

/* Takes the row on its own once the badge no longer fits beside it, rather
   than being squeezed into a column too narrow to read. */
.github-token__identity {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  flex: 1 1 18rem;
  min-width: 0;
}

.github-token__glyph {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  display: block;
}

.github-token__glyph-bg {
  fill: var(--color-surface-sunken);
  stroke: var(--color-border-strong);
  stroke-width: 1.25;
}

.github-token__glyph-bow {
  stroke: var(--color-accent);
}

.github-token__glyph-blade {
  stroke: var(--color-text-muted);
}

.github-token__title {
  margin: 0;
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.github-token__desc {
  margin: var(--space-1) 0 0;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.github-token__grants {
  margin-top: var(--space-4);
  padding: var(--space-3) var(--space-4);
  background: var(--color-surface-sunken);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.github-token__grants-title {
  margin: 0;
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--color-text-muted);
}

/* Between pairs, not within one: at narrow widths the term and its
   description stack, and an equal gap would leave three pairs reading as
   six unrelated lines. */
.github-token__grants-list {
  margin: var(--space-3) 0 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  font-size: var(--text-sm);
}

/* Term and description share a line where there is room, and stack rather
   than squeeze the description into a column once there is not. */
.github-token__grant {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
}

.github-token__grant dt {
  font-weight: var(--weight-semibold);
  color: var(--color-text);
  flex: 0 0 auto;
}

.github-token__grant dd {
  margin: 0;
  color: var(--color-text-muted);
  flex: 1 1 14rem;
  min-width: 0;
}

.github-token__grants-note {
  margin: var(--space-3) 0 0;
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.github-token__form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  margin-top: var(--space-4);
}

.github-token__actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.github-token__docs {
  margin: var(--space-4) 0 0;
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.github-token__docs a {
  color: var(--color-accent-hover);
}
</style>
