import { DOMWrapper, mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { useSessionStore } from '../../stores/session'
import SettingsPasskeysPage from '../SettingsPasskeysPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** The deployment's answer to GET /auth/webauthn/status. */
function statusResponse(enabled: boolean) {
  return jsonResponse(200, { enabled })
}

// Registration is a longer chain than most: options fetch -> authenticator
// -> verify fetch -> reload list. Two ticks is not enough to drain it.
async function flushPromises(cycles = 6) {
  for (let i = 0; i < cycles; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function stubWebAuthn(create: () => Promise<unknown>) {
  vi.stubGlobal(
    'PublicKeyCredential',
    class {
      static isUserVerifyingPlatformAuthenticatorAvailable() {
        return Promise.resolve(true)
      }
    },
  )
  Object.defineProperty(navigator, 'credentials', {
    value: { create, get: vi.fn() },
    configurable: true,
    writable: true,
  })
}

function removeWebAuthn() {
  vi.stubGlobal('PublicKeyCredential', undefined)
  Object.defineProperty(navigator, 'credentials', { value: undefined, configurable: true, writable: true })
}

function fakeAttestation() {
  const bytes = new ArrayBuffer(4)
  return {
    id: 'credential-id',
    rawId: bytes,
    type: 'public-key',
    getClientExtensionResults: () => ({}),
    response: { clientDataJSON: bytes, attestationObject: bytes },
  }
}

function creationOptions() {
  return { challenge: 'Y2hhbGxlbmdl', user: { id: 'dTE', name: 'a@b.io', displayName: 'a@b.io' } }
}

function existingPasskey(overrides: Record<string, unknown> = {}) {
  return {
    credential_id: 'cred-1',
    name: 'Work laptop',
    backed_up: true,
    created_at: '2026-09-01T10:00:00Z',
    last_used_at: '2026-09-05T12:00:00Z',
    ...overrides,
  }
}

async function mountPage(): Promise<VueWrapper> {
  const session = useSessionStore()
  session.setSession('token', { id: 'u1', email: 'operator@example.com' })

  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/settings/passkeys')
  await router.isReady()
  const wrapper = mount(SettingsPasskeysPage, { global: { plugins: [router] } })
  await flushPromises()
  return wrapper
}

function fieldByLabel(wrapper: VueWrapper, labelText: string): DOMWrapper<HTMLInputElement> {
  const label = wrapper
    .findAll('.text-field__label')
    .find((l) => l.text().replace(/\s*\*$/, '') === labelText)
  if (!label) throw new Error(`no field labeled "${labelText}" found`)
  return new DOMWrapper(label.element.closest('.text-field')!.querySelector('input') as HTMLInputElement)
}

function buttonLabelled(wrapper: VueWrapper, text: string) {
  return wrapper.findAll('button').find((b) => b.text() === text)
}

describe('SettingsPasskeysPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    stubWebAuthn(vi.fn())
  })
  afterEach(() => {
    window.localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('lists registered passkeys with when they were made and last used', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(statusResponse(true))
      .mockResolvedValueOnce(jsonResponse(200, [existingPasskey()]))
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('Work laptop')
    expect(wrapper.text()).toContain('Registered')
    expect(wrapper.text()).toContain('Last used')
    expect(wrapper.text()).toContain('Synced')
  })

  it('offers to register the first one when none exist', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(statusResponse(true))
      .mockResolvedValueOnce(jsonResponse(200, []))
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('No passkeys yet')
    expect(buttonLabelled(wrapper, 'Register a passkey')).toBeDefined()
  })

  it('registers a passkey and sends the name in the query, not the signed body', async () => {
    stubWebAuthn(() => Promise.resolve(fakeAttestation()))
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(statusResponse(true))
      .mockResolvedValueOnce(jsonResponse(200, []))
      .mockResolvedValueOnce(jsonResponse(200, creationOptions()))
      .mockResolvedValueOnce(jsonResponse(201, existingPasskey()))
      .mockResolvedValueOnce(jsonResponse(200, [existingPasskey()]))
    const wrapper = await mountPage()

    await fieldByLabel(wrapper, 'Name this passkey (optional)').setValue('Work laptop')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const verifyCall = fetchMock.mock.calls.find((c) => String(c[0]).includes('/register/verify'))!
    expect(String(verifyCall[0])).toContain('name=Work%20laptop')

    // The body has to be exactly the attestation the authenticator produced,
    // or the server cannot verify the signature over it.
    const body = JSON.parse((verifyCall[1] as RequestInit).body as string)
    expect(body).not.toHaveProperty('name')
    expect(body.response).toHaveProperty('attestationObject')
    expect(body.response).toHaveProperty('clientDataJSON')
  })

  it('shows no error when the person dismisses the registration prompt', async () => {
    stubWebAuthn(() => Promise.reject(new DOMException('cancelled', 'NotAllowedError')))
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(statusResponse(true))
      .mockResolvedValueOnce(jsonResponse(200, []))
      .mockResolvedValueOnce(jsonResponse(200, creationOptions()))
    const wrapper = await mountPage()

    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(buttonLabelled(wrapper, 'Register a passkey')).toBeDefined()
  })

  it('removes a passkey', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(statusResponse(true))
      .mockResolvedValueOnce(jsonResponse(200, [existingPasskey()]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse(200, []))
    const wrapper = await mountPage()

    await buttonLabelled(wrapper, 'Remove')!.trigger('click')
    await flushPromises()

    const deleteCall = fetchMock.mock.calls.find((c) => (c[1] as RequestInit)?.method === 'DELETE')!
    expect(String(deleteCall[0])).toContain('/auth/webauthn/credentials/cred-1')
    expect(wrapper.text()).toContain('No passkeys yet')
  })

  /**
   * Removing the last passkey is deliberately allowed: the emailed magic link
   * is always available, so this cannot lock anyone out. A confirmation gate
   * here would imply a risk that does not exist.
   */
  it('allows removing the only passkey', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(statusResponse(true))
      .mockResolvedValueOnce(jsonResponse(200, [existingPasskey()]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse(200, []))
    const wrapper = await mountPage()

    const remove = buttonLabelled(wrapper, 'Remove')!
    expect(remove.attributes('disabled')).toBeUndefined()
    await remove.trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  /**
   * A deployment whose relying party was never configured answers
   * `not_configured` to every passkey endpoint. The page asks first and says
   * so, rather than offering a registration form that cannot succeed — and
   * without putting the operator's environment-variable names on a user's
   * screen.
   */
  it('says so instead of offering registration when the deployment has passkeys off', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(statusResponse(false))
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('Passkeys are not enabled on this deployment')
    expect(buttonLabelled(wrapper, 'Register a passkey')).toBeUndefined()
    expect(wrapper.text()).not.toContain('WEBAUTHN_RP_ID')
  })

  it('explains itself instead of offering registration on an unsupported browser', async () => {
    removeWebAuthn()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, []))
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('cannot create passkeys')
    expect(wrapper.text()).toContain('emailed sign-in link')
    expect(buttonLabelled(wrapper, 'Register a passkey')).toBeUndefined()
  })

  it('surfaces a failed list with a retry', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(500, { error: 'boom' }))
    const wrapper = await mountPage()

    expect(wrapper.text()).toContain('Could not load your passkeys')
    expect(buttonLabelled(wrapper, 'Retry')).toBeDefined()
  })
})
