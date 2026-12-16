import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { useSessionStore } from '../../stores/session'
import VerifyPage from '../VerifyPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function mountVerify(token: string | null) {
  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push(token ? `/auth/verify?token=${token}` : '/auth/verify')
  await router.isReady()
  const wrapper = mount(VerifyPage, { global: { plugins: [router] } })
  return { wrapper, router }
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('VerifyPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  it('redeems the token, starts a session, and lands on the originally-requested route — AC3', async () => {
    window.localStorage.setItem('tp:auth:post-login-redirect', '/dashboard')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, {
        session_token: 'sess-abc',
        user: { user_id: 'u1', email: 'a@b.com', tenant_id: 't1' },
      }),
    )

    const { router } = await mountVerify('good-token')
    await flushPromises()

    expect(useSessionStore().isAuthenticated).toBe(true)
    expect(useSessionStore().user?.email).toBe('a@b.com')
    // router.replace is fire-and-forget from onMounted (same pattern as
    // src/api/client.ts's 401 redirect) — wait for it to actually land.
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('dashboard'))
    expect(window.localStorage.getItem('tp:auth:post-login-redirect')).toBeNull()
  })

  it('falls back to the dashboard when there is no remembered redirect', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, { session_token: 'sess-abc', user: { user_id: 'u1', email: 'a@b.com' } }),
    )

    const { router } = await mountVerify('good-token')
    await flushPromises()

    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('dashboard'))
  })

  it('renders ErrorBanner with a "request a new link" action for an invalid/expired token — AC2', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(401, { error: { code: 'unauthorized', message: 'token expired' } }),
    )

    const { wrapper, router } = await mountVerify('stale-token')
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    expect(useSessionStore().isAuthenticated).toBe(false)

    const retry = wrapper.find('.error-banner__retry')
    expect(retry.exists()).toBe(true)
    await retry.trigger('click')

    // router.push is fire-and-forget from the click handler (same pattern
    // as src/api/client.ts's 401 redirect) — wait for it to actually land.
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('login'))
  })

  it('renders an error immediately when the URL has no token at all', async () => {
    const { wrapper } = await mountVerify(null)
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(true)
  })

  // Every page names itself in exactly one <h1> — it is what a screen reader
  // announces on arrival and what a heading-list navigation lands on. This
  // page had none: signing in was the one journey where the only text was a
  // transient status line, so the page a user is *sent to by email* was the
  // page that never said where they were. The heading is deliberately
  // outside the verifying/error branches (the same shape LiveRunPage uses),
  // so it survives the state change instead of vanishing on failure.
  it('names itself in a single stable <h1> in both the verifying and error states', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}))
    const { wrapper } = await mountVerify('a-token-that-never-resolves')

    expect(wrapper.findAll('h1')).toHaveLength(1)
    expect(wrapper.find('h1').text()).toBe('Signing in')

    // ...and it is still there once verification has failed.
    const failing = await mountVerify(null)
    await flushPromises()

    expect(failing.wrapper.find('[role="alert"]').exists()).toBe(true)
    expect(failing.wrapper.findAll('h1')).toHaveLength(1)
    expect(failing.wrapper.find('h1').text()).toBe('Signing in')
  })
})
