import { mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import LoginPage from '../LoginPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** The deployment's answer to GET /auth/webauthn/status. */
function statusResponse(enabled: boolean) {
  return jsonResponse(200, { enabled })
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Installs a fake WebAuthn browser API. `get` drives the login ceremony. */
function stubWebAuthn(get: () => Promise<unknown>) {
  vi.stubGlobal(
    'PublicKeyCredential',
    class {
      static isUserVerifyingPlatformAuthenticatorAvailable() {
        return Promise.resolve(true)
      }
    },
  )
  Object.defineProperty(navigator, 'credentials', {
    value: { get, create: vi.fn() },
    configurable: true,
    writable: true,
  })
}

function removeWebAuthn() {
  vi.stubGlobal('PublicKeyCredential', undefined)
  Object.defineProperty(navigator, 'credentials', { value: undefined, configurable: true, writable: true })
}

/** A minimal assertion shaped like what an authenticator returns. */
function fakeAssertion() {
  const bytes = new ArrayBuffer(4)
  return {
    id: 'credential-id',
    rawId: bytes,
    type: 'public-key',
    getClientExtensionResults: () => ({}),
    response: {
      clientDataJSON: bytes,
      authenticatorData: bytes,
      signature: bytes,
      userHandle: bytes,
    },
  }
}

async function mountLogin(): Promise<VueWrapper> {
  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/login')
  await router.isReady()
  const wrapper = mount(LoginPage, { global: { plugins: [router] } })
  await flushPromises()
  return wrapper
}

function passkeyButton(wrapper: VueWrapper) {
  return wrapper.findAll('button').find((b) => b.text().includes('passkey'))
}

describe('LoginPage — passkeys', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('offers a passkey alongside the email link, never instead of it', async () => {
    stubWebAuthn(vi.fn())
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(statusResponse(true))
    const wrapper = await mountLogin()

    expect(passkeyButton(wrapper)).toBeDefined()
    // The magic-link form must still be the primary path: it is the way in on
    // a new device and the recovery path if every passkey is lost.
    expect(wrapper.find('input[type="email"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Send me a sign-in link')
  })

  /**
   * Browser support is not consent to offer the option: a deployment whose
   * relying party was never configured answers `not_configured` to every
   * ceremony, so the button would only ever fail. The page asks the server
   * first (GET /auth/webauthn/status) and leaves the option off when it says
   * so — the magic link stays the whole sign-in surface.
   */
  it('does not offer the passkey option when the deployment has it disabled', async () => {
    stubWebAuthn(vi.fn())
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(statusResponse(false))
    const wrapper = await mountLogin()

    expect(passkeyButton(wrapper)).toBeUndefined()
    expect(wrapper.find('input[type="email"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Send me a sign-in link')
  })

  it('hides the passkey option when the browser cannot run the ceremony', async () => {
    removeWebAuthn()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const wrapper = await mountLogin()

    expect(passkeyButton(wrapper)).toBeUndefined()
    expect(wrapper.find('input[type="email"]').exists()).toBe(true)
    // No point asking the server a question whose answer cannot change the
    // page: without browser support the option is absent regardless.
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).not.toContainEqual(
      expect.stringContaining('/auth/webauthn/status'),
    )
  })

  it('signs in with a passkey and stores the session', async () => {
    stubWebAuthn(() => Promise.resolve(fakeAssertion()))
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(statusResponse(true))
      .mockResolvedValueOnce(jsonResponse(200, { challenge: 'Y2hhbGxlbmdl' }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          session_token: 'passkey-session-123',
          user: { user_id: 'u-1', email: 'operator@example.com' },
        }),
      )
    const wrapper = await mountLogin()

    await passkeyButton(wrapper)!.trigger('click')
    await flushPromises()

    const optionsCall = fetchMock.mock.calls.find((c) =>
      String(c[0]).includes('/auth/webauthn/login/options'),
    )!
    const verifyCall = fetchMock.mock.calls.find((c) => String(c[0]).includes('/auth/webauthn/login/verify'))!
    expect(String(optionsCall[0])).toContain('/auth/webauthn/login/options')
    expect(String(verifyCall[0])).toContain('/auth/webauthn/login/verify')
    expect(window.localStorage.getItem('tp:auth:access-token')).toBe('passkey-session-123')

    // The ceremony is discoverable: no email is collected, so the endpoint
    // cannot be used to ask whether an account exists.
    const optionsBody = (optionsCall[1] as RequestInit).body
    expect(String(optionsBody ?? '')).not.toContain('@')
  })

  /**
   * Dismissing the browser's prompt is a decision, not a failure. Showing an
   * error would tell the user something broke when they simply changed their
   * mind, and push them to retry a perfectly good passkey.
   */
  it('shows no error when the person dismisses the passkey prompt', async () => {
    stubWebAuthn(() => Promise.reject(new DOMException('cancelled', 'NotAllowedError')))
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(statusResponse(true))
      .mockResolvedValueOnce(jsonResponse(200, { challenge: 'Y2hhbGxlbmdl' }))
    const wrapper = await mountLogin()

    await passkeyButton(wrapper)!.trigger('click')
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(window.localStorage.getItem('tp:auth:access-token')).toBeNull()
    // And the button is usable again rather than stuck loading.
    expect(passkeyButton(wrapper)).toBeDefined()
  })

  it('reports a rejected passkey without naming why', async () => {
    stubWebAuthn(() => Promise.resolve(fakeAssertion()))
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(statusResponse(true))
      .mockResolvedValueOnce(jsonResponse(200, { challenge: 'Y2hhbGxlbmdl' }))
      .mockResolvedValueOnce(
        jsonResponse(401, {
          error: { code: 'unauthorized', message: 'That passkey could not be verified.' },
        }),
      )
    const wrapper = await mountLogin()

    await passkeyButton(wrapper)!.trigger('click')
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('could not be verified')
    // The banner names the flow that failed: a passkey rejection is not a
    // failed magic link, and must not be titled as one.
    expect(wrapper.text()).toContain("Couldn't use that passkey")
    expect(wrapper.text()).not.toContain("Couldn't send the link")
    // It must not disclose whether the credential or the account was the
    // problem — that would be an enumeration oracle.
    expect(wrapper.text()).not.toContain('no such user')
    expect(window.localStorage.getItem('tp:auth:access-token')).toBeNull()
  })

  /**
   * The screenshot case: an already-open page can learn the answer only when
   * the ceremony says `not_configured` (an old API, or a rollout that changed
   * it underneath). The option goes away, and the reason is stated — never
   * shown as a passkey that failed to verify, and never under the magic
   * link's "Couldn't send the link" title.
   */
  it('explains a deployment with passkeys off instead of a failed sign-in', async () => {
    stubWebAuthn(() => Promise.resolve(fakeAssertion()))
    vi.spyOn(globalThis, 'fetch')
      // The status probe gets a 404: this frontend is talking to an API
      // deployed before the probe existed, so the option stays (fail open)...
      .mockResolvedValueOnce(jsonResponse(404, { error: { code: 'not_found', message: 'Not found.' } }))
      // ...and the ceremony is where the answer arrives.
      .mockResolvedValueOnce(
        jsonResponse(501, {
          error: {
            code: 'not_configured',
            message:
              'Passkeys are not enabled on this deployment. An operator enables them by setting WEBAUTHN_RP_ID and WEBAUTHN_RP_ORIGINS.',
          },
        }),
      )
    const wrapper = await mountLogin()

    expect(passkeyButton(wrapper)).toBeDefined()
    await passkeyButton(wrapper)!.trigger('click')
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    expect(wrapper.text()).toContain("Passkey sign-in isn't available")
    expect(wrapper.text()).toContain('Use the emailed sign-in link instead.')
    expect(wrapper.text()).not.toContain("Couldn't send the link")
    // The option is gone rather than left to fail the same way again; the
    // operator-facing setting names never reach the user.
    expect(passkeyButton(wrapper)).toBeUndefined()
    expect(wrapper.text()).not.toContain('WEBAUTHN_RP_ID')
    expect(window.localStorage.getItem('tp:auth:access-token')).toBeNull()
  })
})
