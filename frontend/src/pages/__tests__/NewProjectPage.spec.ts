import { DOMWrapper, mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { useSessionStore } from '../../stores/session'
import NewProjectPage from '../NewProjectPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function mountAt(path: string) {
  const session = useSessionStore()
  session.setSession('token', { id: 'u1', email: 'operator@example.com' })

  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push(path)
  await router.isReady()
  const wrapper = mount(NewProjectPage, { global: { plugins: [router] } })
  await flushPromises()
  return { wrapper, router }
}

// Looks up a TextField/SelectField's <input>/<select> by its rendered
// <label> text, rather than a brittle DOM-order index — resilient to the
// form growing/reordering fields.
function fieldByLabel(
  wrapper: VueWrapper,
  labelText: string,
): DOMWrapper<HTMLInputElement | HTMLSelectElement> {
  const labels = wrapper.findAll('.text-field__label, .select-field__label')
  const label = labels.find((l) => l.text().replace(/\s*\*$/, '') === labelText)
  if (!label) throw new Error(`no field labeled "${labelText}" found`)
  const container = label.element.closest('.text-field, .select-field')!
  const el = container.querySelector('input, select') as HTMLInputElement | HTMLSelectElement
  return new DOMWrapper(el)
}

function existingProject(overrides: Record<string, unknown> = {}) {
  return {
    project_id: 'proj-1',
    name: 'Acme web',
    repo: { kind: 'url', value: 'https://github.com/acme/web.git' },
    base_url: 'http://target-web:7101',
    has_credentials: true,
    non_production_attestation: true,
    scope_preset: 'standard',
    max_budget_usd: 8,
    max_turns: 400,
    timebox_minutes: 90,
    ...overrides,
  }
}

/**
 * Selecting the GitHub-token repo kind makes this form read the account's
 * own GitHub token, so tests that touch that kind can no longer index
 * fetch calls positionally. These two helpers keep the assertion on the
 * request the test is actually about.
 */
function requestsTo(fetchMock: ReturnType<typeof vi.spyOn>, path: string): [string, RequestInit][] {
  const calls = fetchMock.mock.calls as unknown as [string, RequestInit][]
  return calls.filter(([input]) => String(input).includes(path))
}

function lastRequestTo(fetchMock: ReturnType<typeof vi.spyOn>, path: string): [string, RequestInit] {
  const calls = requestsTo(fetchMock, path)
  if (calls.length === 0) throw new Error(`no request was made to ${path}`)
  return calls[calls.length - 1]!
}

/** The account-wide GitHub token as GET /integrations/github-pat reports it. */
function githubTokenResponse(hasToken: boolean, login = 'octocat') {
  return hasToken
    ? { configured: true, has_token: true, verified_login: login }
    : { configured: false, has_token: false }
}

/**
 * Answers /integrations/github-pat with `tenantToken`, and every other
 * request with `projectReplies` in order. Written this way rather than as a
 * positional chain so a test states which endpoint it is stubbing.
 */
function mockProjectApi(tenantToken: boolean, ...projectReplies: [number, unknown][]) {
  const queue = [...projectReplies]
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    if (String(input).includes('/integrations/github-pat')) {
      return jsonResponse(200, githubTokenResponse(tenantToken))
    }
    const reply = queue.length > 1 ? queue.shift()! : (queue[0] ?? [200, existingProject()])
    return jsonResponse(reply[0], reply[1])
  })
}

async function fillRequiredFields(wrapper: VueWrapper) {
  await fieldByLabel(wrapper, 'Project name').setValue('acme-web')
  await fieldByLabel(wrapper, 'Repo URL').setValue('https://github.com/acme/web.git')
  await fieldByLabel(wrapper, 'Base URL').setValue('http://target-web:7101')
}

describe('NewProjectPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  // --- AC1 -------------------------------------------------------------
  it('disables submit until the attestation checkbox is ticked, with helper text about non-production only — AC1', async () => {
    const { wrapper } = await mountAt('/projects/new')

    expect(wrapper.text()).toContain('The platform only tests non-production environments')

    const submit = wrapper.find('button[type="submit"]')
    expect(submit.attributes('disabled')).toBeDefined()

    await fillRequiredFields(wrapper)
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined()

    await wrapper.find('.app-checkbox__input').setValue(true)
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeUndefined()
  })

  // --- AC2 ---------------------------------------------------------------
  it('shows an inline refusal naming the matched rule and a sample target before submission — AC2', async () => {
    const { wrapper } = await mountAt('/projects/new')

    const baseUrl = fieldByLabel(wrapper, 'Base URL')
    await baseUrl.setValue('https://app.acme.com')

    const notice = wrapper.find('.inline-notice--danger')
    expect(notice.exists()).toBe(true)
    expect(notice.text()).toContain('known_saas_production_domain')
    expect(notice.text()).toContain('target-web')

    // Refusal blocks submission even if everything else is filled in.
    await fieldByLabel(wrapper, 'Project name').setValue('acme-web')
    await fieldByLabel(wrapper, 'Repo URL').setValue('https://github.com/acme/web.git')
    await wrapper.find('.app-checkbox__input').setValue(true)
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined()

    // Fixing the URL to a sample target clears the refusal.
    await baseUrl.setValue('http://target-web:7101')
    expect(wrapper.find('.inline-notice--danger').exists()).toBe(false)
  })

  it('allows an explicitly acknowledged production target to reach the server policy gate', async () => {
    const { wrapper } = await mountAt('/projects/new')

    await fieldByLabel(wrapper, 'Target environment').setValue('production')
    await fieldByLabel(wrapper, 'Base URL').setValue('https://app.acme.com')
    await fieldByLabel(wrapper, 'Project name').setValue('acme-web')
    await fieldByLabel(wrapper, 'Repo URL').setValue('https://github.com/acme/web.git')

    expect(wrapper.find('.inline-notice--danger').exists()).toBe(false)
    await wrapper.find('.app-checkbox__input').setValue(true)
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeUndefined()
  })

  // The attestation checkbox swaps with the target environment, so the Base
  // URL hint directly above it has to swap too. Leaving it fixed at
  // "non-production" told an operator who had deliberately chosen a production
  // target that the field meant the opposite of what they had just selected.
  it('describes the Base URL as production once a production target is selected', async () => {
    const { wrapper } = await mountAt('/projects/new')

    expect(wrapper.text()).toContain('The deployed, non-production URL this run will test against')

    await fieldByLabel(wrapper, 'Target environment').setValue('production')

    expect(wrapper.text()).not.toContain('The deployed, non-production URL this run will test against')
    expect(wrapper.text()).toContain('The deployed production URL this run will test against')
  })

  // A production target is graded, but only over what a read-only session can
  // reach. The operator used to learn the shape of that from the report, after
  // the budget was spent: eight consecutive runs on one project came back
  // scored 0 with 0 coverage. Production is testable now, so the warning is no
  // longer "this cannot be graded" — it is "expect partial coverage, and the
  // gaps are ours, not your product's".
  it('explains the read-only restriction on a production target, at the point the target is chosen', async () => {
    const { wrapper } = await mountAt('/projects/new')

    expect(wrapper.text()).not.toContain('Production targets are tested read-only')

    await fieldByLabel(wrapper, 'Target environment').setValue('production')

    const text = wrapper.text()
    expect(text).toContain('Production targets are tested read-only')
    // The two consequences an operator is deciding between. Losing either one
    // puts them back where they started: a completed run whose coverage they
    // cannot account for until the report.
    expect(text).toContain('not tested')
    expect(text).toContain('coverage will be partial')

    // It is guidance, not a refusal — an authorized production run is still a
    // supported thing to do, and this must not block it.
    await fieldByLabel(wrapper, 'Base URL').setValue('https://app.acme.com')
    await fieldByLabel(wrapper, 'Project name').setValue('acme-web')
    await fieldByLabel(wrapper, 'Repo URL').setValue('https://github.com/acme/web.git')
    await wrapper.find('.app-checkbox__input').setValue(true)
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeUndefined()

    // And authorizing writes replaces the promise with its opposite. This
    // assertion is the defect: the read-only copy was gated on the target
    // environment alone, so it survived the tick that flips
    // TARGET_NON_DESTRUCTIVE_ONLY to false in dispatch.targetEnvVars — telling
    // an operator nothing would be written at the instant they authorized
    // POST, PATCH and DELETE against live infrastructure.
    const authorized = wrapper.text()
    expect(authorized).not.toContain('Production targets are tested read-only')
    expect(authorized).toContain('This run will write to production')
    expect(authorized).toContain('create, modify and delete real records')

    // And it goes away again when the operator switches back.
    await fieldByLabel(wrapper, 'Target environment').setValue('non_production')
    expect(wrapper.text()).not.toContain('Production targets are tested read-only')
  })

  // --- AC3 -----------------------------------------------------------------
  it('masks the credentials field and, for an existing project, never populates the stored password — AC3', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        200,
        existingProject({
          credentials_summary: { login_method: 'password', username: 'qa@acme.test', has_password: true },
        }),
      ),
    )
    const { wrapper } = await mountAt('/projects/proj-1/edit')

    const password = wrapper.find('input[type="password"]')
    expect(password.exists()).toBe(true)
    // Always blank — the API response never carries the stored value.
    expect((password.element as HTMLInputElement).value).toBe('')
    expect(wrapper.text()).toContain('Saved. Leave blank to keep it.')
  })

  it('renders a masked (type=password) credentials field for a new project — AC3', async () => {
    const { wrapper } = await mountAt('/projects/new')
    const password = wrapper.find('input[type="password"]')
    expect(password.exists()).toBe(true)
    expect(password.attributes('type')).toBe('password')
  })

  // --- GitHub App private source --------------------------------------------
  it('syncs a GitHub App installation and submits an immutable repository selection', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(200, {
          installation_id: '123',
          account_login: 'acme',
          repositories: [
            { repository_id: 99, full_name: 'acme/private', default_branch: 'main', private: true },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse(201, existingProject({ has_credentials: false })))
    const { wrapper } = await mountAt('/projects/new')

    await fieldByLabel(wrapper, 'Repo source').setValue('github_app')
    expect(wrapper.text()).toContain('GitHub App')
    await fieldByLabel(wrapper, 'GitHub App installation ID').setValue('123')
    await wrapper.find('.new-project__github-sync button').trigger('click')
    await flushPromises()
    await fieldByLabel(wrapper, 'Repository').setValue('123:99')
    await fieldByLabel(wrapper, 'Branch, tag, or commit').setValue('main')
    await fieldByLabel(wrapper, 'Project name').setValue('acme-private')
    await fieldByLabel(wrapper, 'Base URL').setValue('http://target-web:7101')
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(fetchMock.mock.calls[0]![0]).toContain('/github/installations/123/sync')
    const create = fetchMock.mock.calls[1]![1] as RequestInit
    const body = JSON.parse(create.body as string)
    expect(body.repo.github_app).toEqual({
      installation_id: '123',
      repository_id: 99,
      full_name: 'acme/private',
      ref: 'main',
    })
  })

  it('normalizes a pasted GitHub URL, submits a fine-grained token once, and never renders it after saving', async () => {
    const token = 'github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789'
    const fetchMock = mockProjectApi(false, [201, existingProject({ has_credentials: false })])
    const { wrapper } = await mountAt('/projects/new')

    await fieldByLabel(wrapper, 'Repo source').setValue('github_pat')
    await fieldByLabel(wrapper, 'GitHub repository').setValue('https://github.com/acme/private.git')
    await fieldByLabel(wrapper, 'Branch, tag, or commit').setValue('main')
    const patField = fieldByLabel(wrapper, 'Fine-grained personal access token')
    expect(patField.attributes('type')).toBe('password')
    await patField.setValue(token)
    await fieldByLabel(wrapper, 'Project name').setValue('acme-private')
    await fieldByLabel(wrapper, 'Base URL').setValue('http://target-web:7101')
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const [, create] = lastRequestTo(fetchMock, '/projects')
    expect(JSON.parse(create.body as string).repo.github_pat).toEqual({
      full_name: 'acme/private',
      ref: 'main',
      token,
    })
    expect((patField.element as HTMLInputElement).value).toBe('')
  })

  it('keeps a stored fine-grained token when editing without a replacement', async () => {
    const fetchMock = mockProjectApi(
      false,
      [
        200,
        existingProject({
          repo: { kind: 'github_pat', value: 'acme/private', github_ref: 'main', has_github_pat: true },
        }),
      ],
      [200, existingProject()],
    )
    const { wrapper } = await mountAt('/projects/proj-1/edit')

    const patField = fieldByLabel(wrapper, 'Fine-grained personal access token')
    expect(patField.attributes('type')).toBe('password')
    expect((patField.element as HTMLInputElement).value).toBe('')
    expect(wrapper.text()).toContain('This project has its own token')
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const [, patch] = lastRequestTo(fetchMock, '/projects/proj-1')
    expect(JSON.parse(patch.body as string).repo.github_pat).toEqual({
      full_name: 'acme/private',
      ref: 'main',
    })
  })

  // --- the account-wide GitHub token ---------------------------------------

  /**
   * The complaint this answers: a token configured once in Settings should
   * not be asked for again by every project. The field is not merely
   * optional — it is gone, replaced by a statement of which token will be
   * used, because an empty required-looking box next to "Connected" is how
   * an operator ends up pasting the same secret a second time.
   */
  it('does not ask for a token when the account already has one, and says which one it will use', async () => {
    mockProjectApi(true)
    const { wrapper } = await mountAt('/projects/new')

    await fieldByLabel(wrapper, 'Repo source').setValue('github_pat')
    await flushPromises()

    expect(wrapper.text()).toContain("Using your account's GitHub token")
    expect(wrapper.text()).toContain('octocat')
    expect(() => fieldByLabel(wrapper, 'Fine-grained personal access token')).toThrow()
    // Nor does the guide still open with "create a token": telling someone
    // whose account token already covers this repository to make another one
    // is how they end up with two tokens doing the same job.
    expect(wrapper.text()).not.toContain('Create a fine-grained token restricted to this repository')
  })

  it('creates a project with no token of its own when the account has one', async () => {
    const fetchMock = mockProjectApi(true, [201, existingProject({ has_credentials: false })])
    const { wrapper } = await mountAt('/projects/new')

    await fieldByLabel(wrapper, 'Repo source').setValue('github_pat')
    await flushPromises()
    await fieldByLabel(wrapper, 'GitHub repository').setValue('acme/private')
    await fieldByLabel(wrapper, 'Branch, tag, or commit').setValue('main')
    await fieldByLabel(wrapper, 'Project name').setValue('acme-private')
    await fieldByLabel(wrapper, 'Base URL').setValue('http://target-web:7101')
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const [, create] = lastRequestTo(fetchMock, '/projects')
    expect(JSON.parse(create.body as string).repo.github_pat).toEqual({
      full_name: 'acme/private',
      ref: 'main',
    })
  })

  /**
   * And the way back out. Until this existed the override only opened
   * inward: a project given its own token could replace it but never
   * surrender it, so rotating the account token silently skipped every
   * project that had ever overridden — the one case where a rotation looks
   * complete and is not.
   */
  it("lets a project give up its own token and fall back to the account's", async () => {
    const fetchMock = mockProjectApi(
      true,
      [
        200,
        existingProject({
          repo: { kind: 'github_pat', value: 'acme/private', github_ref: 'main', has_github_pat: true },
        }),
      ],
      [200, existingProject()],
    )
    const { wrapper } = await mountAt('/projects/proj-1/edit')

    expect(wrapper.text()).toContain('This project has its own token')
    const surrender = wrapper.findAll('button').find((b) => b.text() === "Use your account's token instead")!
    expect(surrender).toBeTruthy()
    await surrender.trigger('click')

    // The field goes away because there is nothing left to type into it, and
    // the screen says what saving will do rather than leaving it implied.
    expect(() => fieldByLabel(wrapper, 'Fine-grained personal access token')).toThrow()
    expect(wrapper.text()).toContain("Saving drops this project's own token")
    expect(wrapper.text()).toContain('octocat')

    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const [, patch] = lastRequestTo(fetchMock, '/projects/proj-1')
    expect(JSON.parse(patch.body as string).repo.github_pat).toEqual({
      full_name: 'acme/private',
      ref: 'main',
      clear_token: true,
    })
  })

  /**
   * Nothing is dropped until save, so changing your mind has to leave the
   * request indistinguishable from never having asked — an absent token is
   * what tells the API to leave the stored one alone.
   */
  it('takes the surrender back without ever asking the API to clear anything', async () => {
    const fetchMock = mockProjectApi(
      true,
      [
        200,
        existingProject({
          repo: { kind: 'github_pat', value: 'acme/private', github_ref: 'main', has_github_pat: true },
        }),
      ],
      [200, existingProject()],
    )
    const { wrapper } = await mountAt('/projects/proj-1/edit')

    await wrapper
      .findAll('button')
      .find((b) => b.text() === "Use your account's token instead")!
      .trigger('click')
    await wrapper
      .findAll('button')
      .find((b) => b.text() === "Keep this project's own token")!
      .trigger('click')

    expect(fieldByLabel(wrapper, 'Fine-grained personal access token').exists()).toBe(true)
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const [, patch] = lastRequestTo(fetchMock, '/projects/proj-1')
    expect(JSON.parse(patch.body as string).repo.github_pat).toEqual({
      full_name: 'acme/private',
      ref: 'main',
    })
  })

  /**
   * Surrendering with nothing to inherit would leave the project unable to
   * read its own repository, and the API refuses it. The screen should not
   * offer the button that produces that refusal.
   */
  it('does not offer the account token to a project whose account has none', async () => {
    mockProjectApi(false, [
      200,
      existingProject({
        repo: { kind: 'github_pat', value: 'acme/private', github_ref: 'main', has_github_pat: true },
      }),
    ])
    const { wrapper } = await mountAt('/projects/proj-1/edit')

    expect(fieldByLabel(wrapper, 'Fine-grained personal access token').exists()).toBe(true)
    expect(
      wrapper.findAll('button').find((b) => b.text() === "Use your account's token instead"),
    ).toBeUndefined()
  })

  /** "With an overwrite": the account token is a default, not a ceiling. */
  it('lets a project override the account token, and lets the operator change their mind', async () => {
    const fetchMock = mockProjectApi(true, [201, existingProject({ has_credentials: false })])
    const { wrapper } = await mountAt('/projects/new')

    await fieldByLabel(wrapper, 'Repo source').setValue('github_pat')
    await flushPromises()

    const override = wrapper
      .findAll('button')
      .find((b) => b.text() === 'Use a different token for this project')!
    await override.trigger('click')

    const token = 'github_pat_OVERRIDEOVERRIDEOVERRIDE_0123456789'
    await fieldByLabel(wrapper, 'Fine-grained personal access token').setValue(token)

    // Backing out restores the inherited state and drops what was typed, so
    // a half-entered token cannot be submitted by a later change of mind.
    const revert = wrapper.findAll('button').find((b) => b.text() === 'Use the account token instead')!
    await revert.trigger('click')
    expect(wrapper.text()).toContain("Using your account's GitHub token")

    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Use a different token for this project')!
      .trigger('click')
    await fieldByLabel(wrapper, 'Fine-grained personal access token').setValue(token)

    await fieldByLabel(wrapper, 'GitHub repository').setValue('acme/private')
    await fieldByLabel(wrapper, 'Branch, tag, or commit').setValue('main')
    await fieldByLabel(wrapper, 'Project name').setValue('acme-private')
    await fieldByLabel(wrapper, 'Base URL').setValue('http://target-web:7101')
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const [, create] = lastRequestTo(fetchMock, '/projects')
    expect(JSON.parse(create.body as string).repo.github_pat.token).toBe(token)
  })

  /**
   * Without an account token the demand stands, and submit stays disabled —
   * a project with neither token could never be snapshotted, so accepting it
   * would only move the failure to run time.
   */
  it('still requires a token when the account has none', async () => {
    mockProjectApi(false)
    const { wrapper } = await mountAt('/projects/new')

    await fieldByLabel(wrapper, 'Repo source').setValue('github_pat')
    await flushPromises()
    await fieldByLabel(wrapper, 'GitHub repository').setValue('acme/private')
    await fieldByLabel(wrapper, 'Branch, tag, or commit').setValue('main')
    await fieldByLabel(wrapper, 'Project name').setValue('acme-private')
    await fieldByLabel(wrapper, 'Base URL').setValue('http://target-web:7101')
    await wrapper.find('.app-checkbox__input').setValue(true)

    expect(wrapper.text()).not.toContain("Using your account's GitHub token")
    expect(wrapper.text()).toContain('Create a fine-grained token restricted to this repository')
    const submit = wrapper.findAll('button').find((b) => b.text().includes('Create project'))!
    expect(submit.attributes('disabled')).toBeDefined()

    await fieldByLabel(wrapper, 'Fine-grained personal access token').setValue(
      'github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789',
    )
    expect(submit.attributes('disabled')).toBeUndefined()
  })

  /**
   * A settings endpoint being briefly unavailable must not stop a project
   * from being created. Falling back to asking for a token is the safe
   * direction: a token typed here works whether or not the account has one.
   */
  it('falls back to asking for a token when the account token cannot be read', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes('/integrations/github-pat')) {
        return jsonResponse(503, { error: { message: 'unavailable' } })
      }
      return jsonResponse(200, existingProject())
    })
    const { wrapper } = await mountAt('/projects/new')

    await fieldByLabel(wrapper, 'Repo source').setValue('github_pat')
    await flushPromises()

    expect(wrapper.text()).not.toContain("Using your account's GitHub token")
    expect(fieldByLabel(wrapper, 'Fine-grained personal access token').exists()).toBe(true)
  })

  // --- AC5 -----------------------------------------------------------------
  it('shows Quick and Standard preset cards with budget/turns/timebox, exactly one selected at a time — AC5', async () => {
    const { wrapper } = await mountAt('/projects/new')

    const cards = wrapper.findAll('[role="radio"]')
    expect(cards).toHaveLength(2)

    expect(wrapper.text()).toContain('Quick')
    expect(wrapper.text()).toContain('Standard')
    expect(wrapper.text()).toContain('$6.00')
    expect(wrapper.text()).toContain('120')
    expect(wrapper.text()).toContain('20 min')
    expect(wrapper.text()).toContain('$8.00')
    expect(wrapper.text()).toContain('400')
    expect(wrapper.text()).toContain('90 min')

    // Standard is selected by default — exactly one checked.
    let checked = cards.filter((c) => c.attributes('aria-checked') === 'true')
    expect(checked).toHaveLength(1)
    expect(checked[0]!.text()).toContain('Standard')

    await cards[0]!.trigger('click')
    checked = wrapper.findAll('[role="radio"]').filter((c) => c.attributes('aria-checked') === 'true')
    expect(checked).toHaveLength(1)
    expect(checked[0]!.text()).toContain('Quick')
  })

  // Without an explicit label the radio's accessible name is computed from
  // its whole subtree, so a screen reader announced the description and every
  // stat and never said the one word that tells the two options apart.
  it('names each scope preset by its title, and describes it by its blurb', async () => {
    const { wrapper } = await mountAt('/projects/new')

    const cards = wrapper.findAll('[role="radio"]')
    const names = cards.map((card) => {
      const id = card.attributes('aria-labelledby')
      return wrapper.find(`#${id}`).text()
    })
    expect(names).toEqual(['Quick', 'Standard'])

    for (const card of cards) {
      const describedBy = card.attributes('aria-describedby')
      expect(describedBy).toBeTruthy()
      expect(wrapper.find(`#${describedBy}`).text().length).toBeGreaterThan(0)
    }
  })

  // --- create/edit submission plumbing --------------------------------------
  it('POSTs the attested, non-refused form to /projects and redirects to the dashboard', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, existingProject({ has_credentials: false })))
    const { wrapper, router } = await mountAt('/projects/new')

    await fillRequiredFields(wrapper)
    await wrapper.find('.app-checkbox__input').setValue(true)

    await wrapper.find('form').trigger('submit')
    await flushPromises()
    await flushPromises()

    expect(fetchMock).toHaveBeenCalled()
    const lastCall = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]!
    const init = lastCall[1] as RequestInit
    expect(init.method).toBe('POST')
    const body = JSON.parse(init.body as string)
    expect(body.non_production_attestation).toBe(true)

    expect(body.target_environment).toBe('non_production')
    expect(body.production_authorization).toBe(false)
    expect(body.base_url).toBe('http://target-web:7101')
    // A successful save clears any submit error and navigates away from
    // the form; router navigation timing under jsdom is exercised at the
    // integration level (docker-compose smoke check), not asserted here.
    expect(wrapper.find('.error-banner').exists()).toBe(false)
    await vi.waitFor(() => expect(router.currentRoute.value.name).not.toBe('new-project'))
  })

  it('a double-clicked create POSTs once, not twice', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, existingProject({ has_credentials: false })))
    const { wrapper, router } = await mountAt('/projects/new')

    // Hold the navigation open. This *is* the window the bug lived in: the
    // POST has resolved, the route has not changed yet, and the form is still
    // on screen with its values intact. While the request is in flight the
    // button is genuinely disabled (AppButton treats `loading` as inactive),
    // so this window — and only this window — is where a second click lands.
    // qa-e2e's S10b caught it in CI, where the backend is a container on the
    // same host and answers in single-digit milliseconds; a laptop's window is
    // narrower than the clicks are apart, which is why it passed there.
    vi.spyOn(router, 'push').mockReturnValue(new Promise<void>(() => undefined))

    await fillRequiredFields(wrapper)
    await wrapper.find('.app-checkbox__input').setValue(true)

    await wrapper.find('form').trigger('submit')
    await flushPromises()
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const creates = fetchMock.mock.calls.filter(
      ([url, init]) =>
        (init as RequestInit | undefined)?.method === 'POST' && String(url).includes('/projects'),
    )
    expect(creates).toHaveLength(1)
    // And the control the second click would have hit is still inert.
    expect((wrapper.find('button[type="submit"]').element as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows a load ErrorBanner with retry when an existing project fails to load', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(404, { error: { code: 'not_found', message: 'Project not found.' } }),
    )
    const { wrapper } = await mountAt('/projects/proj-1/edit')

    expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Project not found.')
  })
})

/**
 * Passwordless targets.
 *
 * A product whose only login is an emailed link cannot be reached with a
 * username and password — example-math's backend contains the word `password`
 * zero times outside its tests. Before this the form could not express that,
 * so such a project's whole authenticated surface was unconfigurable.
 */
describe('NewProjectPage — passwordless credentials', () => {
  // The tenant integration state this form now *reads* instead of collecting.
  function agentDraftResponse(overrides: Record<string, unknown> = {}) {
    return {
      configured: true,
      inbox_address: 'agt_example@inbox.agentdraft.io',
      base_url: 'https://api.agentdraft.io',
      has_api_key: true,
      ...overrides,
    }
  }

  it('shows the connected tenant integration instead of asking for the account again', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, agentDraftResponse()))
    const { wrapper } = await mountAt('/projects/new')
    await fieldByLabel(wrapper, 'How this product signs a test account in').setValue('magic_link')
    await flushPromises()

    const guide = wrapper.find('.new-project__agentdraft-guide')
    expect(guide.exists()).toBe(true)
    expect(guide.text()).toContain('Tenant integration')
    expect(guide.text()).toContain('configured once for your whole tenant')
    expect(guide.text()).toContain('agt_example@inbox.agentdraft.io')
    expect(guide.html()).toContain('https://agentdraft.io/docs#mailbox')
    expect(wrapper.find('.agentdraft-logo').exists()).toBe(true)
  })

  /**
   * The whole point of moving this to the tenant: the fields that used to
   * collect the AgentDraft account are gone from the project form. If they came
   * back, an operator would be configuring the same key per project again — and
   * the API would refuse the save (internal/projects validateCredentialNames).
   */
  it('no longer collects the AgentDraft account on the project form', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, agentDraftResponse()))
    const { wrapper } = await mountAt('/projects/new')
    await fieldByLabel(wrapper, 'How this product signs a test account in').setValue('magic_link')
    await flushPromises()

    for (const label of [
      'Test account email (AgentDraft inbox)',
      'AgentDraft API key',
      'AgentDraft API base URL (optional)',
    ]) {
      expect(() => fieldByLabel(wrapper, label)).toThrow()
    }
  })

  it('warns, without blocking the save, when the tenant has no AgentDraft account yet', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, { configured: false, has_api_key: false }),
    )
    const { wrapper } = await mountAt('/projects/new')
    await fieldByLabel(wrapper, 'How this product signs a test account in').setValue('magic_link')
    await flushPromises()

    const guide = wrapper.find('.new-project__agentdraft-guide')
    expect(guide.text()).toContain('No AgentDraft account is connected for this tenant')
    expect(guide.text()).toContain('You can still save this project')
    expect(guide.html()).toContain('/settings/integrations')
  })

  /**
   * A settings endpoint being briefly unavailable must not stop someone
   * creating a project — the panel is advisory context, not a gate.
   */
  it('still renders the form when the integration read fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(500, { error: 'boom' }))
    const { wrapper } = await mountAt('/projects/new')
    await fieldByLabel(wrapper, 'How this product signs a test account in').setValue('magic_link')
    await flushPromises()

    expect(wrapper.find('.new-project__agentdraft-guide').exists()).toBe(true)
    expect(() => fieldByLabel(wrapper, 'Link request path (optional)')).not.toThrow()
  })

  /**
   * The other half of the tenant/project seam. These describe *this product's*
   * login route, which two products under one tenant do not share, so they stay
   * on the project.
   */
  it('submits only the product-specific login shape, never the tenant account', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, existingProject({ has_credentials: false })))
    const { wrapper } = await mountAt('/projects/new')

    await fillRequiredFields(wrapper)
    await fieldByLabel(wrapper, 'How this product signs a test account in').setValue('magic_link')
    await flushPromises()
    await fieldByLabel(wrapper, 'Link request path (optional)').setValue('/auth/magic-request')
    await fieldByLabel(wrapper, 'Link verification path (optional)').setValue('/auth/magic-verify')
    await fieldByLabel(wrapper, 'Link token parameter (optional)').setValue('magic_token')
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const request = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]![1] as RequestInit
    const body = JSON.parse(request.body as string)
    expect(body.credentials).toEqual({
      login_method: 'magic_link',
      login_request_path: '/auth/magic-request',
      login_verify_path: '/auth/magic-verify',
      login_token_param: 'magic_token',
    })
    for (const tenantOwned of ['login_email', 'mailbox_api_key', 'mailbox_base_url']) {
      expect(body.credentials).not.toHaveProperty(tenantOwned)
    }
  })

  /**
   * Every magic-link path is optional. With all of them blank the choice must
   * still be saved — otherwise nothing is sent and the edit form reopens on
   * username and password.
   */
  it('saves the magic-link choice even when every optional path is blank', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, existingProject({ has_credentials: false })))
    const { wrapper } = await mountAt('/projects/new')

    await fillRequiredFields(wrapper)
    await fieldByLabel(wrapper, 'How this product signs a test account in').setValue('magic_link')
    await flushPromises()
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const request = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]![1] as RequestInit
    const body = JSON.parse(request.body as string)
    expect(body.credentials).toEqual({ login_method: 'magic_link' })
  })

  /**
   * Sending both shapes would leave the runner to guess which login the
   * product supports, and guessing wrong means posting a password to an
   * endpoint that does not exist.
   */
  it('never sends username/password alongside the magic-link fields', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, existingProject({ has_credentials: false })))
    const { wrapper } = await mountAt('/projects/new')

    await fillRequiredFields(wrapper)
    // Filled first, then the method is switched — the stale values must not
    // travel with the request.
    await fieldByLabel(wrapper, 'Test account username').setValue('qa')
    await fieldByLabel(wrapper, 'How this product signs a test account in').setValue('magic_link')
    await flushPromises()
    await fieldByLabel(wrapper, 'Link request path (optional)').setValue('/auth/magic-request')
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const request = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]![1] as RequestInit
    const body = JSON.parse(request.body as string)
    expect(body.credentials).not.toHaveProperty('username')
    expect(body.credentials).not.toHaveProperty('password')
  })

  it('still submits username and password when that method is left selected', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, existingProject({ has_credentials: false })))
    const { wrapper } = await mountAt('/projects/new')

    await fillRequiredFields(wrapper)
    await fieldByLabel(wrapper, 'Test account username').setValue('qa')
    await fieldByLabel(wrapper, 'Test account password').setValue('hunter2')
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const request = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]![1] as RequestInit
    const body = JSON.parse(request.body as string)
    expect(body.credentials).toEqual({ username: 'qa', password: 'hunter2' })
  })
})

/**
 * A product with no accounts (ADR 0044). The client generates the identity and
 * the public half of it is the account, so there is no secret to collect — which
 * makes the *presence* of the declaration the entire payload.
 */
describe('NewProjectPage — a product with no login', () => {
  it('offers the method at all', async () => {
    const { wrapper } = await mountAt('/projects/new')
    const options = fieldByLabel(wrapper, 'How this product signs a test account in')
      .findAll('option')
      .map((o) => o.attributes('value'))
    expect(options).toContain('self_provisioned')
  })

  /**
   * The assertion the whole mode rests on. An empty credential bundle is sent
   * as no bundle at all, which the runner reads as anonymous — and anonymous is
   * precisely the state that makes a no-login product's every authenticated
   * call fail as a defect in the product. Declaring "this has no login" has to
   * survive the trip even when the operator fills in nothing else.
   */
  it('submits the declaration even when every optional field is blank', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, existingProject({ has_credentials: false })))
    const { wrapper } = await mountAt('/projects/new')

    await fillRequiredFields(wrapper)
    await fieldByLabel(wrapper, 'How this product signs a test account in').setValue('self_provisioned')
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const request = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]![1] as RequestInit
    const body = JSON.parse(request.body as string)
    expect(body.credentials).toEqual({ login_method: 'self_provisioned' })
  })

  it('carries the identity key and onboarding path when they are given', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, existingProject({ has_credentials: false })))
    const { wrapper } = await mountAt('/projects/new')

    await fillRequiredFields(wrapper)
    await fieldByLabel(wrapper, 'How this product signs a test account in').setValue('self_provisioned')
    await fieldByLabel(wrapper, 'Identity storage key (optional)').setValue('example-app.device.sk')
    await fieldByLabel(wrapper, 'Onboarding path (optional)').setValue('/app')
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const request = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]![1] as RequestInit
    const body = JSON.parse(request.body as string)
    expect(body.credentials).toEqual({
      login_method: 'self_provisioned',
      identity_keys: 'example-app.device.sk',
      onboarding_path: '/app',
    })
  })

  it('never sends a password typed before the method was switched', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, existingProject({ has_credentials: false })))
    const { wrapper } = await mountAt('/projects/new')

    await fillRequiredFields(wrapper)
    await fieldByLabel(wrapper, 'Test account username').setValue('qa')
    await fieldByLabel(wrapper, 'Test account password').setValue('hunter2')
    await fieldByLabel(wrapper, 'How this product signs a test account in').setValue('self_provisioned')
    await wrapper.find('.app-checkbox__input').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const request = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]![1] as RequestInit
    const body = JSON.parse(request.body as string)
    expect(body.credentials).not.toHaveProperty('username')
    expect(body.credentials).not.toHaveProperty('password')
  })

  /**
   * The limit is structural — only the app can sign with the key it holds — so
   * it belongs on screen before the run, not in the report after it.
   */
  it('states that the API is reachable only through the app', async () => {
    const { wrapper } = await mountAt('/projects/new')
    await fieldByLabel(wrapper, 'How this product signs a test account in').setValue('self_provisioned')
    expect(wrapper.text()).toContain('reachable only through the app')
    expect(wrapper.text()).toContain('nothing to paste')
  })
})

describe('NewProjectPage — Agent delegation guide', () => {
  it('renders a collapsible details dropdown with agent markdown instructions and bearer token', async () => {
    const { wrapper } = await mountAt('/projects/new')

    const guide = wrapper.find('.new-project__delegate-guide')
    expect(guide.exists()).toBe(true)
    expect(guide.text()).toContain('Delegate configuration to an AI agent')
    expect(guide.text()).toContain('Active API Bearer Token')
    expect(guide.text()).toContain('Markdown Prompt for Agent')
    expect(guide.text()).toContain('POST')
    expect(guide.text()).toContain('/projects')
    expect(guide.text()).toContain('scope_preset')
  })

  it('displays the active session token in the token box', async () => {
    const { wrapper } = await mountAt('/projects/new')
    expect(wrapper.find('.copyable-code__text').text()).toBe('token')
  })

  it('displays a fallback notice when no active session token exists', async () => {
    const session = useSessionStore()
    session.clearSession()

    const router = createRouter({ history: createMemoryHistory(), routes })
    await router.push('/projects/new')
    await router.isReady()
    const wrapper = mount(NewProjectPage, { global: { plugins: [router] } })
    await flushPromises()

    expect(wrapper.text()).toContain('Sign in to view your current bearer token')
  })

  it('allows clicking copy prompt and copy cURL buttons', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, {
      clipboard: { writeText: writeTextMock },
    })

    const { wrapper } = await mountAt('/projects/new')

    const copyBtns = wrapper.findAll('.new-project__delegate-copy-btn')
    expect(copyBtns.length).toBeGreaterThanOrEqual(2)

    await copyBtns[0]?.trigger('click')
    expect(writeTextMock).toHaveBeenCalled()

    await copyBtns[1]?.trigger('click')
    expect(writeTextMock).toHaveBeenCalledTimes(2)
  })

  it('adapts generated agent prompt and curl for different repo kinds and environment options', async () => {
    const { wrapper } = await mountAt('/projects/new')

    // Local path
    const repoKindSelect = fieldByLabel(wrapper, 'Repo source')
    await repoKindSelect.setValue('local_path')
    await fieldByLabel(wrapper, 'Local path').setValue('/Users/dev/my-repo')
    expect(wrapper.text()).toContain('/Users/dev/my-repo')

    // Production environment
    const envSelect = fieldByLabel(wrapper, 'Target environment')
    await envSelect.setValue('production')
    expect(wrapper.text()).toContain('"target_environment": "production"')
  })
})
