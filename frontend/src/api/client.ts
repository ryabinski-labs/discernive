import { router } from '../router'
import { useSessionStore } from '../stores/session'

/**
 * The single fetch client for the whole app. It owns the base URL, the auth
 * header, 401 → logout-and-redirect handling, and error normalisation.
 *
 * Nothing outside this file may call fetch() directly (see
 * docs/CONVENTIONS.md § Frontend: "The API client centralises fetch, auth
 * headers, refresh and 401 redirect. No bare fetch in components.").
 */

const BASE_URL = (import.meta.env.VITE_API_URL ?? '/api').replace(/\/+$/, '')

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

export interface ApiRequestOptions {
  method?: HttpMethod
  body?: unknown
  query?: Record<string, string | number | boolean | undefined>
  signal?: AbortSignal
}

export interface ApiErrorBody {
  error?: {
    code?: string
    message?: string
    details?: unknown
  }
}

/** Normalised shape for every failure — network, parse, or the backend's
 *  `{"error":{"code","message","details"}}` envelope (see
 *  docs/CONVENTIONS.md § Error handling). Components branch on `code`, never
 *  on the HTTP status text or a parsed body shape of their own. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: unknown

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

function buildUrl(path: string, query?: ApiRequestOptions['query']): string {
  const url = new URL(`${BASE_URL}${path.startsWith('/') ? path : `/${path}`}`, window.location.origin)
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }
  }
  // Local development uses the same-origin /api proxy. Production injects an
  // absolute API origin, which must be retained instead of being reduced back
  // to the SPA's origin.
  return BASE_URL.startsWith('/') ? url.pathname + url.search : url.toString()
}

async function parseBody(response: Response): Promise<unknown> {
  if (response.status === 204) return undefined

  const text = await response.text()
  if (!text) return undefined

  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError(
      response.status,
      'invalid_response',
      'The server returned a response that could not be read.',
    )
  }
}

async function request<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const session = useSessionStore()

  const headers = new Headers({ Accept: 'application/json' })
  if (options.body !== undefined) headers.set('Content-Type', 'application/json')
  if (session.accessToken) headers.set('Authorization', `Bearer ${session.accessToken}`)

  let response: Response
  try {
    response = await fetch(buildUrl(path, options.query), {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    })
  } catch {
    throw new ApiError(0, 'network_error', 'Unable to reach the server. Check your connection and try again.')
  }

  // /auth/* endpoints (magic-link request/verify) 401 for reasons that have
  // nothing to do with an existing session expiring — a bad, reused or
  // expired magic-link token, most often — so they're exempt from the
  // generic "your session has expired, redirect to /login" handling below.
  // Applying it there would force-navigate a user off /auth/verify (and
  // clear a session they don't have yet) before LoginPage/VerifyPage ever
  // gets to read the server's actual error and show it via ErrorBanner.
  const isAuthEndpoint = path.startsWith('/auth/')

  if (response.status === 401 && !isAuthEndpoint) {
    session.clearSession()
    const current = router.currentRoute.value
    if (current.name !== 'login') {
      void router.push({ name: 'login', query: { redirect: current.fullPath } })
    }
    throw new ApiError(401, 'unauthorized', 'Your session has expired. Please sign in again.')
  }

  const body = await parseBody(response)

  if (!response.ok) {
    const errorBody = body as ApiErrorBody | undefined
    throw new ApiError(
      response.status,
      errorBody?.error?.code ?? 'unknown_error',
      errorBody?.error?.message ?? `Request failed with status ${response.status}.`,
      errorBody?.error?.details,
    )
  }

  return body as T
}

/**
 * Opens `GET <path>` and returns the raw, unparsed `Response` for a caller
 * that needs to read its body as a stream (LiveRunPage's SSE activity feed
 * — `GET /runs/{id}/events`) rather than as one JSON document. Shares
 * `request()`'s base URL, auth header and 401 → logout-and-redirect
 * handling so this remains the one place anything in the app calls
 * `fetch()` (docs/CONVENTIONS.md § Frontend), even for a streamed
 * response. Never parses the body — a `text/event-stream` response has no
 * single JSON document to parse, and the caller owns reading its
 * `ReadableStream` frame by frame.
 */
async function stream(
  path: string,
  options: Omit<ApiRequestOptions, 'method' | 'body'> = {},
): Promise<Response> {
  const session = useSessionStore()

  const headers = new Headers({ Accept: 'text/event-stream' })
  if (session.accessToken) headers.set('Authorization', `Bearer ${session.accessToken}`)

  let response: Response
  try {
    response = await fetch(buildUrl(path, options.query), {
      method: 'GET',
      headers,
      signal: options.signal,
    })
  } catch {
    throw new ApiError(0, 'network_error', 'Unable to reach the server. Check your connection and try again.')
  }

  if (response.status === 401) {
    session.clearSession()
    const current = router.currentRoute.value
    if (current.name !== 'login') {
      void router.push({ name: 'login', query: { redirect: current.fullPath } })
    }
    throw new ApiError(401, 'unauthorized', 'Your session has expired. Please sign in again.')
  }

  if (!response.ok) {
    const body = await parseBody(response)
    const errorBody = body as ApiErrorBody | undefined
    throw new ApiError(
      response.status,
      errorBody?.error?.code ?? 'unknown_error',
      errorBody?.error?.message ?? `Request failed with status ${response.status}.`,
      errorBody?.error?.details,
    )
  }

  return response
}

export const api = {
  get: <T>(path: string, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...options, method: 'GET' }),

  stream,

  post: <T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...options, method: 'POST', body }),

  patch: <T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...options, method: 'PATCH', body }),

  put: <T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...options, method: 'PUT', body }),

  // `body` is allowed here (unlike GET) because DELETE /capabilities/{capId}
  // (ui-capability-map AC1) takes a required-reason JSON body — the soft-
  // removal reason has nowhere else to travel on a DELETE request.
  delete: <T>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, 'method' | 'body'>) =>
    request<T>(path, { ...options, method: 'DELETE', body }),
}
