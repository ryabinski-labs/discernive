/**
 * Passkey (WebAuthn) ceremonies against the control plane.
 *
 * The browser's credential API speaks ArrayBuffers; the API speaks JSON with
 * base64url strings. Everything in this file exists to bridge those two, and
 * the conversion is done by hand rather than with
 * `PublicKeyCredential.parseCreationOptionsFromJSON()` / `toJSON()` because
 * those are recent enough (Chrome 119, Safari 18) that relying on them would
 * silently exclude browsers that can otherwise complete the ceremony
 * perfectly well.
 */
import { api, ApiError } from '../api'

/** Whether this browser can attempt a passkey ceremony at all. */
export function isWebAuthnSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    navigator.credentials !== undefined
  )
}

/**
 * Whether this browser can offer a passkey from the platform authenticator
 * (Touch ID, Windows Hello, Android screen lock).
 *
 * Used only to decide whether to *lead* with the passkey button. A false here
 * never hides the option: a user with a roaming security key has no platform
 * authenticator and must still be able to sign in.
 */
export async function hasPlatformAuthenticator(): Promise<boolean> {
  if (!isWebAuthnSupported()) return false
  try {
    return await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()
  } catch {
    return false
  }
}

/**
 * Whether this deployment can run a passkey ceremony at all.
 *
 * Browser support is only half the question: the server is the sole authority
 * on whether a relying party is configured, and a deployment without one
 * answers `not_configured` to every ceremony. Asking first is what keeps the
 * sign-in page from offering a button that can never succeed.
 *
 * Fails open. If the answer cannot be fetched the option stays, because a
 * transient error must not remove a working sign-in path — and the ceremony
 * itself will report the real reason if passkeys are in fact off.
 */
export async function passkeysEnabled(): Promise<boolean> {
  try {
    const status = await api.get<{ enabled?: boolean }>('/auth/webauthn/status')
    return status.enabled !== false
  } catch {
    return true
  }
}

// Returns an ArrayBuffer rather than a Uint8Array view: the WebAuthn types
// require a buffer that cannot be a SharedArrayBuffer, and a view over
// ArrayBufferLike does not satisfy that.
function base64UrlToBytes(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4))
  const buffer = new ArrayBuffer(binary.length)
  const bytes = new Uint8Array(buffer)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return buffer
}

function bytesToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// The server's JSON shape for the two option payloads. Only the fields that
// need converting to ArrayBuffers are named; the rest pass through untouched
// so a future option (hints, extensions) needs no change here.
interface CredentialDescriptorJSON {
  id: string
  type: string
  transports?: string[]
}

interface CreationOptionsJSON extends Record<string, unknown> {
  challenge: string
  user: { id: string; name: string; displayName: string }
  excludeCredentials?: CredentialDescriptorJSON[]
}

interface RequestOptionsJSON extends Record<string, unknown> {
  challenge: string
  allowCredentials?: CredentialDescriptorJSON[]
}

function toDescriptors(list?: CredentialDescriptorJSON[]): PublicKeyCredentialDescriptor[] | undefined {
  if (!list) return undefined
  return list.map((d) => ({
    id: base64UrlToBytes(d.id),
    type: d.type as PublicKeyCredentialType,
    ...(d.transports ? { transports: d.transports as AuthenticatorTransport[] } : {}),
  }))
}

/** Raised when the person dismissed the browser's passkey prompt. */
export class PasskeyCancelled extends Error {
  constructor() {
    super('Passkey prompt dismissed')
    this.name = 'PasskeyCancelled'
  }
}

// A cancelled prompt is a decision, not a failure, and must never be
// reported as a broken passkey or silently retried — the spec surfaces both
// "user said no" and "nothing matched" as NotAllowedError.
function isCancellation(error: unknown): boolean {
  return error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')
}

/**
 * Registers a new passkey for the signed-in user.
 *
 * `name` is the operator's own label for the credential and travels in the
 * query string, because the request body has to be exactly the attestation
 * the authenticator produced for the server to verify it.
 */
export async function registerPasskey(name: string): Promise<void> {
  if (!isWebAuthnSupported()) {
    throw new Error('This browser does not support passkeys.')
  }

  const options = await api.post<CreationOptionsJSON>('/auth/webauthn/register/options')

  let credential: PublicKeyCredential | null
  try {
    credential = (await navigator.credentials.create({
      publicKey: {
        ...(options as unknown as PublicKeyCredentialCreationOptions),
        challenge: base64UrlToBytes(options.challenge),
        user: {
          ...options.user,
          id: base64UrlToBytes(options.user.id),
        },
        excludeCredentials: toDescriptors(options.excludeCredentials),
      },
    })) as PublicKeyCredential | null
  } catch (error) {
    if (isCancellation(error)) throw new PasskeyCancelled()
    throw error
  }
  if (!credential) throw new PasskeyCancelled()

  const response = credential.response as AuthenticatorAttestationResponse
  await api.post(`/auth/webauthn/register/verify?name=${encodeURIComponent(name)}`, {
    id: credential.id,
    rawId: bytesToBase64Url(credential.rawId),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: {
      clientDataJSON: bytesToBase64Url(response.clientDataJSON),
      attestationObject: bytesToBase64Url(response.attestationObject),
    },
  })
}

export interface PasskeyLoginResult {
  session_token: string
  user: { user_id: string; email: string }
}

/**
 * Signs in with a passkey.
 *
 * No email is collected: the ceremony is discoverable, so the authenticator
 * names the account at the end. Asking for an address first would answer
 * "does this account exist" to anyone who asked — the same leak the
 * magic-link endpoint is careful to avoid.
 */
export async function loginWithPasskey(): Promise<PasskeyLoginResult> {
  if (!isWebAuthnSupported()) {
    throw new Error('This browser does not support passkeys.')
  }

  const options = await api.post<RequestOptionsJSON>('/auth/webauthn/login/options')

  let assertion: PublicKeyCredential | null
  try {
    assertion = (await navigator.credentials.get({
      publicKey: {
        ...(options as unknown as PublicKeyCredentialRequestOptions),
        challenge: base64UrlToBytes(options.challenge),
        allowCredentials: toDescriptors(options.allowCredentials),
      },
    })) as PublicKeyCredential | null
  } catch (error) {
    if (isCancellation(error)) throw new PasskeyCancelled()
    throw error
  }
  if (!assertion) throw new PasskeyCancelled()

  const response = assertion.response as AuthenticatorAssertionResponse
  return api.post<PasskeyLoginResult>('/auth/webauthn/login/verify', {
    id: assertion.id,
    rawId: bytesToBase64Url(assertion.rawId),
    type: assertion.type,
    clientExtensionResults: assertion.getClientExtensionResults(),
    response: {
      clientDataJSON: bytesToBase64Url(response.clientDataJSON),
      authenticatorData: bytesToBase64Url(response.authenticatorData),
      signature: bytesToBase64Url(response.signature),
      userHandle: response.userHandle ? bytesToBase64Url(response.userHandle) : null,
    },
  })
}

export interface Passkey {
  credential_id: string
  name: string
  transports?: string[]
  backed_up: boolean
  created_at: string
  last_used_at?: string
}

export function listPasskeys(): Promise<Passkey[]> {
  return api.get<Passkey[]>('/auth/webauthn/credentials')
}

export function deletePasskey(credentialId: string): Promise<void> {
  return api.delete(`/auth/webauthn/credentials/${encodeURIComponent(credentialId)}`)
}

export { ApiError }
