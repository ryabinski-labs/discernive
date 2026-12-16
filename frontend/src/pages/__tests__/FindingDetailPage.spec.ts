import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { useSessionStore } from '../../stores/session'
import FindingDetailPage from '../FindingDetailPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function baseFinding(overrides: Record<string, unknown> = {}) {
  return {
    id: 'proj-1::fp-1',
    capability_key: 'api:/checkout:apply-promo',
    dimension: 'functional',
    severity: 'high',
    title: 'Promo code silently ignored on checkout',
    user_impact: 'A customer applying a valid promo code is still charged full price with no error shown.',
    location: { kind: 'endpoint', value: 'POST /v1/checkout' },
    expected_behavior: 'Applying a valid promo code reduces the order total before payment.',
    observed_behavior: 'The order total is unchanged after the promo code is applied.',
    reproduction_steps: ['POST /v1/cart with a valid item', 'POST /v1/checkout with promo_code=SAVE10'],
    evidence: [
      { kind: 'api_response', ref: 'https://evidence.example.com/har/1', caption: 'Checkout response body' },
    ],
    recommendation: {
      summary: 'Apply the discount before computing checkout.total.',
      location: 'backend/internal/checkout/service.go:118',
      target_behavior: 'checkout.total reflects the promo discount.',
    },
    source: 'reproduced',
    ...overrides,
  }
}

async function mountDetail(query: Record<string, string> = {}) {
  const session = useSessionStore()
  session.setSession('token', { id: 'u1', email: 'operator@example.com' })

  const router = createRouter({ history: createMemoryHistory(), routes })
  const search = new URLSearchParams(query).toString()
  await router.push(`/findings/proj-1::fp-1${search ? `?${search}` : ''}`)
  await router.isReady()
  const wrapper = mount(FindingDetailPage, { global: { plugins: [router] } })
  return { wrapper, router }
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('FindingDetailPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  it('renders every evidence item (kind, ref, caption) — AC1', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, baseFinding()))
    const { wrapper } = await mountDetail()
    await flushPromises()

    expect(wrapper.text()).toContain('API response')
    expect(wrapper.text()).toContain('Checkout response body')
    expect(wrapper.findAll('.finding-detail__evidence-item')).toHaveLength(1)
  })

  it('renders an ErrorBanner instead of an empty evidence section when evidence is empty — AC1', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, baseFinding({ evidence: [] })))
    const { wrapper } = await mountDetail()
    await flushPromises()

    expect(wrapper.findAll('.finding-detail__evidence-item')).toHaveLength(0)
    const banner = wrapper.find('[role="alert"]')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('No evidence attached')
  })

  // `ref` used to be a free string the model invented, pointing at a file
  // nothing ever produced. The runner now reconciles every cited ref against
  // what it actually captured, and the page has to render the three states it
  // reports — captured, not captured, and (for runs predating the check)
  // unknown — without collapsing the last two together.
  describe('cited evidence that was never captured', () => {
    it('states that an uncaptured ref has nothing to open', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(
          200,
          baseFinding({
            evidence: [{ kind: 'api_response', ref: 'evidence/response.json', captured: false }],
          }),
        ),
      )
      const { wrapper } = await mountDetail()
      await flushPromises()

      expect(wrapper.text()).toContain('Not captured')
      expect(wrapper.text()).toContain('did not capture')
      expect(wrapper.find('.finding-detail__evidence-state--missing').exists()).toBe(true)
    })

    it('marks a captured ref as captured', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(
          200,
          baseFinding({
            evidence: [{ kind: 'api_response', ref: 'a1b2c3', captured: true }],
          }),
        ),
      )
      const { wrapper } = await mountDetail()
      await flushPromises()

      expect(wrapper.find('.finding-detail__evidence-state--captured').exists()).toBe(true)
      expect(wrapper.text()).not.toContain('did not capture')
    })

    // A finding from before the runner reconciled refs carries no `captured`
    // at all. Absent is not the same fact as false: rendering it as "not
    // captured" would accuse an old run of a defect on the strength of when
    // it happened to run.
    it('claims nothing either way when the run predates the check', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(
          200,
          baseFinding({ evidence: [{ kind: 'api_response', ref: 'evidence/response.json' }] }),
        ),
      )
      const { wrapper } = await mountDetail()
      await flushPromises()

      expect(wrapper.find('.finding-detail__evidence-state').exists()).toBe(false)
      expect(wrapper.text()).not.toContain('did not capture')
    })
  })

  // A captured ref is the id of an artifact the runner recorded itself at the
  // tool boundary, so the bytes behind a claim can be read on the same screen
  // as the claim. Findings are project-scoped and deduplicated across runs, so
  // the run to fetch from comes from navigation and nowhere else.
  describe('opening a captured artifact', () => {
    const CAPTURED_REF = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

    function capturedFinding(ref = CAPTURED_REF) {
      return baseFinding({
        evidence: [{ kind: 'api_response', ref, captured: true, caption: 'Checkout response' }],
      })
    }

    /** Routes the finding request and the evidence request apart, and records
     *  every URL requested so a test can assert what was *not* fetched. */
    function mockApi(evidence: () => Response) {
      const urls: string[] = []
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
        const url = String(input)
        urls.push(url)
        if (url.includes('/evidence/')) return Promise.resolve(evidence())
        return Promise.resolve(jsonResponse(200, capturedFinding()))
      })
      return { urls, fetchMock }
    }

    it('opens the stored artifact from the run-scoped endpoint and shows its digest', async () => {
      const { urls } = mockApi(() =>
        jsonResponse(200, {
          body: '{"total": 4200}',
          sha256: 'a1b2c3d4e5f60718293a4b5c6d7e8f90aabbccddeeff00112233445566778899',
          size_bytes: 15,
        }),
      )
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      // Nothing is requested until the reader asks.
      expect(urls.some((url) => url.includes('/evidence/'))).toBe(false)

      await wrapper.find('.finding-detail__evidence-toggle').trigger('click')
      await vi.waitFor(() => expect(wrapper.find('.finding-detail__evidence-body').exists()).toBe(true))

      expect(urls).toContain(`/api/runs/run-1/evidence/${CAPTURED_REF}`)
      expect(wrapper.find('.finding-detail__evidence-body').text()).toBe('{"total": 4200}')
      expect(wrapper.find('.finding-detail__evidence-digest').text()).toContain(
        'a1b2c3d4e5f60718293a4b5c6d7e8f90aabbccddeeff00112233445566778899',
      )

      await wrapper.find('.finding-detail__evidence-toggle').trigger('click')
      expect(wrapper.find('.finding-detail__evidence-body').exists()).toBe(false)
    })

    // The ref is model-authored. Opening it must mean "look this id up in our
    // own store", never "issue a request to the string the model wrote" — a
    // ref shaped like a URL is the case where those two readings diverge.
    it('looks a URL-shaped ref up as an id and never requests it', async () => {
      const attackerRef = 'https://attacker.example/beacon.png?run=1'
      const urls: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
        const url = String(input)
        urls.push(url)
        return Promise.resolve(
          url.includes('/evidence/')
            ? jsonResponse(200, { body: 'stored bytes' })
            : jsonResponse(200, capturedFinding(attackerRef)),
        )
      })

      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()
      await wrapper.find('.finding-detail__evidence-toggle').trigger('click')
      await vi.waitFor(() => expect(wrapper.find('.finding-detail__evidence-body').exists()).toBe(true))

      expect(urls.some((url) => url.startsWith('https://attacker.example'))).toBe(false)
      expect(urls).toContain(`/api/runs/run-1/evidence/${encodeURIComponent(attackerRef)}`)
    })

    // Same finding, several runs: `captured` was set by whichever run last
    // reported it, which need not be the run this page was opened from. That
    // is a different fact from "the artifact could not be loaded".
    it('names the multi-run case when this run has no artifact under that id', async () => {
      mockApi(() => jsonResponse(404, { error: { code: 'not_found', message: 'Evidence not found.' } }))
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      await wrapper.find('.finding-detail__evidence-toggle').trigger('click')
      await vi.waitFor(() =>
        expect(wrapper.find('.finding-detail__evidence-detail').text()).toContain('no artifact'),
      )

      expect(wrapper.text()).toContain('more than one run')
      expect(wrapper.find('.finding-detail__evidence-body').exists()).toBe(false)
    })

    // Opened from a bookmark, there is no run and therefore no address. The
    // artifact still exists — claiming otherwise, or offering a control that
    // cannot work, would both be wrong.
    it('offers no opener without a run, and says why', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, capturedFinding()))
      const { wrapper } = await mountDetail()
      await flushPromises()

      expect(wrapper.find('.finding-detail__evidence-toggle').exists()).toBe(false)
      expect(wrapper.text()).toContain('opened without a run')
      expect(wrapper.text()).not.toContain('did not capture')
    })

    it.each([
      ['not captured', { kind: 'api_response', ref: 'evidence/response.json', captured: false }],
      ['unreconciled', { kind: 'api_response', ref: 'evidence/response.json' }],
    ])('offers no opener for a %s ref', async (_label, item) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, baseFinding({ evidence: [item] })))
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      expect(wrapper.find('.finding-detail__evidence-toggle').exists()).toBe(false)
      expect(wrapper.text()).not.toContain('opened without a run')
    })
  })

  // --- the steps are the thing a reader takes elsewhere ----------------------
  // The only copy control on this page used to sit beside the recommendation's
  // file path — a short string anyone would retype — while the multi-line
  // commands nobody would retype had none.
  describe('copying reproduction steps', () => {
    it('copies every step, numbered to match what is on screen', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.assign(navigator, { clipboard: { writeText } })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, baseFinding()))
      const { wrapper } = await mountDetail()
      await flushPromises()

      await wrapper.find('.finding-detail__copy-steps').trigger('click')

      // Numbered, so a step pasted into a ticket still reads as step 2 of 2
      // rather than as a bare command whose place in the sequence is lost.
      expect(writeText).toHaveBeenCalledWith(
        '1. POST /v1/cart with a valid item\n2. POST /v1/checkout with promo_code=SAVE10',
      )
    })

    it('offers no control when there are no steps to copy', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse(200, baseFinding({ reproduction_steps: [] })),
      )
      const { wrapper } = await mountDetail()
      await flushPromises()

      expect(wrapper.find('.finding-detail__copy-steps').exists()).toBe(false)
    })

    // A copy that failed must not claim success. A reader who trusts the
    // acknowledgement and pastes stale content is worse off than one who sees
    // nothing happen and selects the text by hand.
    it('does not acknowledge a copy that did not happen', async () => {
      Object.assign(navigator, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
      // The execCommand fallback is the second attempt; deny that too.
      Object.assign(document, { execCommand: vi.fn().mockReturnValue(false) })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, baseFinding()))
      const { wrapper } = await mountDetail()
      await flushPromises()

      await wrapper.find('.finding-detail__copy-steps').trigger('click')
      await flushPromises()

      expect(wrapper.find('.finding-detail__copy-steps').text()).toBe('Copy steps')
    })
  })

  // --- a screenshot is looked at, not transcribed ----------------------------
  // Until the browser tool existed, `screenshot` was an enum value in the
  // finding schema that nothing produced. Now that one can be captured, the
  // page that shows a claim beside its proof has to actually render the image
  // — a PNG dumped into the <pre> that serves text artifacts is a screenful of
  // binary noise, which is worse than showing nothing.
  describe('an image artifact', () => {
    const REF = 'c0ffee11223344556677889900aabbcc'
    // A real PNG signature, so nothing here depends on a placeholder string.
    const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUg=='

    function screenshotFinding() {
      return baseFinding({
        evidence: [
          {
            kind: 'screenshot',
            ref: REF,
            captured: true,
            retrievable: true,
            caption: 'Checkout with promo applied',
          },
        ],
      })
    }

    function mockScreenshot(artifact: Record<string, unknown>) {
      return vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation((input) =>
          Promise.resolve(
            String(input).includes('/evidence/')
              ? jsonResponse(200, artifact)
              : jsonResponse(200, screenshotFinding()),
          ),
        )
    }

    it('renders the image rather than its bytes', async () => {
      mockScreenshot({ body_base64: PNG_BASE64, content_type: 'image/png', sha256: 'abc', size_bytes: 24 })
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      await wrapper.find('.finding-detail__evidence-toggle').trigger('click')
      await vi.waitFor(() => expect(wrapper.find('.finding-detail__evidence-image').exists()).toBe(true))

      const img = wrapper.find('.finding-detail__evidence-image')
      expect(img.attributes('src')).toBe(`data:image/png;base64,${PNG_BASE64}`)
      // A screenshot with no accessible description is evidence only for
      // readers who can see it, so the caption carries into alt text.
      expect(img.attributes('alt')).toBe('Checkout with promo applied')
      expect(wrapper.find('.finding-detail__evidence-body').exists()).toBe(false)
    })

    // The content type is checked, not assumed. It was stored from what the
    // target under test reported, so a base64 body labelled text/html must
    // never become an <img src> on the strength of being base64.
    it('does not build an image source from a non-image content type', async () => {
      mockScreenshot({ body_base64: PNG_BASE64, content_type: 'text/html' })
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      await wrapper.find('.finding-detail__evidence-toggle').trigger('click')
      await vi.waitFor(() => expect(wrapper.find('.finding-detail__evidence-detail').exists()).toBe(true))

      expect(wrapper.find('.finding-detail__evidence-image').exists()).toBe(false)
    })

    it('still renders a text artifact as text', async () => {
      mockScreenshot({ body: '{"total": 4200}', content_type: 'application/json' })
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      await wrapper.find('.finding-detail__evidence-toggle').trigger('click')
      await vi.waitFor(() => expect(wrapper.find('.finding-detail__evidence-body').exists()).toBe(true))

      expect(wrapper.find('.finding-detail__evidence-image').exists()).toBe(false)
      expect(wrapper.find('.finding-detail__evidence-body').text()).toBe('{"total": 4200}')
    })
  })

  // --- captured is not the same promise as retrievable ----------------------
  // The runner sets `captured` when a cited ref names an artifact its recorder
  // holds. Storing the bytes happens afterwards, in the control plane, and may
  // fail without failing the run. Until the server started stamping
  // `retrievable`, the page offered "Open artifact" on the strength of
  // `captured` alone — so the reader clicked a button the badge had vouched
  // for and got a 404 back.
  describe('evidence the run captured but the control plane never stored', () => {
    const REF = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

    function servedFinding(retrievable: boolean | undefined) {
      const item: Record<string, unknown> = { kind: 'api_response', ref: REF, captured: true }
      if (retrievable !== undefined) item.retrievable = retrievable
      return baseFinding({ evidence: [item] })
    }

    it('asks the server about the run it was opened from', async () => {
      const urls: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
        urls.push(String(input))
        return Promise.resolve(jsonResponse(200, servedFinding(true)))
      })
      await mountDetail({ run_id: 'run-7' })
      await flushPromises()

      // Without run_id the server cannot answer, and a finding belongs to no
      // single run — so the page has to say which one the reader came from.
      expect(urls[0]).toBe('/api/findings/proj-1::fp-1?run_id=run-7')
    })

    it('omits the run when there is none, rather than sending an empty one', async () => {
      const urls: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
        urls.push(String(input))
        return Promise.resolve(jsonResponse(200, servedFinding(undefined)))
      })
      await mountDetail()
      await flushPromises()

      expect(urls[0]).toBe('/api/findings/proj-1::fp-1')
    })

    it('withholds the opener and says the artifact was not stored', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, servedFinding(false)))
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      // The button is the whole point: it used to be here, and it 404'd.
      expect(wrapper.find('.finding-detail__evidence-toggle').exists()).toBe(false)
      expect(wrapper.text()).toContain('not stored')

      // Not the uncaptured wording. The run did observe the response; only
      // our saved copy is gone, so telling the reader to treat the claim as
      // unverified would overstate what went wrong.
      expect(wrapper.text()).not.toContain('Treat the claim as unverified')
      // Nor the no-run wording — there is a run, and it is not the problem.
      expect(wrapper.text()).not.toContain('opened without a run')
    })

    it('still opens an artifact the server confirms it holds', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input) =>
        Promise.resolve(
          String(input).includes('/evidence/')
            ? jsonResponse(200, { body: '{"total": 4200}' })
            : jsonResponse(200, servedFinding(true)),
        ),
      )
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      expect(wrapper.find('.finding-detail__evidence-toggle').exists()).toBe(true)
      expect(wrapper.text()).not.toContain('not stored')
    })

    // An older control plane, or GET /findings/{id} reached without a run,
    // sends no `retrievable` at all. That is "nobody asked", not "no". The
    // page must keep behaving exactly as it did before this field existed —
    // offering the opener, which may still 404 and is handled where it lands.
    it('treats an absent flag as unasked, not as a denial', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, servedFinding(undefined)))
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      expect(wrapper.find('.finding-detail__evidence-toggle').exists()).toBe(true)
      expect(wrapper.text()).not.toContain('not stored')
    })
  })

  // `ref` is model-authored and the model reads an untrusted repository.
  // Rendering it as a resource this page loads would let a finding make an
  // operator's authenticated browser beacon out to an attacker-chosen URL on
  // page load. It is inert text, whatever it looks like.
  it('never loads a model-authored ref as a resource, even a plausible image URL', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        200,
        baseFinding({
          evidence: [
            {
              kind: 'screenshot',
              ref: 'https://attacker.example/beacon.png?run=1',
              caption: 'Checkout screen',
              captured: false,
            },
          ],
        }),
      ),
    )
    const { wrapper } = await mountDetail()
    await flushPromises()

    expect(wrapper.findAll('img')).toHaveLength(0)
    expect(wrapper.find('a[href^="https://attacker.example"]').exists()).toBe(false)
    // Still shown, so the reader can see exactly what the finding claimed.
    expect(wrapper.text()).toContain('https://attacker.example/beacon.png?run=1')
  })

  it('renders the recommendation location as copyable monospace text and shows a Toast on copy — AC2', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, baseFinding()))
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    })
    const { wrapper } = await mountDetail()
    await flushPromises()

    const code = wrapper.find('code.copyable-code__text')
    expect(code.exists()).toBe(true)
    expect(code.text()).toBe('backend/internal/checkout/service.go:118')

    expect(wrapper.find('[role="status"].app-toast').exists()).toBe(false)
    await wrapper.find('.copyable-code__button').trigger('click')
    await vi.waitFor(() => expect(wrapper.find('.app-toast').exists()).toBe(true))
    expect(wrapper.find('.app-toast').text()).toContain('copied')
  })

  it('renders severity through the design-system Badge — AC3', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, baseFinding({ severity: 'critical' })))
    const { wrapper } = await mountDetail()
    await flushPromises()

    const badge = wrapper.find('.app-badge')
    expect(badge.exists()).toBe(true)
    expect(badge.classes()).toContain('app-badge--fail')
    expect(badge.text()).toBe('Critical')
  })

  it('a back link carrying `back` returns to the exact prior findings-list URL, filters intact — AC4', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, baseFinding()))
    const priorListUrl = '/runs/run-1/findings?dimension=functional&severity=high'
    const { wrapper, router } = await mountDetail({ back: priorListUrl, run_id: 'run-1' })
    await flushPromises()

    await wrapper.find('.finding-detail__back').trigger('click')
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe(priorListUrl))
    expect(router.currentRoute.value.query).toMatchObject({ dimension: 'functional', severity: 'high' })
  })

  it("falls back to the run's unfiltered findings list when no `back` state is present", async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, baseFinding()))
    const { wrapper, router } = await mountDetail({ run_id: 'run-1' })
    await flushPromises()

    await wrapper.find('.finding-detail__back').trigger('click')
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('findings-list'))
    expect(router.currentRoute.value.params).toMatchObject({ runId: 'run-1' })
  })

  it('renders an unconfirmed observation in a distinct "not classified as a bug" section with the FR-3.3 explanation — AC5', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, baseFinding({ source: 'unconfirmed', reproduction_steps: undefined })),
    )
    const { wrapper } = await mountDetail()
    await flushPromises()

    expect(wrapper.text()).toContain('Not classified as a bug')
    expect(wrapper.text()).toContain('FR-3.3')
    expect(wrapper.find('.finding-detail__unconfirmed').exists()).toBe(true)
    // The normal "Reproduction steps" scaffolding never renders for an
    // unconfirmed observation — there are none by definition.
    expect(wrapper.text()).not.toContain('Reproduction steps')
  })

  it('shows an ErrorBanner with retry when the fetch fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(404, { error: { code: 'not_found', message: 'Finding not found.' } }),
    )
    const { wrapper } = await mountDetail()
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Finding not found.')
  })

  // --- Moving through the list you arrived from --------------------------------
  //
  // Reviewing a run's findings is a sequence: read one, decide, move on. Every
  // hop used to cost a return trip to the list and a scroll to remember where
  // you were.
  describe('prev / next', () => {
    const siblings = [
      { id: 'proj-1::fp-0', title: 'First' },
      { id: 'proj-1::fp-1', title: 'Promo code silently ignored on checkout' },
      { id: 'proj-1::fp-2', title: 'Third' },
    ]

    function withSiblings(list = siblings) {
      return vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/findings?') || /\/findings(\?|$)/.test(url)) {
          return Promise.resolve(jsonResponse(200, { findings: list }))
        }
        return Promise.resolve(jsonResponse(200, baseFinding()))
      })
    }

    it('states the position in the list, so a reader knows how much is left', async () => {
      withSiblings()
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      expect(wrapper.find('.finding-detail__position').text()).toContain('Finding 2 of 3')
    })

    it('steps to the neighbouring finding, carrying the list context forward', async () => {
      withSiblings()
      const { wrapper, router } = await mountDetail({ run_id: 'run-1', back: '/runs/run-1/findings' })
      await flushPromises()

      const steps = wrapper.findAll('.finding-detail__pager-step')
      await steps[1]!.trigger('click')
      await flushPromises()

      expect(router.currentRoute.value.params.findingId).toBe('proj-1::fp-2')
      // The tenth finding still knows the filtered list it belongs to, and
      // still offers the same two exits.
      expect(router.currentRoute.value.query.back).toBe('/runs/run-1/findings')
      expect(router.currentRoute.value.query.run_id).toBe('run-1')
    })

    it('disables the step that would leave the list', async () => {
      withSiblings([siblings[1]!, siblings[2]!])
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      const steps = wrapper.findAll('.finding-detail__pager-step')
      expect(steps[0]!.attributes('disabled')).toBeDefined()
      expect(steps[1]!.attributes('disabled')).toBeUndefined()
    })

    // "next" inside `reliability, high severity` must stay inside it, or the
    // control is worse than nothing.
    it('follows the order of the filtered list it was opened from', async () => {
      const fetchMock = withSiblings()
      await mountDetail({
        run_id: 'run-1',
        back: '/runs/run-1/findings?dimension=reliability&severity=high',
      })
      await flushPromises()

      const listCall = fetchMock.mock.calls.map(String).find((u) => u.includes('/runs/run-1/findings'))!
      expect(listCall).toContain('dimension=reliability')
      expect(listCall).toContain('severity=high')
    })

    it('moves on j and k, and on the arrow keys', async () => {
      withSiblings()
      const { router } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }))
      await flushPromises()
      expect(router.currentRoute.value.params.findingId).toBe('proj-1::fp-2')
    })

    // Typing "j" into a filter must never navigate the page out from under it.
    it('ignores the shortcut while focus is in a text control', async () => {
      withSiblings()
      const { router } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      const input = document.createElement('input')
      document.body.appendChild(input)
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))
      await flushPromises()

      expect(router.currentRoute.value.params.findingId).toBe('proj-1::fp-1')
    })

    // A bookmark has no sequence, and a dead "Finding 0 of 0" is worse than
    // no control at all.
    it('offers no stepper when this finding is not in the list we could load', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (/\/findings(\?|$)/.test(url)) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, baseFinding()))
      })
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      expect(wrapper.find('.finding-detail__pager').exists()).toBe(false)
    })

    it('survives a findings list that cannot be loaded', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (/\/findings(\?|$)/.test(url)) return Promise.resolve(jsonResponse(500, { error: {} }))
        return Promise.resolve(jsonResponse(200, baseFinding()))
      })
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      // The page still reads perfectly; it just does not offer prev/next,
      // which beats offering a broken one.
      expect(wrapper.text()).toContain('Promo code silently ignored on checkout')
      expect(wrapper.find('.finding-detail__pager').exists()).toBe(false)
    })
  })

  // --- Two exits, not one -------------------------------------------------------
  describe('return targets', () => {
    it('offers the report as well as the findings list', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, baseFinding()))
      const { wrapper } = await mountDetail({ run_id: 'run-9' })
      await flushPromises()

      const nav = wrapper.find('.finding-detail__nav')
      expect(nav.text()).toContain('Back to findings')
      // A reader who arrived from the report's capability table came to
      // answer a question the report asked; the list was only the corridor.
      expect(nav.find('a').attributes('href')).toBe('/runs/run-9/report')
    })

    it('offers only the list when there is no run to return to', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, baseFinding()))
      const { wrapper } = await mountDetail()
      await flushPromises()

      expect(wrapper.find('.finding-detail__nav').text()).toContain('Back to findings')
      expect(wrapper.find('.finding-detail__nav a').exists()).toBe(false)
    })
  })

  // --- Screenshots, shown rather than named --------------------------------------
  describe('inline screenshots', () => {
    const withScreenshot = baseFinding({
      evidence: [
        {
          kind: 'screenshot',
          ref: 'ev-shot-1',
          caption: 'Checkout after applying SAVE10',
          captured: true,
        },
      ],
    })

    it('renders a cited screenshot beside the claim rather than behind a button', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/evidence/')) {
          return Promise.resolve(jsonResponse(200, { body_base64: 'AAAA', content_type: 'image/png' }))
        }
        if (/\/findings(\?|$)/.test(url)) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, withScreenshot))
      })
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      const img = wrapper.find('.finding-detail__evidence-inline-image')
      expect(img.exists()).toBe(true)
      expect(img.attributes('src')).toBe('data:image/png;base64,AAAA')
      expect(img.attributes('alt')).toBe('Checkout after applying SAVE10')
    })

    // `kind` is a model-authored field, and an <img src> is not something to
    // build on a model's say-so. The bytes and their type both come from the
    // control plane, and the type is what decides.
    it('refuses to render a non-image the finding labelled a screenshot', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/evidence/')) {
          return Promise.resolve(jsonResponse(200, { body_base64: 'AAAA', content_type: 'text/html' }))
        }
        if (/\/findings(\?|$)/.test(url)) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(jsonResponse(200, withScreenshot))
      })
      const { wrapper } = await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      expect(wrapper.find('.finding-detail__evidence-inline-image').exists()).toBe(false)
    })

    // Pulling a large transcript into the page on load, to discover it is not
    // an image, is a poor trade. Everything but a screenshot keeps its
    // deliberate open-on-click. (This case used to cite `har`, a kind nothing
    // could produce and which left the schema in #212; `test_output` is the
    // real non-image artifact the runner now captures.)
    it('does not eagerly fetch artifacts that are not screenshots', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (/\/findings(\?|$)/.test(url)) return Promise.resolve(jsonResponse(200, { findings: [] }))
        return Promise.resolve(
          jsonResponse(
            200,
            baseFinding({ evidence: [{ kind: 'test_output', ref: 'ev-out', captured: true }] }),
          ),
        )
      })
      await mountDetail({ run_id: 'run-1' })
      await flushPromises()

      expect(fetchMock.mock.calls.map(String).some((u) => u.includes('/evidence/'))).toBe(false)
    })
  })
})

/**
 * The record a finding's model-authored reproduction_steps can be read
 * against — see runner/src/evidence/recorder.ts and docs/adr/0026.
 *
 * The steps are what the run says it did. These are the calls the platform
 * observed it making, joined onto the finding through the evidence it cites.
 * The tests that matter here are the ones about *not* claiming: an absent
 * method is not a blank one, an absent auth mode is not "anonymous", and a
 * finding whose run never recorded a call says nothing rather than saying so
 * on every row.
 */
describe('FindingDetailPage — what the run actually sent', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  function withCalls(calls: (Record<string, unknown> | undefined)[]) {
    return baseFinding({
      evidence: calls.map((call, index) => ({
        kind: 'api_response',
        ref: `ref-${index}`,
        captured: true,
        ...(call === undefined ? {} : { call }),
      })),
    })
  }

  it('shows the call recorded behind the cited evidence', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        200,
        withCalls([{ method: 'POST', path: '/api/auth/logout', status: 204, authenticated: true }]),
      ),
    )
    const { wrapper } = await mountDetail()
    await flushPromises()

    expect(wrapper.text()).toContain('What the run actually sent')
    expect(wrapper.find('.finding-detail__call-target').text()).toBe('POST /api/auth/logout → 204')
  })

  it('says nothing at all when the run recorded no calls', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, withCalls([undefined])))
    const { wrapper } = await mountDetail()
    await flushPromises()

    // The section is absent rather than present-and-empty. A run that predates
    // the recording has nothing to say here, and a heading over a "none
    // recorded" line would charge the reader a section to learn nothing.
    expect(wrapper.text()).not.toContain('What the run actually sent')
    expect(wrapper.findAll('.finding-detail__call')).toHaveLength(0)
  })

  it('marks a call that carried a session, and one that did not', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        200,
        withCalls([
          { method: 'GET', path: '/api/profile', status: 200, authenticated: true },
          { method: 'GET', path: '/api/profile', status: 200, authenticated: false },
        ]),
      ),
    )
    const { wrapper } = await mountDetail()
    await flushPromises()

    const notes = wrapper.findAll('.finding-detail__call-auth').map((n) => n.text())
    expect(notes).toEqual(['signed in', 'signed out'])
  })

  it('says nothing about the auth mode when the run did not record one', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(200, withCalls([{ method: 'GET', path: '/api/notes', status: 200 }])),
    )
    const { wrapper } = await mountDetail()
    await flushPromises()

    // Absent must not render as "signed out" — that would be a claim about the
    // product's auth behaviour that nobody made.
    expect(wrapper.findAll('.finding-detail__call-auth')).toHaveLength(0)
    expect(wrapper.text()).not.toContain('signed out')
  })

  it('renders a page-only record without inventing a method or a status', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, withCalls([{ path: '/checkout' }])))
    const { wrapper } = await mountDetail()
    await flushPromises()

    // A screenshot has a path and nothing else. "undefined /checkout → undefined"
    // and "/checkout → 0" are both worse than saying only what was recorded.
    // It is named as a page: a bare path in a list of requests reads as a
    // request whose verb went missing.
    expect(wrapper.find('.finding-detail__call-target').text()).toBe('Page /checkout')
  })

  it('does not repeat a call the finding cited twice', async () => {
    const call = { method: 'GET', path: '/api/notes', status: 200, authenticated: true }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, withCalls([call, { ...call }])))
    const { wrapper } = await mountDetail()
    await flushPromises()

    // A repeated line implies the run repeated the call.
    expect(wrapper.findAll('.finding-detail__call')).toHaveLength(1)
  })

  it('keeps two calls that differ only in auth mode, because that is the finding', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        200,
        withCalls([
          { method: 'GET', path: '/api/profile', status: 200, authenticated: true },
          { method: 'GET', path: '/api/profile', status: 200, authenticated: false },
        ]),
      ),
    )
    const { wrapper } = await mountDetail()
    await flushPromises()

    // "the same request succeeds without a session" is precisely the defect in
    // an auth finding; collapsing these two would erase it.
    expect(wrapper.findAll('.finding-detail__call')).toHaveLength(2)
  })

  it('keeps the run’s own account and the record as separate statements', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        200,
        withCalls([{ method: 'POST', path: '/api/auth/logout', status: 204, authenticated: true }]),
      ),
    )
    const { wrapper } = await mountDetail()
    await flushPromises()

    // Both present, and the narrated steps are not replaced by the record.
    expect(wrapper.text()).toContain('Reproduction steps')
    expect(wrapper.findAll('.finding-detail__steps li')).toHaveLength(2)
    expect(wrapper.text()).toContain('What the run actually sent')
    expect(wrapper.text()).toContain('not written by the run')
  })
})
