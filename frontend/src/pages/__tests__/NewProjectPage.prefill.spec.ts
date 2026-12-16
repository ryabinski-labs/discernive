import { DOMWrapper, mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { useSessionStore } from '../../stores/session'
import NewProjectPage from '../NewProjectPage.vue'

/**
 * Scenarios from tdd/project-edit-prefill.tdd.yaml: the edit form prefills the
 * saved, non-secret half of a project's credentials from credentials_summary
 * and shows the fields directly instead of behind "Replace credentials".
 */

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function mountEdit() {
  useSessionStore().setSession('token', { id: 'u1', email: 'operator@example.com' })
  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/projects/proj-1/edit')
  await router.isReady()
  const wrapper = mount(NewProjectPage, { global: { plugins: [router] } })
  await flushPromises()
  return wrapper
}

function fieldByLabel(
  wrapper: VueWrapper,
  labelText: string,
): DOMWrapper<HTMLInputElement | HTMLSelectElement> {
  const labels = wrapper.findAll('.text-field__label, .select-field__label')
  const label = labels.find((l) => l.text().replace(/\s*\*$/, '') === labelText)
  if (!label) throw new Error(`no field labeled "${labelText}" found`)
  const container = label.element.closest('.text-field, .select-field')!
  return new DOMWrapper(container.querySelector('input, select') as HTMLInputElement | HTMLSelectElement)
}

const METHOD = 'How this product signs a test account in'

function savedProject(summary?: Record<string, unknown>) {
  return {
    project_id: 'proj-1',
    name: 'Acme web',
    repo: { kind: 'url', value: 'https://github.com/acme/web.git' },
    base_url: 'http://target-web:7101',
    has_credentials: summary !== undefined,
    non_production_attestation: true,
    scope_preset: 'standard',
    max_budget_usd: 8,
    max_turns: 400,
    timebox_minutes: 90,
    ...(summary ? { credentials_summary: summary } : {}),
  }
}

function mockApi(project: unknown) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(200, project))
}

function lastPatchBody(fetchMock: ReturnType<typeof vi.spyOn>) {
  const calls = (fetchMock.mock.calls as unknown as [string, RequestInit][]).filter(
    ([input, init]) => String(input).includes('/projects/proj-1') && init?.method === 'PATCH',
  )
  if (calls.length === 0) throw new Error('no PATCH was made to /projects/proj-1')
  return JSON.parse(calls[calls.length - 1]![1].body as string)
}

async function save(wrapper: VueWrapper) {
  await wrapper.find('.app-checkbox__input').setValue(true)
  await wrapper.find('form').trigger('submit')
  await flushPromises()
}

describe('project edit prefill', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('SC-002-a magic-link project opens with method and paths prefilled', async () => {
    mockApi(
      savedProject({
        login_method: 'magic_link',
        login_request_path: '/auth/request-link',
        has_password: false,
      }),
    )
    const wrapper = await mountEdit()

    expect(fieldByLabel(wrapper, METHOD).element.value).toBe('magic_link')
    expect(fieldByLabel(wrapper, 'Link request path (optional)').element.value).toBe('/auth/request-link')
  })

  it('SC-002-b self-provisioned project opens with identity keys and onboarding path', async () => {
    mockApi(
      savedProject({
        login_method: 'self_provisioned',
        identity_keys: 'app.identity.*',
        onboarding_path: '/start',
        has_password: false,
      }),
    )
    const wrapper = await mountEdit()

    expect(fieldByLabel(wrapper, METHOD).element.value).toBe('self_provisioned')
    expect(fieldByLabel(wrapper, 'Identity storage key (optional)').element.value).toBe('app.identity.*')
    expect(fieldByLabel(wrapper, 'Onboarding path (optional)').element.value).toBe('/start')
  })

  it('SC-002-c password project shows username, an empty masked password, and the keep hint', async () => {
    mockApi(savedProject({ login_method: 'password', username: 'qa@example.com', has_password: true }))
    const wrapper = await mountEdit()

    expect(fieldByLabel(wrapper, 'Test account username').element.value).toBe('qa@example.com')
    const password = fieldByLabel(wrapper, 'Test account password').element as HTMLInputElement
    expect(password.value).toBe('')
    expect(password.type).toBe('password')
    expect(wrapper.text()).toContain('Saved. Leave blank to keep it.')
  })

  it('SC-002-d the Replace gate is gone in edit mode', async () => {
    mockApi(savedProject({ login_method: 'password', username: 'qa@example.com', has_password: true }))
    const wrapper = await mountEdit()

    expect(wrapper.text()).not.toContain('Replace credentials')
    expect(wrapper.text()).not.toContain('Cancel replace')
    expect(() => fieldByLabel(wrapper, METHOD)).not.toThrow()
  })

  it('SC-002-e project without credentials opens with password method and empty fields', async () => {
    mockApi(savedProject())
    const wrapper = await mountEdit()

    expect(fieldByLabel(wrapper, METHOD).element.value).toBe('password')
    expect(fieldByLabel(wrapper, 'Test account username').element.value).toBe('')
    expect(fieldByLabel(wrapper, 'Test account password').element.value).toBe('')
  })

  it('SC-003-b a blank password is not sent when only the username changes', async () => {
    const fetchMock = mockApi(
      savedProject({ login_method: 'password', username: 'a@x.com', has_password: true }),
    )
    const wrapper = await mountEdit()

    await fieldByLabel(wrapper, 'Test account username').setValue('b@x.com')
    await save(wrapper)

    expect(lastPatchBody(fetchMock).credentials).toEqual({ username: 'b@x.com' })
  })

  it('SC-006-a untouched credentials are not sent', async () => {
    const fetchMock = mockApi(
      savedProject({
        login_method: 'magic_link',
        login_request_path: '/auth/request-link',
        has_password: false,
      }),
    )
    const wrapper = await mountEdit()

    // Proves the form really loaded the saved values, so an absent key below
    // means "unchanged" and not "the fields were never shown".
    expect(fieldByLabel(wrapper, 'Link request path (optional)').element.value).toBe('/auth/request-link')
    await fieldByLabel(wrapper, 'Project name').setValue('Renamed')
    await save(wrapper)

    expect(lastPatchBody(fetchMock)).not.toHaveProperty('credentials')
  })

  // Regression: with every optional path blank the magic-link choice built an
  // empty bundle, which was never sent, so Edit reopened on username/password.
  it('switching to magic link with blank paths saves the method', async () => {
    const fetchMock = mockApi(savedProject())
    const wrapper = await mountEdit()

    await fieldByLabel(wrapper, METHOD).setValue('magic_link')
    await flushPromises()
    await save(wrapper)

    expect(lastPatchBody(fetchMock).credentials).toEqual({ login_method: 'magic_link' })
  })

  it('reopens a saved magic-link project with no paths on magic link', async () => {
    mockApi(savedProject({ login_method: 'magic_link', has_password: false }))
    const wrapper = await mountEdit()

    expect(fieldByLabel(wrapper, METHOD).element.value).toBe('magic_link')
  })

  it('SC-008-b edit page warns when credentials exist but no summary came back', async () => {
    mockApi({ ...savedProject(), has_credentials: true })
    const wrapper = await mountEdit()

    expect(wrapper.text()).toContain('Saved credentials could not be loaded. Re-enter them to change them.')
    const submit = wrapper.findAll('button').find((b) => b.text() === 'Save project')!
    expect(submit.attributes('disabled')).toBeUndefined()
  })
})
