import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { useSessionStore } from '../../stores/session'
import FindingsListPage from '../FindingsListPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function finding(overrides: Record<string, unknown> = {}) {
  return {
    id: 'proj-1::fp-1',
    capability_key: 'api:/checkout:apply-promo',
    dimension: 'functional',
    severity: 'high',
    title: 'Promo code silently ignored on checkout',
    user_impact: 'x',
    location: { kind: 'endpoint', value: 'POST /v1/checkout' },
    expected_behavior: 'x',
    observed_behavior: 'x',
    reproduction_steps: ['step 1'],
    evidence: [{ kind: 'log', ref: 'evidence-ref-1' }],
    recommendation: { summary: 'fix it', location: 'backend/x.go:1' },
    source: 'reproduced',
    ...overrides,
  }
}

function listResponse(scored: unknown[] = [finding()], unconfirmed: unknown[] = []) {
  return { findings: scored, unconfirmed_findings: { count: unconfirmed.length, findings: unconfirmed } }
}

async function mountList(query: Record<string, string> = {}, runId = 'run-1') {
  const session = useSessionStore()
  session.setSession('token', { id: 'u1', email: 'operator@example.com' })

  const router = createRouter({ history: createMemoryHistory(), routes })
  const search = new URLSearchParams(query).toString()
  await router.push(`/runs/${runId}/findings${search ? `?${search}` : ''}`)
  await router.isReady()
  const wrapper = mount(FindingsListPage, { global: { plugins: [router] } })
  return { wrapper, router }
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('FindingsListPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  it('fetches GET /runs/{id}/findings with the dimension/severity/capability filters from the URL', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse()))
    await mountList({ dimension: 'functional', severity: 'high', capability_id: 'api:/checkout:apply-promo' })
    await flushPromises()

    const requestedUrl = String(fetchSpy.mock.calls[0]?.[0])
    expect(requestedUrl).toContain('/runs/run-1/findings')
    expect(requestedUrl).toContain('dimension=functional')
    expect(requestedUrl).toContain('severity=high')
    expect(requestedUrl).toContain('capability_id=api%3A%2Fcheckout%3Aapply-promo')
  })

  it('renders each finding with a severity Badge, dimension and capability', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse()))
    const { wrapper } = await mountList()
    await flushPromises()

    expect(wrapper.text()).toContain('Promo code silently ignored on checkout')
    const badge = wrapper.find('.app-badge')
    expect(badge.exists()).toBe(true)
    expect(badge.text()).toBe('High')
    expect(wrapper.text()).toContain('api:/checkout:apply-promo')
  })

  it('links each row to the detail page with `back` carrying the exact current filtered URL — AC4', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse()))
    const { wrapper } = await mountList({ dimension: 'functional', severity: 'high' })
    await flushPromises()

    const link = wrapper.find('.findings-list__row-link')
    expect(link.exists()).toBe(true)
    const href = link.attributes('href') ?? ''
    expect(href).toContain('/findings/proj-1::fp-1')
    // Split on the *first* '?' only — the `back` value legitimately contains
    // its own '?' (it's a full path+query string), so a naive split('?')
    // would truncate it.
    const queryString = href.slice(href.indexOf('?') + 1)
    const backParam = new URLSearchParams(queryString).get('back')
    expect(backParam).toBe('/runs/run-1/findings?dimension=functional&severity=high')
  })

  it('renders unconfirmed observations in a separate "not classified as bugs" section — FR-3.3', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        200,
        listResponse(
          [],
          [
            finding({
              id: 'proj-1::fp-2',
              title: 'Occasional 500 that never reproduced',
              source: 'unconfirmed',
            }),
          ],
        ),
      ),
    )
    const { wrapper } = await mountList()
    await flushPromises()

    expect(wrapper.text()).toContain('Not classified as bugs')
    expect(wrapper.text()).toContain('FR-3.3')
    expect(wrapper.text()).toContain('Occasional 500 that never reproduced')
    expect(wrapper.find('.findings-list__unconfirmed').exists()).toBe(true)
  })

  it('shows a "clear filters" empty state when filters are active and nothing matches', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse([], [])))
    const { wrapper, router } = await mountList({ severity: 'critical' })
    await flushPromises()

    expect(wrapper.text()).toContain('No findings match these filters')
    const clearButton = wrapper.find('.findings-list__clear')
    expect(clearButton.exists()).toBe(true)
    await clearButton.trigger('click')
    await flushPromises()

    expect(router.currentRoute.value.query.severity).toBeUndefined()
  })

  it('shows a plain empty state with no active filters', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse([], [])))
    const { wrapper } = await mountList()
    await flushPromises()

    expect(wrapper.text()).toContain('No findings yet')
    expect(wrapper.find('.findings-list__clear').exists()).toBe(false)
  })

  it('disables the five out-of-scope dimension options (D3-D7) with a visible not-scored note', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse()))
    const { wrapper } = await mountList()
    await flushPromises()

    const select = wrapper.find('select')
    expect(select.exists()).toBe(true)
    const options = select.findAll('option')
    // Excludes SelectField's own disabled, hidden `value=""` placeholder
    // option ("All dimensions") — that one is disabled for an unrelated
    // reason (it's a non-selectable prompt, not an out-of-scope dimension)
    // and would otherwise pollute this assertion.
    const disabledValues = options
      .filter((o) => o.attributes('disabled') !== undefined && o.attributes('value') !== '')
      .map((o) => o.attributes('value'))
    expect(disabledValues.sort()).toEqual(
      ['usability', 'documentation', 'visual', 'performance', 'security'].sort(),
    )
    // functional/reliability (D1/D2, the two dimensions this run scores)
    // stay selectable.
    const functionalOption = options.find((o) => o.attributes('value') === 'functional')
    const reliabilityOption = options.find((o) => o.attributes('value') === 'reliability')
    expect(functionalOption?.attributes('disabled')).toBeUndefined()
    expect(reliabilityOption?.attributes('disabled')).toBeUndefined()

    expect(wrapper.text()).toContain('not scored in this release')
  })

  it('shows an ErrorBanner when the request fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(404, { error: { code: 'not_found', message: 'Run not found.' } }),
    )
    const { wrapper } = await mountList()
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Run not found.')
  })

  it('offers no retry when the run does not exist', async () => {
    // A retry re-runs the same request for the same id and gets the same 404,
    // so the control cannot work — and a user reasonably reads its presence
    // as "this is transient, press it again". See utils/apiError.ts.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(404, { error: { code: 'not_found', message: 'The requested resource does not exist.' } }),
    )
    const { wrapper } = await mountList()
    await flushPromises()

    expect(wrapper.find('.error-banner').exists()).toBe(true)
    expect(wrapper.find('.error-banner__retry').exists()).toBe(false)
  })

  it('still offers retry when the failure could go away on its own', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(500, { error: { code: 'internal', message: 'internal server error' } }),
    )
    const { wrapper } = await mountList()
    await flushPromises()

    const retry = wrapper.find('.error-banner__retry')
    expect(retry.exists()).toBe(true)
    expect(retry.text()).toBe('Retry')
  })
})

// `?severity=bogus` used to flow straight through: the API accepted it, the
// page answered 200 with an empty list, and the Severity select rendered
// *blank*, because "bogus" matches no option. A typo was therefore
// indistinguishable from a genuine empty result, and the one control that
// could have explained the emptiness was the one showing nothing.
describe('FindingsListPage — filters the controls cannot show', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  it('does not send an unknown severity or dimension to the API', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse()))
    await mountList({ severity: 'bogus', dimension: 'nonsense' })
    await flushPromises()

    const requestedUrl = String(fetchSpy.mock.calls[0]?.[0])
    expect(requestedUrl).not.toContain('bogus')
    expect(requestedUrl).not.toContain('nonsense')
    expect(requestedUrl).not.toContain('severity=')
    expect(requestedUrl).not.toContain('dimension=')
  })

  it('says which filters were ignored instead of leaving a blank control', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse()))
    const { wrapper } = await mountList({ severity: 'bogus' })
    await flushPromises()

    expect(wrapper.text()).toContain('severity this page does not offer')
    const severitySelect = wrapper.findAll('select')[1]
    expect(severitySelect?.element.value).toBe('')
  })

  it('corrects the URL, so a copied link does not carry the typo onward', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse()))
    const { router } = await mountList({ severity: 'bogus', dimension: 'functional' })
    await flushPromises()

    expect(router.currentRoute.value.query.severity).toBeUndefined()
    // The valid one beside it is untouched — this drops what cannot be shown,
    // not the whole filter set.
    expect(router.currentRoute.value.query.dimension).toBe('functional')
  })

  it('keeps a dimension that is a real option but not selectable in this release', async () => {
    // D3-D7 are listed and disabled (they cannot be newly chosen), but they
    // are real dimensions with real labels and a select displays one fine.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse()))
    const { wrapper } = await mountList({ dimension: 'security' })
    await flushPromises()

    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('dimension=security')
    expect(wrapper.text()).not.toContain('does not offer')
  })

  it('says nothing when every filter is one the controls can show', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse()))
    const { wrapper } = await mountList({ severity: 'high', dimension: 'functional' })
    await flushPromises()

    expect(wrapper.text()).not.toContain('does not offer')
  })
})

// --- Stage 4: multi-select and the markdown brief --------------------------

describe('FindingsListPage selection and brief', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  /** Captures what the download control handed the browser, without a real
   *  save dialog. Returns the last file's name and contents. */
  function captureDownload() {
    const created: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
      void (blob as Blob).text().then((text) => created.push(text))
      return 'blob:mock'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clicked: HTMLAnchorElement[] = []
    const realClick = HTMLAnchorElement.prototype.click
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this)
    })
    return {
      texts: created,
      clicked,
      restore: () => {
        HTMLAnchorElement.prototype.click = realClick
      },
    }
  }

  it('starts with nothing selected and reports the count of what is on screen', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, listResponse([finding({ id: 'f1' }), finding({ id: 'f2' })])),
    )
    const { wrapper } = await mountList()
    await flushPromises()

    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(2)
    expect(wrapper.findAll('input[type="checkbox"]:checked')).toHaveLength(0)
    expect(wrapper.text()).toContain('2 findings')
  })

  it('ticks a row without navigating to it', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, listResponse([finding({ id: 'f1' }), finding({ id: 'f2' })])),
    )
    const { wrapper, router } = await mountList()
    await flushPromises()

    const box = wrapper.findAll('input[type="checkbox"]')[0]
    await box?.setValue(true)
    await flushPromises()

    expect(wrapper.text()).toContain('1 of 2 selected')
    // The row is activatable; ticking must not be a navigation.
    expect(router.currentRoute.value.name).toBe('findings-list')
  })

  it('selects and clears every visible row', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, listResponse([finding({ id: 'f1' }), finding({ id: 'f2' })])),
    )
    const { wrapper } = await mountList()
    await flushPromises()

    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Select all')
      ?.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('2 of 2 selected')

    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Clear selection')
      ?.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('2 findings')
  })

  it('downloads a markdown brief of everything on screen when nothing is ticked', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, listResponse([finding({ id: 'f1' }), finding({ id: 'f2', title: 'Second' })])),
    )
    const download = captureDownload()
    const { wrapper } = await mountList()
    await flushPromises()

    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('Download brief'))
      ?.trigger('click')
    await flushPromises()

    expect(download.clicked).toHaveLength(1)
    expect(download.clicked[0]?.download).toMatch(/^findings-run-1-all-\d{8}-\d{6}\.md$/)
    const text = download.texts[0] ?? ''
    expect(text).toContain('> 2 of 2 findings in this run.')
    expect(text).toContain('Promo code silently ignored on checkout')
    expect(text).toContain('Second')
    download.restore()
  })

  // The point of the whole feature: a brief of four ticked rows must never be
  // mistakable for a brief of the run.
  it('downloads only the ticked rows and says so in the scope line', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, listResponse([finding({ id: 'f1' }), finding({ id: 'f2', title: 'Second' })])),
    )
    const download = captureDownload()
    const { wrapper } = await mountList()
    await flushPromises()

    await wrapper.findAll('input[type="checkbox"]')[0]?.setValue(true)
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('Download brief'))
      ?.trigger('click')
    await flushPromises()

    expect(download.clicked[0]?.download).toMatch(/^findings-run-1-selection-1-/)
    const text = download.texts[0] ?? ''
    expect(text).toContain('> 1 of 2 findings, selected by hand.')
    expect(text).toContain('it is not the run’s complete finding set')
    expect(text).toContain('Promo code silently ignored on checkout')
    expect(text).not.toContain('Second')
    download.restore()
  })

  it('names the active filters in the brief it produces', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, listResponse()))
    const download = captureDownload()
    const { wrapper } = await mountList({ severity: 'high', dimension: 'functional' })
    await flushPromises()

    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('Download brief'))
      ?.trigger('click')
    await flushPromises()

    const text = download.texts[0] ?? ''
    expect(text).toContain('Filters applied: dimension: Functional correctness, severity: high.')
    download.restore()
  })

  it('drops a tick for a finding the new filters excluded', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(200, listResponse([finding({ id: 'f1' }), finding({ id: 'f2' })])))
    const { wrapper, router } = await mountList()
    await flushPromises()

    await wrapper.findAll('input[type="checkbox"]')[1]?.setValue(true)
    await flushPromises()
    expect(wrapper.text()).toContain('1 of 2 selected')

    // The narrower filter returns only f1; the tick on f2 must not survive it,
    // or the brief would carry a row the reader cannot see.
    fetchSpy.mockResolvedValue(jsonResponse(200, listResponse([finding({ id: 'f1' })])))
    await router.replace('/runs/run-1/findings?severity=high')
    await flushPromises()

    expect(wrapper.text()).toContain('1 finding')
    expect(wrapper.findAll('input[type="checkbox"]:checked')).toHaveLength(0)
  })
})
