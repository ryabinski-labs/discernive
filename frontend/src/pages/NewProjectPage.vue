<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'

import { api, ApiError } from '../api'
import AgentDraftLogo from '../components/AgentDraftLogo.vue'
import AppBadge from '../components/AppBadge.vue'
import AppButton from '../components/AppButton.vue'
import AppCard from '../components/AppCard.vue'
import AppCheckbox from '../components/AppCheckbox.vue'
import CopyableCode from '../components/CopyableCode.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import InlineNotice from '../components/InlineNotice.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import SelectField from '../components/SelectField.vue'
import TextField from '../components/TextField.vue'
import { useCopyToClipboard } from '../composables/useCopyToClipboard'
import { useSessionStore } from '../stores/session'
import { checkHostnameSafety, type HostnameRefusal } from '../utils/hostnameSafety'
import { SCOPE_PRESETS, DEFAULT_SCOPE_PRESET, type ScopePresetName } from '../utils/scopePresets'

// Wire shape of GET/POST/PATCH /projects — mirrors
// backend/internal/routes/projects.go's projectResponse. Hand-typed rather
// than generated (see docs/CONVENTIONS.md): the generated types.gen.ts
// covers only the runner-emitted output schemas (capability map, dimension
// result, finding), not this REST resource.
interface ProjectResponse {
  project_id: string
  name: string
  repo: {
    kind: 'url' | 'local_path' | 'github_app' | 'github_pat'
    value: string
    github_installation_id?: string
    github_repository_id?: number
    github_ref?: string
    has_github_pat?: boolean
  }
  base_url: string
  api_base_url?: string
  has_credentials: boolean
  // The non-secret half of the stored credential bundle, returned by
  // GET /projects/{id} only. Absent when there are no credentials — or when
  // the bundle could not be opened, which has_credentials still reveals.
  credentials_summary?: CredentialsSummary
  non_production_attestation: boolean
  target_environment: 'non_production' | 'production'
  production_authorization: boolean
  scope_preset: ScopePresetName | string
  max_budget_usd: number
  max_turns: number
  timebox_minutes: number
}

interface CredentialsSummary {
  login_method: string
  username?: string
  login_request_path?: string
  login_verify_path?: string
  login_token_param?: string
  identity_keys?: string
  onboarding_path?: string
  has_password: boolean
}

const route = useRoute()
const router = useRouter()

// Edit mode is this same form, reached at /projects/:projectId/edit — see
// AC3, which requires "for an existing project" behavior. Create mode is
// /projects/new, with no :projectId param.
const projectId = computed(() => {
  const raw = route.params.projectId
  return typeof raw === 'string' && raw ? raw : null
})
const isEditMode = computed(() => projectId.value !== null)

type LoadStatus = 'idle' | 'loading' | 'error' | 'ready'
const loadStatus = ref<LoadStatus>(isEditMode.value ? 'loading' : 'ready')
const loadErrorMessage = ref('')

const form = reactive({
  name: '',
  repoKind: 'url' as string,
  repoValue: '',
  githubInstallationId: '',
  githubRepositoryKey: '',
  githubRef: '',
  githubPatToken: '',
  baseUrl: '',
  apiBaseUrl: '',
  credentialLoginMethod: 'password' as 'password' | 'magic_link' | 'self_provisioned',
  credentialUsername: '',
  credentialPassword: '',
  credentialRequestPath: '',
  credentialVerifyPath: '',
  credentialTokenParam: '',
  credentialIdentityKeys: '',
  credentialOnboardingPath: '',
  attested: false,
  targetEnvironment: 'non_production' as 'non_production' | 'production',
  productionAuthorized: false,
  scopePreset: DEFAULT_SCOPE_PRESET as ScopePresetName,
})

// Edit mode prefills the saved login settings from credentials_summary so an
// operator can change one field without retyping the rest
// (docs/prd/project-edit-prefill.md). The password is the exception: the API
// never returns it (AC3), so its field stays blank, and a blank password on
// save keeps the stored one — the API merges it back in.
//
// `savedCredentials` is what buildCredentials() produced right after the
// prefill. Credentials are sent only when the form now builds something
// different, so saving an unrelated field never rewrites the sealed bundle.
const hasStoredPassword = ref(false)
const storedCredentialsUnreadable = ref(false)
const savedCredentials = ref<string | undefined>(undefined)

// The tenant's AgentDraft account, read only to tell the operator whether a
// passwordless project will actually be able to log in. This form no longer
// collects it — it is configured once at /settings/integrations — but a
// project created against an unconfigured tenant would fail at run time with
// nothing on this screen having warned about it.
interface AgentDraftIntegrationSummary {
  configured: boolean
  inbox_address?: string
  has_api_key: boolean
}

const agentDraft = ref<AgentDraftIntegrationSummary | null>(null)

// Read lazily, the first time the operator actually selects the passwordless
// method, rather than on mount: most projects log in with a password or have
// no login at all, and those never need to know the tenant's mailbox state.
//
// A failed read is left as null rather than surfaced as an error. It is
// advisory context for one login method, and a projects screen must not
// refuse to work because a settings endpoint is briefly unavailable.
const agentDraftRequested = ref(false)

async function loadAgentDraftIntegration() {
  if (agentDraftRequested.value) return
  agentDraftRequested.value = true
  try {
    agentDraft.value = await api.get<AgentDraftIntegrationSummary>('/integrations/agentdraft')
  } catch {
    agentDraft.value = null
  }
}

watch(
  () => form.credentialLoginMethod,
  (method) => {
    if (method === 'magic_link') void loadAgentDraftIntegration()
  },
  { immediate: true },
)

const agentDraftReady = computed(() => agentDraft.value?.configured === true && agentDraft.value.has_api_key)

// The tenant's account-wide GitHub token. A project with no token of its own
// inherits it at dispatch, so this form must stop demanding one the operator
// already configured at /settings/integrations.
interface GitHubTokenSummary {
  configured: boolean
  has_token: boolean
  verified_login?: string
}

const tenantGitHubToken = ref<GitHubTokenSummary | null>(null)
const tenantGitHubTokenRequested = ref(false)

// Read lazily the first time the operator picks the GitHub-token repo kind,
// for the same reasons as loadAgentDraftIntegration: most projects never
// need it, and a failed read is left null rather than surfaced. Falling back
// to null means this form asks for a token — the pre-existing behaviour, and
// a token typed here works whether or not the account has one.
async function loadTenantGitHubToken() {
  if (tenantGitHubTokenRequested.value) return
  tenantGitHubTokenRequested.value = true
  try {
    tenantGitHubToken.value = await api.get<GitHubTokenSummary>('/integrations/github-pat')
  } catch {
    tenantGitHubToken.value = null
  }
}

watch(
  () => form.repoKind,
  (kind) => {
    if (kind === 'github_pat') void loadTenantGitHubToken()
  },
  { immediate: true },
)

const tenantGitHubTokenReady = computed(() => tenantGitHubToken.value?.has_token === true)

// True once this project has a token of its own — either stored from a
// previous save (edit mode) or typed into this form right now.
const projectHasOwnGitHubToken = ref(false)

// The override, opened deliberately. Closed, the project inherits; open, the
// field is shown and whatever is typed becomes this project's own token.
const overridingGitHubToken = ref(false)

// Set when the operator has asked this project to give up its own token and
// go back to the account's. It cannot be inferred from a blank field: blank
// is how someone edits a ref without re-typing a token they can never read
// back, so surrendering has to be said separately from saying nothing —
// which is the same split the API draws between an absent token and
// github_pat.clear_token.
//
// Nothing is dropped until save. The stored token is the API's to delete,
// so this stays undoable right up to the point the operator commits.
const clearingGitHubToken = ref(false)

// The account token covers this project unless the operator has chosen to
// override it, so the field is only demanded when nothing else can supply
// one. A project mid-surrender counts as having none: if the account has no
// token either, the field comes back rather than letting the form submit
// something the API would refuse.
const githubTokenRequired = computed(
  () => (!projectHasOwnGitHubToken.value || clearingGitHubToken.value) && !tenantGitHubTokenReady.value,
)

const githubTokenFieldShown = computed(
  () =>
    githubTokenRequired.value ||
    overridingGitHubToken.value ||
    (projectHasOwnGitHubToken.value && !clearingGitHubToken.value),
)

function startOverridingGitHubToken() {
  overridingGitHubToken.value = true
  clearingGitHubToken.value = false
}

function stopOverridingGitHubToken() {
  overridingGitHubToken.value = false
  form.githubPatToken = ''
}

// The way out of an override, which until now only opened inward: a project
// given its own token could replace it but never surrender it, so rotating
// the account token silently skipped every project that had ever overridden.
function useTenantGitHubToken() {
  clearingGitHubToken.value = true
  overridingGitHubToken.value = false
  form.githubPatToken = ''
}

function keepProjectGitHubToken() {
  clearingGitHubToken.value = false
}

const repoKindOptions = [
  { value: 'url', label: 'Repo URL' },
  { value: 'local_path', label: 'Local path' },
  { value: 'github_app', label: 'GitHub App' },
  { value: 'github_pat', label: 'GitHub token (fine-grained)' },
]

interface GitHubRepository {
  repository_id: number
  full_name: string
  default_branch: string
  private: boolean
}

interface GitHubIntegration {
  installation_id: string
  account_login: string
  repositories: GitHubRepository[]
}

const githubIntegrations = ref<GitHubIntegration[]>([])
const syncingGitHubInstallation = ref(false)
const githubSyncError = ref('')

const githubRepositoryOptions = computed(() =>
  githubIntegrations.value.flatMap((integration) =>
    integration.repositories.map((repository) => ({
      value: `${integration.installation_id}:${repository.repository_id}`,
      label: `${repository.full_name}${repository.private ? ' (private)' : ''}`,
    })),
  ),
)

const selectedGitHubRepository = computed(() => {
  const [installationID, repositoryID] = form.githubRepositoryKey.split(':')
  return githubIntegrations.value
    .find((integration) => integration.installation_id === installationID)
    ?.repositories.find((repository) => repository.repository_id === Number(repositoryID))
})

async function syncGitHubInstallation() {
  if (!form.githubInstallationId.trim() || syncingGitHubInstallation.value) return
  syncingGitHubInstallation.value = true
  githubSyncError.value = ''
  try {
    const integration = await api.post<GitHubIntegration>(
      `/github/installations/${encodeURIComponent(form.githubInstallationId.trim())}/sync`,
    )
    const index = githubIntegrations.value.findIndex(
      (item) => item.installation_id === integration.installation_id,
    )
    if (index >= 0) githubIntegrations.value.splice(index, 1, integration)
    else githubIntegrations.value.push(integration)
    form.githubRepositoryKey = ''
  } catch (error) {
    githubSyncError.value =
      error instanceof ApiError ? error.message : 'The GitHub installation could not be synchronized.'
  } finally {
    syncingGitHubInstallation.value = false
  }
}

const targetEnvironmentOptions = [
  { value: 'non_production', label: 'Non-production' },
  { value: 'production', label: 'Production (authorized)' },
]

async function loadProject() {
  if (!projectId.value) return
  loadStatus.value = 'loading'
  loadErrorMessage.value = ''
  try {
    const p = await api.get<ProjectResponse>(`/projects/${projectId.value}`)
    form.name = p.name
    form.repoKind = p.repo.kind
    form.repoValue = p.repo.value
    form.githubInstallationId = p.repo.github_installation_id ?? ''
    form.githubRepositoryKey =
      p.repo.github_installation_id && p.repo.github_repository_id
        ? `${p.repo.github_installation_id}:${p.repo.github_repository_id}`
        : ''
    form.githubRef = p.repo.github_ref ?? ''
    form.githubPatToken = ''
    projectHasOwnGitHubToken.value = p.repo.has_github_pat === true
    overridingGitHubToken.value = false
    clearingGitHubToken.value = false
    form.baseUrl = p.base_url
    form.apiBaseUrl = p.api_base_url ?? ''
    form.attested = p.non_production_attestation
    form.targetEnvironment = p.target_environment || 'non_production'
    form.productionAuthorized = p.production_authorization
    if (p.scope_preset === 'quick' || p.scope_preset === 'standard') {
      form.scopePreset = p.scope_preset
    }
    const summary = p.credentials_summary
    const method = summary?.login_method
    form.credentialLoginMethod =
      method === 'magic_link' || method === 'self_provisioned' ? method : 'password'
    form.credentialUsername = summary?.username ?? ''
    form.credentialPassword = ''
    form.credentialRequestPath = summary?.login_request_path ?? ''
    form.credentialVerifyPath = summary?.login_verify_path ?? ''
    form.credentialTokenParam = summary?.login_token_param ?? ''
    form.credentialIdentityKeys = summary?.identity_keys ?? ''
    form.credentialOnboardingPath = summary?.onboarding_path ?? ''
    hasStoredPassword.value = summary?.has_password === true
    storedCredentialsUnreadable.value = p.has_credentials && !summary
    savedCredentials.value = serializeCredentials(buildCredentials())
    loadStatus.value = 'ready'
  } catch (error) {
    loadErrorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'This project could not be loaded. Check your connection and try again.'
    loadStatus.value = 'error'
  }
}

watch(projectId, loadProject, { immediate: true })

// AC2 — refused the instant it's typed, before any submission attempt.
// See src/utils/hostnameSafety.ts for why this is a client-side mirror of
// the backend rule set rather than a network round trip.
const hostnameRefusal = computed<HostnameRefusal | null>(() =>
  form.targetEnvironment === 'non_production' ? checkHostnameSafety(form.baseUrl) : null,
)

const submitting = ref(false)
const submitErrorMessage = ref('')

const nameValid = computed(() => form.name.trim().length > 0)
const repoValueValid = computed(() =>
  form.repoKind === 'github_app'
    ? selectedGitHubRepository.value !== undefined && form.githubRef.trim().length > 0
    : form.repoKind === 'github_pat'
      ? form.repoValue.trim().length > 0 &&
        form.githubRef.trim().length > 0 &&
        (!githubTokenRequired.value || form.githubPatToken.length > 0)
      : form.repoValue.trim().length > 0,
)
const baseUrlValid = computed(() => form.baseUrl.trim().length > 0)

const targetAcknowledged = computed(() =>
  form.targetEnvironment === 'production' ? form.productionAuthorized : form.attested,
)

// The attestation below already switches with the target environment; this
// hint has to switch with it for the same reason. Calling the field "the
// deployed, non-production URL" while the operator has deliberately selected
// a production target contradicts the checkbox directly underneath it, and
// the contradiction lands on the one field where being wrong about which
// environment is about to be exercised matters most.
const baseUrlHint = computed(() =>
  form.targetEnvironment === 'production'
    ? 'The deployed production URL this run will test against (Mode B). The API still enforces its operator destination policy.'
    : 'The deployed, non-production URL this run will test against (Mode B).',
)

// The server remains authoritative: production targets require the deployed
// operator destination policy. This form only captures the operator's explicit
// acknowledgement and leaves server policy enforcement to the API.
const canSubmit = computed(
  () =>
    nameValid.value &&
    repoValueValid.value &&
    baseUrlValid.value &&
    targetAcknowledged.value &&
    hostnameRefusal.value === null &&
    !submitting.value,
)

function selectPreset(name: ScopePresetName) {
  form.scopePreset = name
}

// The credential bundle is an opaque name/value map the whole way down: the
// API seals it, the dispatcher injects each entry as an environment variable,
// and the runner reads the names it recognizes. A second login method
// therefore needs no schema change behind this function — it only needs this
// form to be able to spell it.
//
// Only the selected method's fields are sent. Submitting both would leave the
// runner to guess which login the product actually supports, and guessing
// wrong means posting a password to an endpoint that does not exist.
function buildCredentials(): Record<string, string> | undefined {
  const creds: Record<string, string> = {}
  if (form.credentialLoginMethod === 'self_provisioned') {
    // The one method whose bundle carries no secret. It is still sent — and
    // still sent when every optional field is blank — because its *presence*
    // is the whole signal: an empty bundle means "no credentials supplied",
    // which the runner reads as anonymous. Declaring that the product has no
    // login is a different statement, and the run behaves differently for it
    // (ADR 0044).
    creds.login_method = 'self_provisioned'
    if (form.credentialOnboardingPath.trim()) creds.onboarding_path = form.credentialOnboardingPath.trim()
    if (form.credentialIdentityKeys.trim()) creds.identity_keys = form.credentialIdentityKeys.trim()
  } else if (form.credentialLoginMethod === 'magic_link') {
    // login_email, mailbox_api_key and mailbox_base_url are deliberately
    // absent: they describe the tenant's AgentDraft *account*, are configured
    // once at /settings/integrations, and the dispatcher merges them into
    // every run. The API refuses them here (internal/projects
    // validateCredentialNames), so sending them would fail the save.
    //
    // What stays is the shape of *this product's* login, which two products
    // under one tenant do not share.
    //
    // login_method is written for the same reason self_provisioned writes it:
    // every path is optional, and with all three left blank the bundle would
    // otherwise be empty — never sent, so the choice was lost and the edit
    // form reopened on username and password.
    creds.login_method = 'magic_link'
    if (form.credentialRequestPath.trim()) creds.login_request_path = form.credentialRequestPath.trim()
    if (form.credentialVerifyPath.trim()) creds.login_verify_path = form.credentialVerifyPath.trim()
    if (form.credentialTokenParam.trim()) creds.login_token_param = form.credentialTokenParam.trim()
  } else {
    if (form.credentialUsername.trim()) creds.username = form.credentialUsername.trim()
    if (form.credentialPassword) creds.password = form.credentialPassword
  }
  return Object.keys(creds).length > 0 ? creds : undefined
}

function serializeCredentials(creds: Record<string, string> | undefined): string | undefined {
  return (
    creds && JSON.stringify(Object.fromEntries(Object.entries(creds).sort(([a], [b]) => a.localeCompare(b))))
  )
}

const LOGIN_METHOD_OPTIONS = [
  { value: 'password', label: 'Username and password' },
  { value: 'magic_link', label: 'Emailed sign-in link via AgentDraft (passwordless)' },
  { value: 'self_provisioned', label: 'No accounts — the app creates its own identity' },
]

function normalizeGitHubFullName(value: string): string {
  const trimmed = value.trim()
  try {
    const url = new URL(trimmed)
    if (url.hostname === 'github.com') {
      return url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')
    }
  } catch {
    // A GitHub full name is not itself a URL.
  }
  return trimmed
}

async function onSubmit() {
  if (!canSubmit.value) return
  submitting.value = true
  submitErrorMessage.value = ''

  const body: Record<string, unknown> = {
    name: form.name.trim(),
    repo:
      form.repoKind === 'url'
        ? { url: form.repoValue.trim() }
        : form.repoKind === 'local_path'
          ? { local_path: form.repoValue.trim() }
          : form.repoKind === 'github_app'
            ? {
                github_app: {
                  installation_id: form.githubRepositoryKey.split(':')[0],
                  repository_id: selectedGitHubRepository.value!.repository_id,
                  full_name: selectedGitHubRepository.value!.full_name,
                  ref: form.githubRef.trim(),
                },
              }
            : {
                github_pat: {
                  full_name: normalizeGitHubFullName(form.repoValue),
                  ref: form.githubRef.trim(),
                  // Three states, and omitting the key is one of them: a
                  // token replaces, clear_token surrenders, and neither
                  // leaves the stored one alone.
                  ...(form.githubPatToken
                    ? { token: form.githubPatToken }
                    : clearingGitHubToken.value
                      ? { clear_token: true }
                      : {}),
                },
              },
    base_url: form.baseUrl.trim(),
    // Omitted when blank so the API keeps its same-origin default rather than
    // storing an empty second origin.
    ...(form.apiBaseUrl.trim() ? { api_base_url: form.apiBaseUrl.trim() } : {}),
    target_environment: form.targetEnvironment,
    non_production_attestation: form.targetEnvironment === 'non_production' && form.attested,
    production_authorization: form.targetEnvironment === 'production' && form.productionAuthorized,
    scope_preset: form.scopePreset,
  }

  // Never send an empty credentials object — that would clear a stored value
  // the operator didn't intend to touch (AC3) — and in edit mode send nothing
  // unless the credential fields changed since they were prefilled.
  const creds = buildCredentials()
  if (creds && (!isEditMode.value || serializeCredentials(creds) !== savedCredentials.value)) {
    body.credentials = creds
  }

  try {
    if (isEditMode.value && projectId.value) {
      await api.patch(`/projects/${projectId.value}`, body)
    } else {
      await api.post('/projects', body)
    }
    // Awaited, not fire-and-forget. `submitting` is what disables the button
    // (AppButton treats `loading` as inactive), and the `finally` below clears
    // it the instant this function returns — so a `void` push left the button
    // live again for the frames between the POST resolving and the dashboard
    // mounting, still on this form, with the same values in it. A second click
    // landing in that window creates a second project.
    //
    // Not theoretical: qa-e2e's S10b double-click caught exactly this in CI,
    // where the backend is a container on the same host and answers in
    // single-digit milliseconds. It passes on a laptop because the window is
    // narrower than the clicks are apart.
    //
    // The catch is for navigation failures only (a guard redirect, a duplicated
    // navigation) — those are not save failures and must not be reported as
    // one; the project was created either way.
    //
    // The PAT is dropped here rather than waiting for the `finally`: it is
    // request-only, the request has been made, and awaiting the navigation
    // would otherwise leave it in reactive state for those extra frames.
    form.githubPatToken = ''
    await router.push({ name: 'dashboard' }).catch(() => undefined)
  } catch (error) {
    submitErrorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'This project could not be saved. Check your connection and try again.'
  } finally {
    // A PAT is request-only: don't retain it in reactive browser state after a save attempt.
    form.githubPatToken = ''
    submitting.value = false
  }
}

const session = useSessionStore()
const activeToken = computed(() => session.accessToken ?? '')

const { copy: copyAgentPrompt, justCopied: copiedAgentPrompt } = useCopyToClipboard()
const { copy: copyCurlCommand, justCopied: copiedCurlCommand } = useCopyToClipboard()

const apiOrigin = computed(() => {
  if (typeof window !== 'undefined' && window.location.origin) {
    return window.location.origin.includes('localhost')
      ? 'http://localhost:21587'
      : 'https://app.discernive.com/api'
  }
  return 'https://app.discernive.com/api'
})

const agentPromptText = computed(() => {
  const tokenStr = activeToken.value || '<YOUR_DISCERNIVE_BEARER_TOKEN>'
  const targetEnv = form.targetEnvironment
  const nonProd = targetEnv === 'non_production'
  const prodAuth = targetEnv === 'production' && form.productionAuthorized

  let repoJson = '{\n    "url": "https://github.com/org/repo.git"\n  }'
  if (form.repoKind === 'url' && form.repoValue.trim()) {
    repoJson = `{\n    "url": "${form.repoValue.trim()}"\n  }`
  } else if (form.repoKind === 'local_path') {
    repoJson = `{\n    "local_path": "${form.repoValue.trim() || '/path/to/repo'}"\n  }`
  } else if (form.repoKind === 'github_app') {
    const installId = form.githubInstallationId.trim() || form.githubRepositoryKey.split(':')[0] || '12345678'
    const repoId = selectedGitHubRepository.value?.repository_id || 123456
    const repoName = selectedGitHubRepository.value?.full_name || 'org/repo'
    repoJson = `{\n    "github_app": {\n      "installation_id": "${installId}",\n      "repository_id": ${repoId},\n      "full_name": "${repoName}",\n      "ref": "${form.githubRef.trim() || 'main'}"\n    }\n  }`
  } else if (form.repoKind === 'github_pat') {
    const fullName = normalizeGitHubFullName(form.repoValue) || 'org/repo'
    repoJson = `{\n    "github_pat": {\n      "full_name": "${fullName}",\n      "ref": "${form.githubRef.trim() || 'main'}",\n      "token": "${form.githubPatToken || 'github_pat_...'}"\n    }\n  }`
  }

  return `# Task: Configure Project in Discernive

Please create a project in Discernive by issuing the following API request:

## Endpoint
POST ${apiOrigin.value}/projects

## Headers
Authorization: Bearer ${tokenStr}
Content-Type: application/json

## Request Body
\`\`\`json
{
  "name": "${form.name.trim() || 'my-project'}",
  "repo": ${repoJson},
  "base_url": "${form.baseUrl.trim() || 'http://target-web:7101'}",
  "target_environment": "${targetEnv}",
  "non_production_attestation": ${nonProd},
  "production_authorization": ${prodAuth},
  "scope_preset": "${form.scopePreset}"
}
\`\`\`

## Field Reference
- name (string, required): Display name of the project.
- repo (object, required): Repository source:
  - {"url": "https://github.com/org/repo.git"} for public or accessible Git URL.
  - {"local_path": "/absolute/path"} for local filesystem checkout.
  - {"github_app": {"installation_id": "...", "repository_id": 123, "full_name": "org/repo", "ref": "main"}}
  - {"github_pat": {"full_name": "org/repo", "ref": "main", "token": "..."}}
- base_url (string, required): Target environment base URL (Mode B deployed instance).
- api_base_url (string, optional): Target API host if separate from base_url.
- target_environment (string): "non_production" or "production".
- non_production_attestation (boolean): Must be true when target_environment is "non_production".
- production_authorization (boolean): Must be true when target_environment is "production" to authorize writes.
- scope_preset (string): Preset scope: "quick" ($6.00 / 120 turns / 20 min) or "standard" ($8.00 / 400 turns / 90 min).
- credentials (object, optional): Test account credential map if product requires authentication:
  - Username & password: {"username": "qa", "password": "..."}
  - Emailed sign-in link (passwordless): {"login_method": "magic_link", "login_request_path": "/auth/request-link", "login_verify_path": "/auth/verify", "login_token_param": "token"}; the paths are optional. The AgentDraft mailbox itself (login_email, mailbox_api_key, mailbox_base_url) is set once per tenant in Settings → Integrations and is refused here.
  - Self-provisioned client identity: {"login_method": "self_provisioned", "identity_keys": "...", "onboarding_path": "/..."}
`
})

const curlCommandText = computed(() => {
  const tokenStr = activeToken.value || '$DISCERNIVE_TOKEN'
  const repoJson =
    form.repoKind === 'url'
      ? `"repo": { "url": "${form.repoValue.trim() || 'https://github.com/acme/web.git'}" }`
      : form.repoKind === 'local_path'
        ? `"repo": { "local_path": "${form.repoValue.trim() || '/path/to/project'}" }`
        : form.repoKind === 'github_app'
          ? `"repo": { "github_app": { "installation_id": "${form.githubInstallationId.trim() || '123'}", "repository_id": ${selectedGitHubRepository.value?.repository_id || 1}, "full_name": "${selectedGitHubRepository.value?.full_name || 'org/repo'}", "ref": "${form.githubRef.trim() || 'main'}" } }`
          : `"repo": { "github_pat": { "full_name": "${normalizeGitHubFullName(form.repoValue) || 'org/repo'}", "ref": "${form.githubRef.trim() || 'main'}", "token": "${form.githubPatToken || 'github_pat_...'}" } }`

  return `curl -X POST "${apiOrigin.value}/projects" \\
  -H "Authorization: Bearer ${tokenStr}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "name": "${form.name.trim() || 'my-project'}",
    ${repoJson},
    "base_url": "${form.baseUrl.trim() || 'http://target-web:7101'}",
    "target_environment": "${form.targetEnvironment}",
    "non_production_attestation": ${form.targetEnvironment === 'non_production'},
    "production_authorization": ${form.targetEnvironment === 'production' && form.productionAuthorized},
    "scope_preset": "${form.scopePreset}"
  }'`
})
</script>

<template>
  <section class="new-project">
    <header class="new-project__header">
      <h1 class="new-project__title">{{ isEditMode ? 'Edit project' : 'New project' }}</h1>
      <p class="new-project__subtitle">
        Point this project at a deployed environment (Mode B). Production targets need an explicit
        authorization and an exact server-side allowlist entry. The repo is cloned for comprehension and
        static analysis only — it is never executed.
      </p>
    </header>

    <details class="new-project__delegate-guide">
      <summary class="new-project__delegate-summary">
        <span class="new-project__delegate-summary-title">
          <svg
            class="new-project__delegate-chevron"
            viewBox="0 0 16 16"
            width="14"
            height="14"
            aria-hidden="true"
          >
            <path
              d="M6 3.5 10.5 8 6 12.5"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
          <span>Delegate configuration to an AI agent</span>
        </span>
        <AppBadge tone="neutral">Agent instructions &amp; API</AppBadge>
      </summary>

      <div class="new-project__delegate-content">
        <p class="new-project__delegate-intro">
          Delegate project configuration to Claude Code, Cursor, Codex, or any custom assistant via
          Discernive's REST API.
        </p>

        <section class="new-project__delegate-section">
          <h2 class="new-project__delegate-heading">1. Active API Bearer Token</h2>
          <p class="new-project__delegate-desc">
            Pass this token in the <code>Authorization: Bearer &lt;token&gt;</code> header of your requests:
          </p>
          <div v-if="activeToken" class="new-project__token-wrap">
            <CopyableCode :value="activeToken" label="active bearer token" />
          </div>
          <InlineNotice v-else tone="neutral">
            Sign in to view your current bearer token for agent use.
          </InlineNotice>
        </section>

        <section class="new-project__delegate-section">
          <div class="new-project__delegate-section-header">
            <h2 class="new-project__delegate-heading">2. Markdown Prompt for Agent</h2>
            <button
              type="button"
              class="new-project__delegate-copy-btn"
              @click="copyAgentPrompt(agentPromptText)"
            >
              {{ copiedAgentPrompt ? 'Copied prompt!' : 'Copy prompt' }}
            </button>
          </div>
          <pre class="new-project__delegate-code"><code>{{ agentPromptText }}</code></pre>
        </section>

        <section class="new-project__delegate-section">
          <div class="new-project__delegate-section-header">
            <h2 class="new-project__delegate-heading">3. Direct cURL Command</h2>
            <button
              type="button"
              class="new-project__delegate-copy-btn"
              @click="copyCurlCommand(curlCommandText)"
            >
              {{ copiedCurlCommand ? 'Copied cURL!' : 'Copy cURL' }}
            </button>
          </div>
          <pre class="new-project__delegate-code"><code>{{ curlCommandText }}</code></pre>
        </section>

        <section class="new-project__delegate-section">
          <h2 class="new-project__delegate-heading">4. API Payload Schema</h2>
          <div class="new-project__delegate-table">
            <div class="new-project__delegate-table-row">
              <code>name</code>
              <span>Project name (string, required)</span>
            </div>
            <div class="new-project__delegate-table-row">
              <code>repo</code>
              <span
                >One source: <code>{"url": "..."}</code>, <code>{"local_path": "..."}</code>,
                <code>{"github_app": {...}}</code>, or <code>{"github_pat": {...}}</code></span
              >
            </div>
            <div class="new-project__delegate-table-row">
              <code>base_url</code>
              <span>Deployed URL where target is reachable in Mode B (string, required)</span>
            </div>
            <div class="new-project__delegate-table-row">
              <code>api_base_url</code>
              <span>Optional separate API origin if API and frontend differ</span>
            </div>
            <div class="new-project__delegate-table-row">
              <code>target_environment</code>
              <span><code>"non_production"</code> (default) or <code>"production"</code></span>
            </div>
            <div class="new-project__delegate-table-row">
              <code>non_production_attestation</code>
              <span>Must be <code>true</code> for non-production environments</span>
            </div>
            <div class="new-project__delegate-table-row">
              <code>production_authorization</code>
              <span>Must be <code>true</code> to permit state-changing writes on production</span>
            </div>
            <div class="new-project__delegate-table-row">
              <code>scope_preset</code>
              <span
                ><code>"quick"</code> ($6.00 / 120 turns) or <code>"standard"</code> ($8.00 / 400 turns)</span
              >
            </div>
            <div class="new-project__delegate-table-row">
              <code>credentials</code>
              <span
                >Optional test account map (e.g. <code>{"username": "...", "password": "..."}</code> or
                AgentDraft mailbox
                <code>{"login_email": "bot@inbox.agentdraft.io", "mailbox_api_key": "avs_live_..."}</code> per
                <a
                  href="https://agentdraft.io/docs"
                  target="_blank"
                  rel="noreferrer"
                  class="new-project__agentdraft-link"
                  >AgentDraft docs</a
                >)</span
              >
            </div>
          </div>
        </section>
      </div>
    </details>

    <div v-if="loadStatus === 'loading'" class="new-project__loading">
      <LoadingSkeleton variant="text" width="40%" />
      <LoadingSkeleton variant="card" />
      <LoadingSkeleton variant="card" />
    </div>

    <ErrorBanner
      v-else-if="loadStatus === 'error'"
      title="Project failed to load"
      :description="loadErrorMessage"
      retry-label="Retry"
      @retry="loadProject"
    />

    <form v-else class="new-project__form" novalidate @submit.prevent="onSubmit">
      <ErrorBanner
        v-if="submitErrorMessage"
        title="Could not save project"
        :description="submitErrorMessage"
      />

      <TextField
        v-model="form.name"
        label="Project name"
        placeholder="acme-web"
        required
        :error="!nameValid && form.name.length > 0 ? 'Project name is required.' : undefined"
      />

      <div class="new-project__separator" />

      <div class="new-project__repo">
        <SelectField
          v-model="form.repoKind"
          label="Repo source"
          :options="repoKindOptions"
          hint="Use a GitHub App or fine-grained token for private repositories. URLs and local paths remain available for development."
        />
        <TextField
          v-if="form.repoKind === 'url' || form.repoKind === 'local_path'"
          v-model="form.repoValue"
          :label="form.repoKind === 'url' ? 'Repo URL' : 'Local path'"
          :placeholder="
            form.repoKind === 'url' ? 'https://github.com/acme/web.git' : '/home/operator/projects/acme-web'
          "
          required
        />
        <div v-else-if="form.repoKind === 'github_app'" class="new-project__github-app">
          <InlineNotice tone="neutral">
            Install the Discernive GitHub App with read-only Contents access, then paste its installation ID
            and synchronize it. The runner receives a commit-pinned archive, never GitHub credentials.
          </InlineNotice>
          <div class="new-project__github-sync">
            <TextField
              v-model="form.githubInstallationId"
              label="GitHub App installation ID"
              inputmode="numeric"
              placeholder="12345678"
              required
            />
            <AppButton
              type="button"
              variant="secondary"
              :loading="syncingGitHubInstallation"
              @click="syncGitHubInstallation"
            >
              Sync installation
            </AppButton>
          </div>
          <ErrorBanner
            v-if="githubSyncError"
            title="Could not sync GitHub App"
            :description="githubSyncError"
          />
          <SelectField
            v-model="form.githubRepositoryKey"
            label="Repository"
            :options="githubRepositoryOptions"
            placeholder="Synchronize an installation first"
            required
          />
          <TextField
            v-model="form.githubRef"
            label="Branch, tag, or commit"
            :placeholder="selectedGitHubRepository?.default_branch || 'main'"
            required
            hint="The API resolves this to an immutable commit before the run is queued."
          />
        </div>
        <div v-else class="new-project__github-app">
          <aside class="new-project__github-pat-guide" aria-labelledby="github-pat-guide-title">
            <h2 id="github-pat-guide-title" class="new-project__github-pat-guide-title">
              Connect a private GitHub repository
            </h2>
            <ol class="new-project__github-pat-guide-steps">
              <!-- Step 1 is only a step when there is nothing to inherit.
                   Telling someone whose account token already covers this
                   repository to go and create another one is how they end up
                   with a second token doing the same job. -->
              <li v-if="githubTokenRequired || overridingGitHubToken">
                Create a fine-grained token restricted to this repository and grant it
                <strong>Contents: Read-only</strong>.
              </li>
              <li>Paste the repository's GitHub URL or enter <code>owner/repository</code>.</li>
              <li>Choose the branch, tag, or commit to analyze.</li>
            </ol>
            <p class="new-project__github-pat-guide-security">
              The API seals the token and never sends it to the runner.
              <a
                v-if="githubTokenRequired || overridingGitHubToken"
                href="https://docs.github.com/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens"
                target="_blank"
                rel="noreferrer"
                >Create a fine-grained token on GitHub.</a
              >
            </p>
          </aside>
          <TextField
            v-model="form.repoValue"
            label="GitHub repository"
            placeholder="owner/repository"
            required
            hint="Enter owner/repository or paste its github.com URL."
          />
          <TextField
            v-model="form.githubRef"
            label="Branch, tag, or commit"
            placeholder="main"
            required
            hint="The API resolves this to an immutable commit before the run is queued."
          />
          <!--
            Three states, and the difference between them is which token a
            run will clone with — so the screen says which one is in force
            rather than leaving the operator to infer it from an empty field.
          -->
          <InlineNotice
            v-if="tenantGitHubTokenReady && !githubTokenFieldShown"
            tone="neutral"
            class="new-project__github-pat-inherited"
          >
            <span v-if="clearingGitHubToken">
              Saving drops this project's own token. Its runs will use your account's token<template
                v-if="tenantGitHubToken?.verified_login"
              >
                (<code>{{ tenantGitHubToken.verified_login }}</code
                >)</template
              >, which has to cover this repository.
              <button type="button" class="new-project__github-pat-override" @click="keepProjectGitHubToken">
                Keep this project's own token
              </button>
            </span>
            <span v-else>
              Using your account's GitHub token<template v-if="tenantGitHubToken?.verified_login">
                (<code>{{ tenantGitHubToken.verified_login }}</code
                >)</template
              >, configured in <RouterLink to="/settings/integrations">Settings → Integrations</RouterLink>.
              It has to cover this repository.
              <button
                type="button"
                class="new-project__github-pat-override"
                @click="startOverridingGitHubToken"
              >
                Use a different token for this project
              </button>
            </span>
          </InlineNotice>

          <template v-if="githubTokenFieldShown">
            <TextField
              v-model="form.githubPatToken"
              label="Fine-grained personal access token"
              type="password"
              autocomplete="new-password"
              :required="githubTokenRequired"
              :hint="
                projectHasOwnGitHubToken
                  ? 'This project has its own token, which overrides your account token. Leave blank to keep it, or enter a replacement.'
                  : githubTokenRequired
                    ? 'Stored sealed; never shown again once saved. Add one in Settings → Integrations instead to share it across every project.'
                    : 'Overrides your account token for this project only. Leave blank to go back to the account token.'
              "
            />
            <!--
              Two ways back to the account token, and they are not the same
              action. Closing an override that was never saved discards a
              typed token; giving up a stored one asks the API to delete it.
              Only the second is offered when there is an account token to
              land on — dropping the override with nothing to inherit would
              leave the project unable to read its own repository.
            -->
            <p
              v-if="overridingGitHubToken && !projectHasOwnGitHubToken"
              class="new-project__github-pat-revert"
            >
              <button
                type="button"
                class="new-project__github-pat-override"
                @click="stopOverridingGitHubToken"
              >
                Use the account token instead
              </button>
            </p>
            <p
              v-else-if="projectHasOwnGitHubToken && tenantGitHubTokenReady"
              class="new-project__github-pat-revert"
            >
              <button type="button" class="new-project__github-pat-override" @click="useTenantGitHubToken">
                Use your account's token instead
              </button>
            </p>
          </template>
        </div>
      </div>

      <div class="new-project__separator" />

      <TextField
        v-model="form.baseUrl"
        label="Base URL"
        type="url"
        placeholder="http://target-web:7101"
        required
        :hint="baseUrlHint"
      />
      <TextField
        v-model="form.apiBaseUrl"
        label="API base URL"
        type="url"
        placeholder="https://api.example.com"
        hint="Only if this product's HTTP API is served from a different host than the base URL. Leave blank when they share an origin. A single-page app answers unknown paths with its HTML shell instead of a 404, so an API on another host is not reported as unreachable — it is silently never tested."
      />
      <SelectField
        v-model="form.targetEnvironment"
        label="Target environment"
        :options="targetEnvironmentOptions"
        hint="Production targets require the deployed API's operator destination policy."
      />
      <!-- AC2 — inline refusal, before submission, naming the matched rule
            and a sample target for non-production targets. -->
      <InlineNotice v-if="hostnameRefusal" tone="danger" role="alert">
        {{ hostnameRefusal.message }}
      </InlineNotice>
      <!-- Choosing production is legitimate, but it changes what a run can
            produce, and that was previously only discoverable from the report
            — after the run had already spent its budget. The hint above says
            the API enforces a destination policy; it does not say what the
            testing phase will and will not exercise. Say it here, where the
            choice is made.

            Which of the two it says depends on the authorization below, and
            that dependency is the whole point. This notice used to be gated on
            `targetEnvironment === 'production'` alone, so it promised
            read-only to an operator who was about to authorize the opposite:
            `dispatch.targetEnvVars` sets TARGET_NON_DESTRUCTIVE_ONLY=false the
            moment `production_authorization` is set, and http-capture.ts then
            admits POST, PATCH and DELETE. The copy predated that change and
            survived it, leaving the UI stating the reverse of what the run
            would do — in the direction that reassures rather than warns. -->
      <InlineNotice
        v-if="form.targetEnvironment === 'production' && !form.productionAuthorized"
        tone="neutral"
      >
        Production targets are tested read-only unless you authorize writes below. Only non-destructive
        requests run — no writes, form submissions, payments or emails — so capabilities that need a state
        change come back marked not tested rather than scored, and coverage will be partial. Point this
        project at a non-production deployment to exercise everything.
      </InlineNotice>
      <InlineNotice v-if="form.targetEnvironment === 'production' && form.productionAuthorized" tone="warn">
        This run will write to production. Authorizing a production target permits POST, PATCH and DELETE
        against it, so the run may create, modify and delete real records, submit real forms, and trigger real
        payments and emails on live infrastructure. Coverage is complete because nothing is held back.
      </InlineNotice>

      <div class="new-project__separator" />

      <!-- AC3 — masked, and a stored password is never re-displayed. -->
      <fieldset class="new-project__credentials">
        <legend class="new-project__credentials-legend">Test credentials (optional)</legend>
        <InlineNotice v-if="storedCredentialsUnreadable" tone="warn">
          Saved credentials could not be loaded. Re-enter them to change them.
        </InlineNotice>
        <SelectField
          v-model="form.credentialLoginMethod"
          label="How this product signs a test account in"
          :options="LOGIN_METHOD_OPTIONS"
          hint="Products with no password — magic link or passkey only — cannot be reached with a username and password. Choosing the wrong one here fails the run at provisioning rather than testing anonymously."
        />
        <template v-if="form.credentialLoginMethod === 'self_provisioned'">
          <InlineNotice tone="neutral">
            This product has no accounts: its client generates an identity — typically a keypair — and that
            identity is the account. The run loads the app and carries the identity it creates through every
            batch. Where the identity is created by a first-run screen rather than on load, the run completes
            that screen itself. There is nothing to paste here.
            <br />
            Its API is reachable only through the app itself, because only the app can sign a request with the
            key it holds. Capabilities on a separate API host are reported as untested rather than scored.
          </InlineNotice>
          <TextField
            v-model="form.credentialIdentityKeys"
            label="Identity storage key (optional)"
            autocomplete="off"
            placeholder="example-app.identity.*"
            hint="The localStorage key the app writes its identity under, comma-separated if there are several. End one with * to match by prefix, for a client that puts the identity's own name in the key. Without any of them the run can only confirm the app stored something — a theme preference passes that check just as well as a keypair."
          />
          <TextField
            v-model="form.credentialOnboardingPath"
            label="Onboarding path (optional)"
            autocomplete="off"
            placeholder="/"
            hint="Where the app's first-run flow begins. Leave blank for the app's root, which is where most products start it."
          />
        </template>
        <template v-else-if="form.credentialLoginMethod === 'magic_link'">
          <div class="new-project__agentdraft-guide" aria-labelledby="agentdraft-guide-title">
            <div class="new-project__agentdraft-header">
              <AgentDraftLogo size="md" />
              <span class="new-project__agentdraft-badge">Tenant integration</span>
            </div>

            <p id="agentdraft-guide-title" class="new-project__agentdraft-desc">
              Discernive reads the sign-in link your product emails through
              <a
                href="https://agentdraft.io/docs#mailbox"
                target="_blank"
                rel="noreferrer"
                class="new-project__agentdraft-link"
                >AgentDraft's Mailbox API</a
              >. The account is configured once for your whole tenant — you do not set it per project.
            </p>

            <!--
                Each message is one <span>: InlineNotice is a flex container,
                so unwrapped text nodes and links become separate columns.
              -->
            <InlineNotice v-if="agentDraftReady" tone="success">
              <span>
                Connected as <code>{{ agentDraft?.inbox_address }}</code
                >. Register this address as the test account in this product, and every run in this tenant
                will use it.
                <RouterLink :to="{ name: 'settings-integrations' }" class="new-project__agentdraft-link"
                  >Manage integration</RouterLink
                >.
              </span>
            </InlineNotice>

            <InlineNotice v-else tone="warn">
              <span>
                No AgentDraft account is connected for this tenant, so a run cannot complete an emailed
                sign-in. You can still save this project — connect the account before its first run.
                <RouterLink :to="{ name: 'settings-integrations' }" class="new-project__agentdraft-link"
                  >Connect AgentDraft</RouterLink
                >.
              </span>
            </InlineNotice>
          </div>

          <TextField
            v-model="form.credentialRequestPath"
            label="Link request path (optional)"
            autocomplete="off"
            placeholder="/auth/request-link"
            hint="Relative to the API base URL. Leave blank for the default."
          />
          <TextField
            v-model="form.credentialVerifyPath"
            label="Link verification path (optional)"
            autocomplete="off"
            placeholder="/auth/verify"
            hint="Relative to the API base URL. Leave blank for the default."
          />
          <TextField
            v-model="form.credentialTokenParam"
            label="Link token parameter (optional)"
            autocomplete="off"
            placeholder="token"
            hint="Query parameter name carrying the authentication token in the magic link (defaults to token or code)."
          />
        </template>
        <template v-else>
          <TextField v-model="form.credentialUsername" label="Test account username" autocomplete="off" />
          <TextField
            v-model="form.credentialPassword"
            label="Test account password"
            type="password"
            autocomplete="new-password"
            :hint="
              hasStoredPassword
                ? 'Saved. Leave blank to keep it.'
                : 'Stored sealed; never shown again once saved.'
            "
          />
        </template>
      </fieldset>

      <div class="new-project__separator" />

      <AppCheckbox
        v-if="form.targetEnvironment === 'non_production'"
        v-model="form.attested"
        label="I attest this target is a non-production environment"
        hint="The platform only tests non-production environments. It refuses to run against a target that looks like production."
        required
      />
      <AppCheckbox
        v-else
        v-model="form.productionAuthorized"
        label="I am authorized to test this production target"
        hint="The API will reject private, cluster, metadata, or unauthorized production targets."
        required
      />

      <div class="new-project__separator" />

      <!-- AC5 — Quick / Standard preset cards, exactly one selected. -->
      <div class="new-project__scope">
        <h2 class="new-project__scope-title">Scope preset</h2>
        <div class="new-project__presets" role="radiogroup" aria-label="Scope preset">
          <AppCard
            v-for="preset in SCOPE_PRESETS"
            :key="preset.name"
            interactive
            role="radio"
            :aria-checked="form.scopePreset === preset.name"
            tabindex="0"
            :aria-labelledby="`scope-preset-${preset.name}-name`"
            :aria-describedby="`scope-preset-${preset.name}-description`"
            class="new-project__preset"
            :class="{ 'new-project__preset--selected': form.scopePreset === preset.name }"
            @click="selectPreset(preset.name)"
            @keydown.enter.prevent="selectPreset(preset.name)"
            @keydown.space.prevent="selectPreset(preset.name)"
          >
            <!-- Named by its title, described by its blurb. Without these the
                 radio's accessible name is computed from its whole subtree, so
                 a screen reader announced the entire description and stat list
                 and never said the one word that distinguishes the two options:
                 "Quick" or "Standard". -->
            <template #header>
              <span :id="`scope-preset-${preset.name}-name`" class="new-project__preset-name">{{
                preset.label
              }}</span>
              <span
                v-if="form.scopePreset === preset.name"
                class="new-project__preset-check"
                aria-hidden="true"
                >✓ Selected</span
              >
            </template>
            <p :id="`scope-preset-${preset.name}-description`" class="new-project__preset-description">
              {{ preset.description }}
            </p>
            <dl class="new-project__preset-stats">
              <div class="new-project__preset-stat">
                <dt>Budget ceiling</dt>
                <dd>${{ preset.maxBudgetUsd.toFixed(2) }}</dd>
              </div>
              <div class="new-project__preset-stat">
                <dt>Max turns</dt>
                <dd>{{ preset.maxTurns }}</dd>
              </div>
              <div class="new-project__preset-stat">
                <dt>Timebox</dt>
                <dd>{{ preset.timeboxMinutes }} min</dd>
              </div>
            </dl>
          </AppCard>
        </div>
      </div>

      <div class="new-project__actions">
        <AppButton variant="ghost" type="button" :to="{ name: 'dashboard' }">Cancel</AppButton>
        <AppButton type="submit" variant="primary" :disabled="!canSubmit" :loading="submitting">
          {{ isEditMode ? 'Save project' : 'Create project' }}
        </AppButton>
      </div>
    </form>
  </section>
</template>

<style scoped>
.new-project {
  max-width: 40rem;
  margin: 0 auto;
  padding: var(--space-8) var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}

.new-project__header {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.new-project__title {
  font-size: var(--text-xl);
  font-weight: var(--weight-bold);
  color: var(--color-text);
}

.new-project__subtitle {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  line-height: var(--leading-normal);
}

.new-project__loading {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

/* AC6 — a single column of design-system TextFields with hairline
 * separators, no color outside the tokens. */
.new-project__form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.new-project__separator {
  border-top: var(--border-hairline);
}

.new-project__repo {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.new-project__github-app {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3);
  border: var(--border-hairline);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
}

.new-project__github-pat-guide {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding-left: var(--space-3);
  border-left: 2px solid var(--color-accent);
  color: var(--color-text-muted);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
}

.new-project__github-pat-guide-title {
  color: var(--color-text);
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
}

.new-project__github-pat-guide-steps {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding-left: var(--space-4);
}

.new-project__github-pat-guide code {
  font-family: var(--font-mono);
  font-size: 0.9em;
  color: var(--color-text);
}

.new-project__github-pat-inherited {
  margin-top: var(--space-2);
}

.new-project__github-pat-revert {
  margin: calc(-1 * var(--space-2)) 0 0;
}

/* A link that performs an action rather than navigating, so it is a button
   painted as a link — never an <a href="#">, which would put a dead route in
   the history the moment it is clicked. */
.new-project__github-pat-override {
  background: none;
  border: 0;
  padding: 0;
  font: inherit;
  color: var(--color-accent-hover);
  text-decoration: underline;
  cursor: pointer;
}

.new-project__github-pat-override:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}

.new-project__github-pat-guide-security {
  color: var(--color-text-muted);
}

.new-project__github-pat-guide a {
  color: var(--color-accent);
  font-weight: var(--weight-medium);
}

.new-project__github-sync {
  display: flex;
  align-items: end;
  gap: var(--space-2);
}

.new-project__github-sync > :first-child {
  flex: 1;
}

.new-project__credentials {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: 0;
  border: none;
  margin: 0;
}

.new-project__credentials-legend {
  padding: 0;
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
}

.new-project__agentdraft-guide {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border: var(--border-hairline);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  border-left: 3px solid var(--color-accent);
}

.new-project__agentdraft-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.new-project__agentdraft-badge {
  display: inline-flex;
  align-items: center;
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--color-accent-wash);
  color: var(--color-accent);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  letter-spacing: 0.02em;
}

.new-project__agentdraft-desc {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text-muted);
}

.new-project__agentdraft-link {
  color: var(--color-accent);
  font-weight: var(--weight-medium);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.new-project__agentdraft-steps {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.new-project__agentdraft-steps-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.new-project__agentdraft-steps-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding-left: var(--space-4);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text-muted);
}

.new-project__agentdraft-steps-list code {
  font-family: var(--font-mono);
  font-size: 0.9em;
  color: var(--color-text);
  background: var(--color-surface);
  padding: 0.1em 0.3em;
  border-radius: var(--radius-sm);
  border: var(--border-hairline);
}

.new-project__agentdraft-docs-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding-top: var(--space-2);
  border-top: var(--border-hairline);
  font-size: var(--text-xs);
  color: var(--color-text-faint);
}

.new-project__agentdraft-docs-label {
  font-weight: var(--weight-medium);
  color: var(--color-text-muted);
}

.new-project__agentdraft-doc-link {
  color: var(--color-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.new-project__agentdraft-dot {
  color: var(--color-text-faint);
}

.new-project__scope {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.new-project__scope-title {
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
}

.new-project__presets {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.new-project__preset {
  min-width: 0;
}

.new-project__preset--selected {
  border-color: var(--color-accent);
  box-shadow: var(--focus-ring-inset);
}

.new-project__preset-name {
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.new-project__preset-check {
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  color: var(--color-accent);
}

.new-project__preset-description {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  line-height: var(--leading-normal);
}

.new-project__preset-stats {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: var(--space-3);
  margin-top: var(--space-3);
}

.new-project__preset-stat {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.new-project__preset-stat dt {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.new-project__preset-stat dd {
  margin: 0;
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
  overflow-wrap: anywhere;
}

.new-project__actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-3);
  padding-top: var(--space-2);
}

.new-project__delegate-guide {
  background: var(--color-surface);
  border: var(--border-hairline);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
}

.new-project__delegate-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  cursor: pointer;
  background: var(--color-surface);
  user-select: none;
  list-style: none;
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
  transition: background-color var(--duration-fast) var(--ease-standard);
}

.new-project__delegate-summary::-webkit-details-marker {
  display: none;
}

.new-project__delegate-summary:hover {
  background: var(--color-surface-sunken);
}

.new-project__delegate-summary:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring-inset);
}

.new-project__delegate-summary-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.new-project__delegate-chevron {
  transition: transform var(--duration-fast) var(--ease-standard);
  color: var(--color-text-muted);
}

.new-project__delegate-guide[open] .new-project__delegate-chevron {
  transform: rotate(90deg);
}

.new-project__delegate-content {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-4);
  border-top: var(--border-hairline);
  background: var(--color-surface-sunken);
  font-size: var(--text-sm);
  color: var(--color-text);
  line-height: var(--leading-normal);
}

.new-project__delegate-intro {
  color: var(--color-text-muted);
  font-size: var(--text-sm);
  margin: 0;
}

.new-project__delegate-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.new-project__delegate-section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.new-project__delegate-heading {
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
  margin: 0;
}

.new-project__delegate-desc {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.new-project__token-wrap {
  display: flex;
  align-items: center;
}

.new-project__delegate-code {
  margin: 0;
  padding: var(--space-3);
  background: var(--color-surface);
  border: var(--border-hairline);
  border-radius: var(--radius-md);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-text);
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.new-project__delegate-table {
  display: flex;
  flex-direction: column;
  border: var(--border-hairline);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  overflow: hidden;
}

.new-project__delegate-table-row {
  display: grid;
  grid-template-columns: 14rem 1fr;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-bottom: var(--border-hairline);
  font-size: var(--text-xs);
}

.new-project__delegate-table-row:last-child {
  border-bottom: none;
}

.new-project__delegate-table-row code {
  font-family: var(--font-mono);
  font-weight: var(--weight-semibold);
  color: var(--color-accent);
}

.new-project__delegate-copy-btn {
  height: 1.75rem;
  padding: 0 var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--color-surface);
  border: 1px solid var(--color-border-strong);
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  transition:
    background-color var(--duration-fast) var(--ease-standard),
    border-color var(--duration-fast) var(--ease-standard),
    color var(--duration-fast) var(--ease-standard);
}

.new-project__delegate-copy-btn:hover {
  background: var(--color-surface-sunken);
  color: var(--color-text);
  border-color: var(--color-accent);
}

.new-project__delegate-copy-btn:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

/* AC6 — at narrow widths (390px) nothing clips: actions wrap instead of
 * overflowing, preset stats stack instead of squeezing three columns. */
@media (max-width: 480px) {
  .new-project {
    padding: var(--space-6) var(--space-4);
  }

  .new-project__preset-stats {
    grid-template-columns: 1fr;
  }

  .new-project__actions {
    flex-wrap: wrap;
    justify-content: stretch;
  }

  .new-project__actions > * {
    flex: 1 1 auto;
  }

  .new-project__github-sync {
    flex-direction: column;
    align-items: stretch;
  }

  .new-project__delegate-table-row {
    grid-template-columns: 1fr;
    gap: var(--space-1);
  }
}
</style>
