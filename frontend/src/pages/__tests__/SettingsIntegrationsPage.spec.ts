import { DOMWrapper, mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { useSessionStore } from '../../stores/session'
import SettingsIntegrationsPage from '../SettingsIntegrationsPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/**
 * This screen now mounts two independent cards, each of which reads its own
 * endpoint on mount. Order-based mocks (`mockResolvedValueOnce` chains) would
 * make every assertion here depend on which card happens to render first —
 * so replies are keyed by path instead, and a request to an unmocked path is
 * an explicit failure rather than a confusing `undefined`.
 */
type Reply = { status?: number; body: unknown }

function mockApi(routes: Record<string, Reply | Reply[]>) {
  const queues = new Map(
    Object.entries(routes).map(([path, reply]) => [path, Array.isArray(reply) ? [...reply] : [reply]]),
  )
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    const path = [...queues.keys()].find((candidate) => url.includes(candidate))
    if (!path) throw new Error(`unmocked request: ${url}`)
    const queue = queues.get(path)!
    // The last reply repeats, so a test only has to enumerate the responses
    // whose difference it is actually asserting on.
    const reply = queue.length > 1 ? queue.shift()! : queue[0]!
    return jsonResponse(reply.status ?? 200, reply.body)
  })
}

const NOT_CONNECTED = { body: { configured: false, has_api_key: false } }
const NO_GITHUB_TOKEN = { body: { configured: false, has_token: false } }

/** The most recent request this screen made to `path`. */
function lastRequestTo(fetchMock: ReturnType<typeof mockApi>, path: string): [string, RequestInit] {
  const calls = fetchMock.mock.calls.filter(([input]) => String(input).includes(path))
  if (calls.length === 0) throw new Error(`no request was made to ${path}`)
  return calls[calls.length - 1] as unknown as [string, RequestInit]
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function mountPage() {
  const session = useSessionStore()
  session.setSession('token', { id: 'u1', email: 'operator@example.com' })

  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/settings/integrations')
  await router.isReady()
  const wrapper = mount(SettingsIntegrationsPage, { global: { plugins: [router] } })
  await flushPromises()
  return wrapper
}

function fieldByLabel(wrapper: VueWrapper, labelText: string): DOMWrapper<HTMLInputElement> {
  const labels = wrapper.findAll('.text-field__label')
  const label = labels.find((l) => l.text().replace(/\s*\*$/, '') === labelText)
  if (!label) throw new Error(`no field labeled "${labelText}" found`)
  const container = label.element.closest('.text-field')!
  return new DOMWrapper(container.querySelector('input') as HTMLInputElement)
}

/**
 * The AgentDraft form, named explicitly: this screen renders a second form
 * (the GitHub token card) below it, so `wrapper.find('form')` silently
 * depends on card order.
 */
function agentDraftForm(wrapper: VueWrapper) {
  return wrapper.findAll('form')[0]!
}

function connected(overrides: Record<string, unknown> = {}) {
  return {
    configured: true,
    inbox_address: 'agt_example@inbox.agentdraft.io',
    base_url: 'https://api.agentdraft.io',
    has_api_key: true,
    inbound_enabled: true,
    verified_identity: 'agt_01M1VB76ND7BKT4P39DFD3ZZGZ',
    verified_at: '2026-09-06T08:00:00Z',
    ...overrides,
  }
}

describe('SettingsIntegrationsPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  it('reads the tenant integration on mount and shows it as not connected when unset', async () => {
    const fetchMock = mockApi({
      '/integrations/agentdraft': NOT_CONNECTED,
      '/integrations/github-pat': NO_GITHUB_TOKEN,
    })
    const wrapper = await mountPage()

    expect(lastRequestTo(fetchMock, '/integrations/agentdraft')[0]).toContain('/integrations/agentdraft')
    expect(wrapper.text()).toContain('Not connected')
    expect(wrapper.text()).toContain('Connect AgentDraft')
  })

  /**
   * The property that makes this tenant-scoped setting safe to keep on a
   * screen: the API returns has_api_key, never the key, so there is nothing
   * here that can redisplay it.
   */
  it('never renders the stored key, only that one exists and when it last authenticated', async () => {
    mockApi({
      '/integrations/agentdraft': { body: connected() },
      '/integrations/github-pat': NO_GITHUB_TOKEN,
    })
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('Connected')
    expect(wrapper.text()).toContain('agt_01M1VB76ND7BKT4P39DFD3ZZGZ')
    expect(wrapper.text()).toContain('2026-09-06T08:00:00Z')
    expect(fieldByLabel(wrapper, 'API key').element.value).toBe('')
    expect(fieldByLabel(wrapper, 'API key').attributes('type')).toBe('password')
  })

  it('saves a new integration with the address and key', async () => {
    const fetchMock = mockApi({
      '/integrations/agentdraft': [NOT_CONNECTED, { body: connected() }],
      '/integrations/github-pat': NO_GITHUB_TOKEN,
    })
    const wrapper = await mountPage()

    await fieldByLabel(wrapper, 'Bot inbox address').setValue('agt_example@inbox.agentdraft.io')
    await fieldByLabel(wrapper, 'API key').setValue('avs_live_secret')
    await agentDraftForm(wrapper).trigger('submit')
    await flushPromises()

    const [, init] = lastRequestTo(fetchMock, '/integrations/agentdraft')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual({
      inbox_address: 'agt_example@inbox.agentdraft.io',
      api_key: 'avs_live_secret',
    })
    expect(wrapper.text()).toContain('Every project in this tenant uses it on its next run')
  })

  /**
   * The key is unreadable by design, so requiring it back to edit a
   * neighbouring field would make the address uneditable in practice.
   */
  it('omits api_key on a re-save so editing the address keeps the stored key', async () => {
    const fetchMock = mockApi({
      '/integrations/agentdraft': [
        { body: connected() },
        { body: connected({ inbox_address: 'agt_new@inbox.agentdraft.io' }) },
      ],
      '/integrations/github-pat': NO_GITHUB_TOKEN,
    })
    const wrapper = await mountPage()

    await fieldByLabel(wrapper, 'Bot inbox address').setValue('agt_new@inbox.agentdraft.io')
    await agentDraftForm(wrapper).trigger('submit')
    await flushPromises()

    const body = JSON.parse(lastRequestTo(fetchMock, '/integrations/agentdraft')[1].body as string)
    expect(body).toEqual({ inbox_address: 'agt_new@inbox.agentdraft.io' })
    expect(body).not.toHaveProperty('api_key')
  })

  /**
   * Storing "" rather than the resolved default means a tenant configured
   * today keeps following the default if it ever moves.
   */
  it('omits base_url when it is left at the default', async () => {
    const fetchMock = mockApi({
      '/integrations/agentdraft': { body: connected() },
      '/integrations/github-pat': NO_GITHUB_TOKEN,
    })
    const wrapper = await mountPage()

    expect(fieldByLabel(wrapper, 'API base URL (optional)').element.value).toBe('')
    await agentDraftForm(wrapper).trigger('submit')
    await flushPromises()

    expect(
      JSON.parse(lastRequestTo(fetchMock, '/integrations/agentdraft')[1].body as string),
    ).not.toHaveProperty('base_url')
  })

  it('keeps a custom base URL visible for editing', async () => {
    mockApi({
      '/integrations/agentdraft': { body: connected({ base_url: 'https://mock.agentdraft.internal' }) },
      '/integrations/github-pat': NO_GITHUB_TOKEN,
    })
    const wrapper = await mountPage()

    expect(fieldByLabel(wrapper, 'API base URL (optional)').element.value).toBe(
      'https://mock.agentdraft.internal',
    )
  })

  it('surfaces a rejected key as an error and keeps the form usable', async () => {
    mockApi({
      '/integrations/agentdraft': [
        NOT_CONNECTED,
        { status: 401, body: { error: { message: 'Invalid or expired AgentDraft API key.' } } },
      ],
      '/integrations/github-pat': NO_GITHUB_TOKEN,
    })
    const wrapper = await mountPage()

    await fieldByLabel(wrapper, 'Bot inbox address').setValue('agt_example@inbox.agentdraft.io')
    await fieldByLabel(wrapper, 'API key').setValue('avs_live_bogus')
    await agentDraftForm(wrapper).trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('AgentDraft integration not saved')
    expect(agentDraftForm(wrapper).exists()).toBe(true)
  })

  it('removes the integration and returns to the unconnected state', async () => {
    const fetchMock = mockApi({
      '/integrations/agentdraft': [{ body: connected() }, NOT_CONNECTED],
      '/integrations/github-pat': NO_GITHUB_TOKEN,
    })
    const wrapper = await mountPage()

    const remove = wrapper.findAll('button').find((b) => b.text() === 'Remove')!
    await remove.trigger('click')
    await flushPromises()

    expect(lastRequestTo(fetchMock, '/integrations/agentdraft')[1].method).toBe('DELETE')
    expect(wrapper.text()).toContain('Not connected')
  })

  it('will not submit a first save without a key', async () => {
    mockApi({ '/integrations/agentdraft': NOT_CONNECTED, '/integrations/github-pat': NO_GITHUB_TOKEN })
    const wrapper = await mountPage()

    await fieldByLabel(wrapper, 'Bot inbox address').setValue('agt_example@inbox.agentdraft.io')
    const submit = wrapper.findAll('button').find((b) => b.text() === 'Connect AgentDraft')!
    expect(submit.attributes('disabled')).toBeDefined()
  })

  /**
   * The failure mode the live API surfaced: a key that authenticates against
   * an agent with inbound mail switched off stores fine and then cannot
   * complete a single magic-link run. Saying so here costs the operator five
   * seconds; not saying so costs them a run that blames their product.
   */
  it('warns when the connected agent cannot receive mail', async () => {
    mockApi({
      '/integrations/agentdraft': { body: connected({ inbound_enabled: false }) },
      '/integrations/github-pat': NO_GITHUB_TOKEN,
    })
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('inbound mail disabled')
    expect(wrapper.text()).toContain('cannot receive the sign-in link')
    // Still connected, and still editable — this is a warning, not a block.
    expect(wrapper.text()).toContain('Connected')
    expect(agentDraftForm(wrapper).exists()).toBe(true)
  })

  it('does not warn about inbound when the agent can receive mail', async () => {
    mockApi({
      '/integrations/agentdraft': { body: connected() },
      '/integrations/github-pat': NO_GITHUB_TOKEN,
    })
    const wrapper = await mountPage()

    expect(wrapper.text()).not.toContain('inbound mail disabled')
  })
})
