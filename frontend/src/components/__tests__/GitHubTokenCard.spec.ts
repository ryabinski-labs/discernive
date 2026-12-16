import { DOMWrapper, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSessionStore } from '../../stores/session'
import GitHubTokenCard from '../GitHubTokenCard.vue'

const TOKEN = 'github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

type Reply = { status?: number; body: unknown }

/** Replies in order; the last reply repeats. */
function mockApi(...replies: Reply[]) {
  const queue = [...replies]
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const reply = queue.length > 1 ? queue.shift()! : queue[0]!
    return jsonResponse(reply.status ?? 200, reply.body)
  })
}

async function mountCard() {
  const session = useSessionStore()
  session.setSession('token', { id: 'u1', email: 'operator@example.com' })
  const wrapper = mount(GitHubTokenCard)
  await flushPromises()
  return wrapper
}

function tokenField(wrapper: VueWrapper): DOMWrapper<HTMLInputElement> {
  const label = wrapper
    .findAll('.text-field__label')
    .find((l) => l.text().replace(/\s*\*$/, '') === 'Fine-grained personal access token')
  if (!label) throw new Error('no token field found')
  return new DOMWrapper(label.element.closest('.text-field')!.querySelector('input') as HTMLInputElement)
}

function connected(overrides: Record<string, unknown> = {}) {
  return {
    configured: true,
    has_token: true,
    verified_login: 'octocat',
    verified_at: '2026-09-06T08:00:00Z',
    ...overrides,
  }
}

const NOT_CONNECTED = { body: { configured: false, has_token: false } }

/** Days from now, in the "2026-12-01 07:00:00 UTC" shape GitHub reports. */
function expiryInDays(days: number) {
  return new Date(Date.now() + days * 86_400_000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
}

describe('GitHubTokenCard', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  it('reads the account token on mount and shows it as not connected when unset', async () => {
    const fetchMock = mockApi(NOT_CONNECTED)
    const wrapper = await mountCard()

    expect(String(fetchMock.mock.calls[0]![0])).toContain('/integrations/github-pat')
    expect(wrapper.text()).toContain('Not connected')
    expect(wrapper.text()).toContain('Connect GitHub')
  })

  /**
   * The property that makes this safe to keep on a screen: the API returns
   * has_token, never the token, so there is nothing here that can redisplay
   * it.
   */
  it('never renders the stored token, only that one exists and who it authenticates as', async () => {
    mockApi({ body: connected() })
    const wrapper = await mountCard()

    expect(wrapper.text()).toContain('Connected')
    expect(wrapper.text()).toContain('octocat')
    expect(tokenField(wrapper).element.value).toBe('')
    expect(tokenField(wrapper).attributes('type')).toBe('password')
  })

  /**
   * The grants are the one thing on this card the operator has to act on
   * somewhere else, so each has to survive as its own readable term — a
   * regression that collapsed them back into prose would leave a token that
   * authenticates fine and cannot read anything.
   */
  it('names every permission the token needs, in both connected states', async () => {
    for (const reply of [NOT_CONNECTED, { body: connected() }]) {
      vi.restoreAllMocks()
      mockApi(reply)
      const wrapper = await mountCard()

      const grants = wrapper.findAll('.github-token__grant').map((g) => g.text())
      expect(grants).toHaveLength(3)
      expect(grants[0]).toContain('Repository access')
      expect(grants[0]).toContain('Only select repositories')
      expect(grants[1]).toContain('Contents')
      expect(grants[1]).toContain('Read-only')
      expect(grants[2]).toContain('Metadata')
      expect(grants[2]).toContain('Read-only')
    }
  })

  it('rules out the grants a run never uses, so a token is not over-scoped', async () => {
    mockApi(NOT_CONNECTED)
    const wrapper = await mountCard()

    const note = wrapper.find('.github-token__grants-note').text()
    expect(note).toContain('no write access')
    expect(note).toContain('organization permissions')
    // The failure this card exists to pre-empt: an unapproved fine-grained
    // token reads as 404, which sends the operator to check the repo name.
    expect(note).toContain('not found')
  })

  it('saves a token and says it reaches every project without one of its own', async () => {
    const fetchMock = mockApi(NOT_CONNECTED, { body: connected() })
    const wrapper = await mountCard()

    await tokenField(wrapper).setValue(TOKEN)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const [, init] = fetchMock.mock.calls[1]! as unknown as [string, RequestInit]
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual({ token: TOKEN })
    expect(wrapper.text()).toContain('Every project without a token of its own uses it on its next run')
    // Request-only: not retained in reactive state after the save.
    expect(tokenField(wrapper).element.value).toBe('')
  })

  it('will not submit an empty token, even when one is already stored', async () => {
    mockApi({ body: connected() })
    const wrapper = await mountCard()

    const submit = wrapper.findAll('button').find((b) => b.text() === 'Replace token')!
    expect(submit.attributes('disabled')).toBeDefined()
  })

  it('surfaces a rejected token as an error and keeps the form usable', async () => {
    mockApi(NOT_CONNECTED, {
      status: 400,
      body: { error: { message: 'That does not look like a fine-grained GitHub token.' } },
    })
    const wrapper = await mountCard()

    await tokenField(wrapper).setValue('ghp_classic')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('GitHub token not saved')
    expect(wrapper.text()).toContain('fine-grained')
    expect(wrapper.find('form').exists()).toBe(true)
  })

  it('removes the token and says what stops working', async () => {
    const fetchMock = mockApi({ body: connected() }, NOT_CONNECTED)
    const wrapper = await mountCard()

    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Remove')!
      .trigger('click')
    await flushPromises()

    const [, init] = fetchMock.mock.calls[1]! as unknown as [string, RequestInit]
    expect(init.method).toBe('DELETE')
    expect(wrapper.text()).toContain('Not connected')
    expect(wrapper.text()).toContain('can no longer read their repository')
  })

  /**
   * A fine-grained token expires by default, and its expiry takes every
   * project relying on it with it. Saying so while there is still time to
   * replace it is the difference between a calendar note and an outage
   * across the whole account.
   */
  it('warns when the stored token is close to expiring', async () => {
    mockApi({ body: connected({ expires_at: expiryInDays(3) }) })
    const wrapper = await mountCard()

    expect(wrapper.text()).toContain('Replace it before then')
    expect(wrapper.find('.inline-notice--warn').exists()).toBe(true)
  })

  it('says so plainly when the stored token has already expired', async () => {
    mockApi({ body: connected({ expires_at: expiryInDays(-2) }) })
    const wrapper = await mountCard()

    expect(wrapper.text()).toContain('This token expired on')
    expect(wrapper.find('.inline-notice--warn').exists()).toBe(true)
  })

  it('does not warn about a token that expires far in the future', async () => {
    mockApi({ body: connected({ expires_at: expiryInDays(120) }) })
    const wrapper = await mountCard()

    expect(wrapper.text()).toContain('It expires on')
    expect(wrapper.text()).not.toContain('Replace it before then')
    expect(wrapper.find('.inline-notice--success').exists()).toBe(true)
  })

  it('reports a non-expiring token as such rather than saying nothing', async () => {
    mockApi({ body: connected() })
    const wrapper = await mountCard()

    expect(wrapper.text()).toContain('This token does not expire')
  })

  /**
   * An expiry string we cannot parse is still worth showing: a date the code
   * cannot read is not a reason to hide it from the person who can.
   */
  it('shows an unparseable expiry verbatim instead of dropping it', async () => {
    mockApi({ body: connected({ expires_at: 'whenever GitHub feels like it' }) })
    const wrapper = await mountCard()

    expect(wrapper.text()).toContain('whenever GitHub feels like it')
    expect(wrapper.text()).not.toContain('Replace it before then')
  })

  it('surfaces a failed load with a retry rather than an empty card', async () => {
    mockApi({ status: 503, body: { error: { message: 'unavailable' } } }, { body: connected() })
    const wrapper = await mountCard()

    expect(wrapper.text()).toContain('Could not load your GitHub token')
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Retry')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Connected')
  })
})
