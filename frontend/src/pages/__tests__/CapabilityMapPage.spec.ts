import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { useSessionStore } from '../../stores/session'
import CapabilityMapPage from '../CapabilityMapPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function capability(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cap-1',
    capability_key: 'api:/checkout:apply-promo',
    name: 'Apply promo code at checkout',
    surface: 'api',
    entry_points: ['POST /v1/checkout/promo'],
    criticality: 'high',
    intended_behavior: 'A valid promo code reduces the order total.',
    acceptance_criteria: ['Promo reduces total'],
    provenance: 'auto',
    provenance_actor: 'system',
    provenance_at: '2026-08-01T12:00:00.000Z',
    removed: false,
    excluded_from_scoring: false,
    ...overrides,
  }
}

function mapResponse(
  overrides: {
    capabilities?: unknown[]
    edit_counts?: { added: number; edited: number; removed: number }
  } = {},
) {
  return {
    capabilities: overrides.capabilities ?? [capability()],
    edit_counts: overrides.edit_counts ?? { added: 0, edited: 0, removed: 0 },
  }
}

/** Routes a mocked fetch call by URL/method — CapabilityMapPage fans out to
 * GET /projects/{id}, GET /projects/{id}/capabilities, GET /projects/{id}/
 * runs (+ GET /runs/{id}/report if a completed run exists), and the
 * {capId}-addressed PATCH/DELETE/restore mutations. */
function routeFetch(handlers: {
  project?: unknown
  map?: unknown
  runs?: unknown[]
  reportsByRun?: Record<string, unknown>
  onPatch?: (capId: string, body: unknown) => Response
  onDelete?: (capId: string, body: unknown) => Response
  onRestore?: (capId: string) => Response
}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(init.body as string) : undefined

    if (method === 'GET' && /\/api\/projects\/[^/]+\/capabilities$/.test(url)) {
      return jsonResponse(200, handlers.map ?? mapResponse())
    }
    if (method === 'GET' && /\/api\/projects\/[^/]+\/runs$/.test(url)) {
      return jsonResponse(200, handlers.runs ?? [])
    }
    if (method === 'GET' && /\/api\/projects\/[^/]+$/.test(url)) {
      return jsonResponse(200, handlers.project ?? { project_id: 'proj-1', name: 'Acme API' })
    }
    const reportMatch = url.match(/\/api\/runs\/([^/]+)\/report$/)
    if (reportMatch && method === 'GET') {
      const r = handlers.reportsByRun?.[reportMatch[1]!]
      return r ? jsonResponse(200, r) : jsonResponse(404, { error: { message: 'not found' } })
    }
    const capMatch = url.match(/\/api\/capabilities\/([^/]+)$/)
    if (capMatch && method === 'PATCH') {
      return handlers.onPatch
        ? handlers.onPatch(capMatch[1]!, body)
        : jsonResponse(200, capability({ id: capMatch[1]!, ...(body as object) }))
    }
    if (capMatch && method === 'DELETE') {
      return handlers.onDelete
        ? handlers.onDelete(capMatch[1]!, body)
        : jsonResponse(
            200,
            capability({
              id: capMatch[1]!,
              removed: true,
              excluded_from_scoring: true,
              provenance: 'user_removed',
              provenance_actor: 'operator@example.com',
              exclusion_reason: (body as { reason?: string })?.reason,
            }),
          )
    }
    const restoreMatch = url.match(/\/api\/capabilities\/([^/]+)\/restore$/)
    if (restoreMatch && method === 'POST') {
      return handlers.onRestore
        ? handlers.onRestore(restoreMatch[1]!)
        : jsonResponse(200, capability({ id: restoreMatch[1]!, removed: false }))
    }
    return jsonResponse(404, { error: { message: `unhandled ${method} ${url}` } })
  })
}

async function mountCapabilityMap(projectId = 'proj-1') {
  const session = useSessionStore()
  session.setSession('token', { id: 'u1', email: 'operator@example.com' })

  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push(`/projects/${projectId}/capabilities`)
  await router.isReady()
  const wrapper = mount(CapabilityMapPage, { global: { plugins: [router] } })
  await flushPromises()
  return { wrapper, router }
}

describe('CapabilityMapPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  // --- AC1: removal requires a non-empty reason -----------------------------
  // AppModal renders via <Teleport to="body">, which moves its DOM outside
  // the mounted component's own element tree — @vue/test-utils' wrapper.find
  // only searches that tree, so modal content is asserted against
  // document.body directly here (the same real DOM Teleport actually moved
  // it into), not through `wrapper`.
  it('blocks removal with a validation message when the reason is empty, and never calls DELETE', async () => {
    const fetchMock = routeFetch({})
    const { wrapper } = await mountCapabilityMap()

    await wrapper.find('.capmap__cell--actions button').trigger('click')
    await flushPromises()
    expect(document.body.querySelector('.app-modal__dialog')).toBeTruthy()

    // Click Remove in the modal footer without typing a reason.
    const footerButtons = Array.from(document.body.querySelectorAll('.app-modal__footer button'))
    const removeButton = footerButtons.find((b) => b.textContent?.trim() === 'Remove')
    expect(removeButton).toBeTruthy()
    removeButton!.dispatchEvent(new Event('click', { bubbles: true }))
    await flushPromises()

    expect(document.body.textContent).toContain('A reason is required')
    expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit | undefined)?.method === 'DELETE')).toBe(
      false,
    )
  })

  // --- AC1: removed row stays visible, greyed/struck, tagged with reason+actor
  it('renders a removed capability greyed, struck-through, and tagged with its reason and actor', async () => {
    routeFetch({
      map: mapResponse({
        capabilities: [
          capability({
            id: 'cap-3',
            capability_key: 'cli:export:legacy',
            name: 'Legacy export command',
            surface: 'cli',
            removed: true,
            excluded_from_scoring: true,
            provenance: 'user_removed',
            provenance_actor: 'operator@example.com',
            exclusion_reason: 'Superseded by export v2.',
          }),
        ],
        edit_counts: { added: 0, edited: 0, removed: 1 },
      }),
    })
    const { wrapper } = await mountCapabilityMap()

    const row = wrapper.find('.capmap__row--removed')
    expect(row.exists()).toBe(true)
    expect(row.find('.capmap__name--struck').exists()).toBe(true)
    expect(row.text()).toContain('removed — excluded from scoring')
    expect(row.text()).toContain('Superseded by export v2.')
    expect(row.text()).toContain('operator@example.com')
  })

  // --- AC2: header counts come from the API, not a client recount ----------
  it('renders added/edited/removed counts from the API response', async () => {
    routeFetch({ map: mapResponse({ edit_counts: { added: 4, edited: 2, removed: 3 } }) })
    const { wrapper } = await mountCapabilityMap()

    const counts = wrapper.find('.capmap__edit-counts')
    expect(counts.exists()).toBe(true)
    expect(counts.text()).toContain('4')
    expect(counts.text()).toContain('2')
    expect(counts.text()).toContain('3')
  })

  // --- AC3: provenance cell copies the source location + shows a Toast -----
  it('copies the capability source location to the clipboard and shows a Toast on click', async () => {
    routeFetch({})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    })
    const { wrapper } = await mountCapabilityMap()

    const copyButton = wrapper.find('.capmap__cell--provenance button')
    expect(copyButton.exists()).toBe(true)
    await copyButton.trigger('click')
    await flushPromises()

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('POST /v1/checkout/promo')
    expect(wrapper.find('.app-toast').exists()).toBe(true)
    expect(wrapper.text()).toContain('Location copied')
  })

  // --- AC4: filter narrows rows in place, no navigation ---------------------
  it('narrows visible rows by text filter without any router navigation', async () => {
    routeFetch({
      map: mapResponse({
        capabilities: [
          capability({ id: 'cap-1', name: 'Apply promo code at checkout', surface: 'api' }),
          capability({ id: 'cap-2', capability_key: 'web:/login:sign-in', name: 'Sign in', surface: 'web' }),
        ],
      }),
    })
    const { wrapper, router } = await mountCapabilityMap()
    const pushSpy = vi.spyOn(router, 'push')

    expect(wrapper.findAll('[data-capability-key]')).toHaveLength(2)

    const filterInput = wrapper.find('input[type="search"]')
    await filterInput.setValue('sign-in')
    await flushPromises()

    const visible = wrapper.findAll('[data-capability-key]')
    expect(visible).toHaveLength(1)
    expect(visible[0]!.attributes('data-capability-key')).toBe('web:/login:sign-in')
    expect(pushSpy).not.toHaveBeenCalled()
  })

  it('narrows visible rows by surface selection without navigation', async () => {
    routeFetch({
      map: mapResponse({
        capabilities: [
          capability({ id: 'cap-1', name: 'Apply promo code at checkout', surface: 'api' }),
          capability({ id: 'cap-2', capability_key: 'web:/login:sign-in', name: 'Sign in', surface: 'web' }),
        ],
      }),
    })
    const { wrapper, router } = await mountCapabilityMap()
    const pushSpy = vi.spyOn(router, 'push')

    const surfaceSelect = wrapper.find('select')
    await surfaceSelect.setValue('web')
    await flushPromises()

    const visible = wrapper.findAll('[data-capability-key]')
    expect(visible).toHaveLength(1)
    expect(visible[0]!.attributes('data-capability-key')).toBe('web:/login:sign-in')
    expect(pushSpy).not.toHaveBeenCalled()
  })

  // --- AC5: StatusDot distinguishes tested/blocked/untested, removed never "pass"
  it('renders distinct StatusDot variants for tested, blocked and untested capabilities', async () => {
    routeFetch({
      map: mapResponse({
        capabilities: [
          capability({ id: 'cap-1', capability_key: 'api:/checkout:apply-promo', name: 'Apply promo' }),
          capability({ id: 'cap-2', capability_key: 'web:/login:sign-in', name: 'Sign in', surface: 'web' }),
          capability({ id: 'cap-3', capability_key: 'cli:export:run', name: 'Run export', surface: 'cli' }),
        ],
      }),
      runs: [{ run_id: 'run-1', status: 'completed' }],
      reportsByRun: {
        'run-1': {
          capabilities: [
            { capability_key: 'api:/checkout:apply-promo', status: 'tested' },
            { capability_key: 'web:/login:sign-in', status: 'blocked' },
          ],
        },
      },
    })
    const { wrapper } = await mountCapabilityMap()

    const rowFor = (key: string) => wrapper.find(`[data-capability-key="${key}"]`)
    expect(rowFor('api:/checkout:apply-promo').find('.status-dot--pass').exists()).toBe(true)
    expect(rowFor('web:/login:sign-in').find('.status-dot--blocked').exists()).toBe(true)
    // Never seen by the report -> untested (hollow ring), not silently "pass".
    expect(rowFor('cli:export:run').find('.status-dot--untested').exists()).toBe(true)
  })

  it('never renders a removed row with the passing StatusDot treatment, even if it was last tested passing', async () => {
    routeFetch({
      map: mapResponse({
        capabilities: [
          capability({
            id: 'cap-1',
            capability_key: 'api:/checkout:apply-promo',
            name: 'Apply promo',
            removed: true,
            excluded_from_scoring: true,
            provenance: 'user_removed',
            exclusion_reason: 'No longer offered.',
          }),
        ],
      }),
      runs: [{ run_id: 'run-1', status: 'completed' }],
      reportsByRun: {
        'run-1': { capabilities: [{ capability_key: 'api:/checkout:apply-promo', status: 'tested' }] },
      },
    })
    const { wrapper } = await mountCapabilityMap()

    const row = wrapper.find('[data-capability-key="api:/checkout:apply-promo"]')
    expect(row.find('.status-dot--pass').exists()).toBe(false)
    expect(row.find('.status-dot--untested').exists()).toBe(true)
  })

  // --- UX-8 sibling: blocked vs. user-excluded must never read the same ------
  it('labels a blocked capability distinctly from a soft-removed one, each with its own reason', async () => {
    routeFetch({
      map: mapResponse({
        capabilities: [
          capability({ id: 'cap-1', capability_key: 'api:/checkout:apply-promo', name: 'Apply promo' }),
          capability({
            id: 'cap-2',
            capability_key: 'web:/login:sign-in',
            name: 'Sign in',
            surface: 'web',
            removed: true,
            excluded_from_scoring: true,
            provenance: 'user_removed',
            provenance_actor: 'operator@example.com',
            exclusion_reason: 'Feature retired ahead of the v3 login redesign.',
          }),
        ],
        edit_counts: { added: 0, edited: 0, removed: 1 },
      }),
      runs: [{ run_id: 'run-1', status: 'completed' }],
      reportsByRun: {
        'run-1': {
          capabilities: [{ capability_key: 'api:/checkout:apply-promo', status: 'blocked' }],
          coverage_gaps: [
            {
              capability_key: 'api:/checkout:apply-promo',
              status: 'blocked',
              reason: 'Sandbox checkout API was unreachable for the full run.',
            },
          ],
        },
      },
    })
    const { wrapper } = await mountCapabilityMap()

    const blockedRow = wrapper.find('[data-capability-key="api:/checkout:apply-promo"]')
    const removedRow = wrapper.find('[data-capability-key="web:/login:sign-in"]')

    // Distinct labels and distinct reasons...
    expect(blockedRow.text()).toContain('blocked — could not be tested')
    expect(blockedRow.text()).toContain('Sandbox checkout API was unreachable for the full run.')
    expect(removedRow.text()).toContain('removed — excluded from scoring')
    expect(removedRow.text()).toContain('Feature retired ahead of the v3 login redesign.')

    // A blocked row also states, in so many words, that it does not count
    // toward the score (CONVENTIONS.md hard invariant 6) — a second,
    // distinct badge from "blocked — could not be tested" (why there's no
    // result) and from removed's own "excluded from scoring" copy (a
    // different, deliberate-removal provenance).
    expect(blockedRow.text()).toContain('excluded from the score')

    // ...never the other state's label.
    expect(blockedRow.text()).not.toContain('removed — excluded from scoring')
    expect(removedRow.text()).not.toContain('blocked — could not be tested')

    // Distinct tones, not just distinct copy — the blocked tag renders with
    // the "blocked" tone (violet octagon), the removed tag with "neutral"
    // (grey), never the other way around.
    expect(blockedRow.find('.capmap__blocked-tag .app-badge--blocked').exists()).toBe(true)
    expect(blockedRow.find('.capmap__removed-tag').exists()).toBe(false)
    expect(removedRow.find('.capmap__removed-tag .app-badge--neutral').exists()).toBe(true)
    expect(removedRow.find('.capmap__blocked-tag').exists()).toBe(false)
  })

  // --- an unreached capability is neither blocked nor untested --------------
  // Before the "unreached" status existed, a capability scored only on its
  // documentation fell through this page's status projection to "untested" —
  // the hollow ring that means "no run has looked at this yet". On the screen
  // an operator reads to decide what to fix, that is an instruction to start a
  // run, and starting the same run again produces the same gap. It must not
  // read as "Blocked" either: blocked means no usable result at all, while
  // this capability carries a documentation score.
  it('renders an unreached capability as "Not reached" — never untested, never blocked, never excluded', async () => {
    routeFetch({
      map: mapResponse({
        capabilities: [
          capability({
            id: 'cap-1',
            capability_key: 'mobile:android:checkout',
            name: 'Android checkout',
            surface: 'mobile',
          }),
          capability({ id: 'cap-2', capability_key: 'web:/login:sign-in', name: 'Sign in', surface: 'web' }),
        ],
      }),
      runs: [{ run_id: 'run-1', status: 'completed' }],
      reportsByRun: {
        'run-1': {
          capabilities: [
            { capability_key: 'mobile:android:checkout', status: 'unreached' },
            { capability_key: 'web:/login:sign-in', status: 'blocked' },
          ],
          coverage_gaps: [
            {
              capability_key: 'mobile:android:checkout',
              status: 'unreached',
              reason: 'mobile_unavailable: no device or emulator was available to this run.',
            },
            {
              capability_key: 'web:/login:sign-in',
              status: 'blocked',
              reason: 'No credentials were supplied for the sign-in surface.',
            },
          ],
        },
      },
    })
    const { wrapper } = await mountCapabilityMap()

    const unreachedRow = wrapper.find('[data-capability-key="mobile:android:checkout"]')
    const blockedRow = wrapper.find('[data-capability-key="web:/login:sign-in"]')

    // The stop-sign treatment, not the hollow "nothing has looked at this
    // yet" ring — but named "Not reached", including to a screen reader, so
    // the shared shape never becomes a shared word.
    expect(unreachedRow.find('.status-dot--blocked').exists()).toBe(true)
    expect(unreachedRow.find('.status-dot--untested').exists()).toBe(false)
    expect(unreachedRow.find('.status-dot--blocked').attributes('aria-label')).toBe('Not reached')
    expect(unreachedRow.text()).toContain('Not reached')

    // Its own tag, its own copy, and the coverage_gaps reason that says what
    // stopped the run — which this page dropped entirely while it kept only
    // the blocked gaps' reasons.
    expect(unreachedRow.find('.capmap__unreached-tag').exists()).toBe(true)
    expect(unreachedRow.text()).toContain('not reached — only its documentation was assessed')
    expect(unreachedRow.text()).toContain('mobile_unavailable')

    // "Excluded" is this product's word for a capability a person deliberately
    // removed. Printing it over one the platform failed to reach tells the
    // customer they made a decision they did not make.
    expect(unreachedRow.text()).not.toContain('Excluded')
    expect(unreachedRow.text()).not.toContain('excluded')
    expect(unreachedRow.find('.capmap__removed-tag').exists()).toBe(false)

    // ...and it is never folded into the blocked row's copy, which claims no
    // result exists at all.
    expect(unreachedRow.text()).not.toContain('Blocked')
    expect(unreachedRow.text()).not.toContain('blocked — could not be tested')
    expect(unreachedRow.find('.capmap__blocked-tag').exists()).toBe(false)

    // The blocked row keeps its own label and its own reason throughout.
    expect(blockedRow.find('.capmap__blocked-tag').exists()).toBe(true)
    expect(blockedRow.find('.capmap__unreached-tag').exists()).toBe(false)
    expect(blockedRow.text()).toContain('blocked — could not be tested')
    expect(blockedRow.text()).toContain('No credentials were supplied for the sign-in surface.')
  })

  // --- inline criticality editing -------------------------------------------
  it('PATCHes the new criticality when the inline select changes', async () => {
    const fetchMock = routeFetch({})
    const { wrapper } = await mountCapabilityMap()

    const criticalitySelect = wrapper.find('.capmap__criticality-select select')
    await criticalitySelect.setValue('low')
    await flushPromises()

    const patchCall = fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'PATCH')
    expect(patchCall).toBeTruthy()
    expect(JSON.parse((patchCall![1] as RequestInit).body as string)).toEqual({ criticality: 'low' })
  })
})
