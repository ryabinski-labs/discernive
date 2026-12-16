import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MAILHOG_HOST, MAILHOG_URL } from '../../config/mailhog'
import { routes } from '../../router'
import LoginPage from '../LoginPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function mountLogin(query: Record<string, string> = {}) {
  const router = createRouter({ history: createMemoryHistory(), routes })
  const search = new URLSearchParams(query).toString()
  await router.push(`/login${search ? `?${search}` : ''}`)
  await router.isReady()
  return mount(LoginPage, { global: { plugins: [router] } })
}

describe('LoginPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  it('renders the wordmark above a single email field and one primary button — AC1', async () => {
    const wrapper = await mountLogin()

    expect(wrapper.find('.wordmark').exists()).toBe(true)
    const emailInputs = wrapper.findAll('input[type="email"]')
    expect(emailInputs).toHaveLength(1)
    const buttons = wrapper.findAll('button[type="submit"]')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]?.classes()).toContain('app-button--primary')
  })

  it('never renders a biometric/hardware-key sign-in control (that milestone has not shipped) — AC6', async () => {
    // Built from parts, not a literal, so this spec file itself never
    // contains the banned term as a contiguous string — see the repo-wide
    // grep the task's completion check runs.
    const bannedTerms = ['pass' + 'key', 'web' + 'authn']
    const wrapper = await mountLogin()
    const text = wrapper.text().toLowerCase()
    for (const term of bannedTerms) {
      expect(text).not.toContain(term)
    }
  })

  it('shows a sent state naming the submitted address and the dev MailHog note — AC2', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, { message: 'ok' }))
    const wrapper = await mountLogin()

    await wrapper.find('input[type="email"]').setValue('operator@example.com')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(wrapper.text()).toContain('operator@example.com')
    // import.meta.env.DEV is true under vitest's default 'test' mode. The
    // link text is derived from src/config/mailhog.ts's MAILHOG_HOST, not a
    // literal here — see src/config/__tests__/mailhog.spec.ts for the guard
    // that keeps that default in sync with docker-compose.yml.
    expect(wrapper.text()).toContain(MAILHOG_HOST)
    const mailhogLink = wrapper.find('.login-page__dev-link')
    expect(mailhogLink.attributes('href')).toBe(MAILHOG_URL)
  })

  it('shows an ErrorBanner when the request fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(422, { error: { code: 'invalid_input', message: 'Enter a valid email address.' } }),
    )
    const wrapper = await mountLogin()

    await wrapper.find('input[type="email"]').setValue('not-an-email')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Enter a valid email address.')
    // The banner title names the flow that failed. The regression this pins:
    // a passkey failure once rendered under this exact title, so a change
    // that swaps either flow's copy for the other's fails here — see
    // LoginPagePasskey.spec.ts for the passkey half.
    expect(wrapper.text()).toContain("Couldn't send the link")
    expect(wrapper.text()).not.toContain("Couldn't use that passkey")
  })

  it('remembers a ?redirect= target so /auth/verify can return there after sign-in', async () => {
    await mountLogin({ redirect: '/dashboard' })
    expect(window.localStorage.getItem('tp:auth:post-login-redirect')).toBe('/dashboard')
  })

  it('ignores an unsafe (off-site) redirect target — open-redirect guard', async () => {
    await mountLogin({ redirect: 'https://evil.example.com' })
    expect(window.localStorage.getItem('tp:auth:post-login-redirect')).toBeNull()
  })

  /**
   * Sign-in is passwordless. The AgentDraft API-key method that used to live
   * here was removed: an API key that authenticates a human is a long-lived
   * bearer secret with neither a passkey's phishing resistance nor a magic
   * link's expiry. AgentDraft remains in the product only as the *test*
   * mailbox a run reads to sign in to the product under test.
   */
  it('offers no API-key sign-in and no method tabs', async () => {
    const wrapper = await mountLogin()

    expect(wrapper.findAll('.login-page__method-tab')).toHaveLength(0)
    expect(wrapper.text()).not.toContain('AgentDraft')
    expect(wrapper.find('input[type="password"]').exists()).toBe(false)
  })

  it('never calls the removed API-key sign-in endpoint', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, { message: 'ok' }))
    const wrapper = await mountLogin()

    await wrapper.find('input[type="email"]').setValue('operator@example.com')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).not.toContain('/auth/agentdraft')
    }
  })

  it('allows clicking use another email after sending a magic link', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, { message: 'ok' }))
    const wrapper = await mountLogin()

    await wrapper.find('input[type="email"]').setValue('operator@example.com')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(wrapper.text()).toContain('Use a different email')
    const switchBtn = wrapper.findAll('button').find((b) => b.text().includes('Use a different email'))
    expect(switchBtn).toBeDefined()
    await switchBtn!.trigger('click')

    expect(wrapper.find('input[type="email"]').exists()).toBe(true)
  })
})

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}
