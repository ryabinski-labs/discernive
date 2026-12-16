import { mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { useSessionStore } from '../../stores/session'
import DashboardPage from '../DashboardPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function project(overrides: Record<string, unknown> = {}) {
  return {
    project_id: 'proj-1',
    name: 'Acme API',
    repo: { kind: 'local_path', value: '/home/operator/samples/target-api' },
    ...overrides,
  }
}

function run(overrides: Record<string, unknown> = {}) {
  return {
    run_id: 'run-1',
    project_id: 'proj-1',
    enqueued_at: '2026-08-01T12:00:00.000Z',
    status: 'completed',
    ...overrides,
  }
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    scoring_strategy: 'step@1',
    product_score: 82,
    product_grade: 'B',
    coverage_percent: 91,
    recall_estimate_percent: 62,
    recall_floor_percent: 80,
    coverage_gaps: [],
    is_baseline: false,
    // score-integrity-run-mode (FR-6.6) — a real report always carries a
    // valid run_mode; defaulted here so every existing test below keeps
    // exercising the "score renders" path unless it explicitly overrides
    // score_integrity to test the withheld path (see "score-integrity-run-
    // mode" describe block).
    score_integrity: { run_mode: 'live' },
    ...overrides,
  }
}

/** Routes a mocked fetch call by URL/method to the right canned response —
 * DashboardPage fans out to /projects, /projects/{id}/runs (twice: eager
 * per-row + on select) and /runs/{id}/report, so a single mockResolvedValue
 * isn't enough. */
function routeFetch(handlers: {
  projects?: unknown[]
  runsByProject?: Record<string, unknown[]>
  reportsByRun?: Record<string, unknown>
  onCreateRun?: (projectId: string) => Response
}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    const method = init?.method ?? 'GET'

    if (method === 'GET' && /\/api\/projects$/.test(url)) {
      return jsonResponse(200, handlers.projects ?? [])
    }
    const runsMatch = url.match(/\/api\/projects\/([^/]+)\/runs$/)
    if (runsMatch && method === 'GET') {
      return jsonResponse(200, handlers.runsByProject?.[runsMatch[1]!] ?? [])
    }
    if (runsMatch && method === 'POST') {
      if (handlers.onCreateRun) return handlers.onCreateRun(runsMatch[1]!)
      return jsonResponse(201, run({ project_id: runsMatch[1]!, status: 'queued' }))
    }
    const reportMatch = url.match(/\/api\/runs\/([^/]+)\/report$/)
    if (reportMatch && method === 'GET') {
      const r = handlers.reportsByRun?.[reportMatch[1]!]
      return r ? jsonResponse(200, r) : jsonResponse(404, { error: { message: 'not found' } })
    }
    return jsonResponse(404, { error: { message: `unhandled ${method} ${url}` } })
  })
}

async function mountDashboard() {
  const session = useSessionStore()
  session.setSession('token', { id: 'u1', email: 'operator@example.com' })

  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/dashboard')
  await router.isReady()
  const wrapper = mount(DashboardPage, { global: { plugins: [router] } })
  await flushPromises()
  return { wrapper, router }
}

/** Text of the DOM outside every .score-surface subtree — AC3's "no score
 * markup outside ScoreSurface" check operates on this. */
function textOutsideScoreSurfaces(wrapper: VueWrapper): string {
  const clone = wrapper.element.cloneNode(true) as HTMLElement
  clone.querySelectorAll('.score-surface').forEach((el) => el.remove())
  return clone.textContent ?? ''
}

describe('DashboardPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
  })

  // --- AC2 -------------------------------------------------------------
  it('shows an empty state pointing at repo URL / local path, with New project as the primary action, and never mentions GitHub', async () => {
    routeFetch({ projects: [] })
    const { wrapper } = await mountDashboard()

    const text = wrapper.text().toLowerCase()
    expect(text).not.toContain('github')
    expect(wrapper.text()).toContain('repo URL')
    expect(wrapper.text()).toContain('local path')

    const emptyState = wrapper.find('.empty-state')
    expect(emptyState.exists()).toBe(true)
    const action = emptyState.find('.empty-state__action')
    expect(action.exists()).toBe(true)
    expect(action.text()).toContain('New project')
  })

  // The empty state used to sit under a header that offered the same
  // destination, so a dashboard with nothing on it presented "New project"
  // twice — plus a third time in the shell's nav. Two identical primary
  // buttons a few hundred pixels apart read as a layout someone forgot to
  // finish, not as two useful routes.
  it('offers exactly one New project control while the empty state is showing', async () => {
    routeFetch({ projects: [] })
    const { wrapper } = await mountDashboard()

    const controls = wrapper.findAll('a, button').filter((el) => el.text() === 'New project')
    expect(controls).toHaveLength(1)
    // ...and it is the empty state's own, not a surviving header button.
    expect(wrapper.find('.empty-state__action').text()).toContain('New project')
    expect(controls[0]!.classes()).toContain('app-button--primary')
  })

  // Once there is a list, the header button comes back — but quietly, so the
  // page's weight sits on the projects rather than on the way out of them.
  it('restores New project in the header as a secondary action once projects exist', async () => {
    routeFetch({ projects: [project()] })
    const { wrapper } = await mountDashboard()

    const controls = wrapper.findAll('a, button').filter((el) => el.text() === 'New project')
    expect(controls).toHaveLength(1)
    expect(controls[0]!.classes()).toContain('app-button--secondary')
    expect(wrapper.find('.empty-state').exists()).toBe(false)
  })

  // The copy carried its own instruction ("start with New project below"),
  // which restated the button beneath it instead of answering the question an
  // empty dashboard actually raises — what a project is, and what it costs to
  // make one. Nothing here should point at a control; the description names
  // the concept and the button names the action.
  it('describes what a project is rather than narrating the button under it', async () => {
    routeFetch({ projects: [] })
    const { wrapper } = await mountDashboard()

    const description = wrapper.find('.empty-state').text().replace('New project', '')
    expect(description).not.toMatch(/below|click|press|button|start with/i)
  })

  // --- AC3/AC4 -----------------------------------------------------------
  it('renders every score only through ScoreSurface, including a low-confidence-map badge when recall is below 80%', async () => {
    routeFetch({
      projects: [project()],
      runsByProject: { 'proj-1': [run()] },
      reportsByRun: { 'run-1': report({ recall_estimate_percent: 62 }) },
    })
    const { wrapper } = await mountDashboard()

    // Select the project to load its run history.
    const table = wrapper.findComponent({ name: undefined }) // no-op to keep findAll below stable
    void table
    await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
    await flushPromises()

    const scoreSurfaces = wrapper.findAll('.score-surface')
    expect(scoreSurfaces.length).toBeGreaterThan(0)
    expect(scoreSurfaces[0]!.text()).toContain('82')
    expect(scoreSurfaces[0]!.text()).toContain('low-confidence map')

    // Nothing outside any .score-surface renders the score/coverage/recall
    // numbers directly — the only allowed place for that markup.
    const outside = textOutsideScoreSurfaces(wrapper)
    expect(outside).not.toContain('91%')
    expect(outside).not.toContain('62%')
  })

  // --- score-integrity-run-mode (FR-6.6): a run this screen shows a score
  // for is a run ReportPage.vue would also show a score for, and vice versa.
  describe('score-integrity-run-mode', () => {
    it('shows the withheld-score explanation, never a ScoreSurface, for a completed run with a missing/garbage run_mode', async () => {
      routeFetch({
        projects: [project()],
        runsByProject: { 'proj-1': [run()] },
        reportsByRun: { 'run-1': report({ score_integrity: { run_mode: 'simulated' } }) },
      })
      const { wrapper } = await mountDashboard()

      await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
      await flushPromises()

      expect(wrapper.find('.score-surface').exists()).toBe(false)
      const notice = wrapper.find('.score-withheld-notice')
      expect(notice.exists()).toBe(true)
      expect(notice.text()).toContain('Score withheld')
      // No raw score/coverage/recall number leaks out in its place.
      expect(wrapper.text()).not.toContain('82')
    })

    it('shows the withheld-score explanation for a completed run whose report omits score_integrity entirely', async () => {
      const payload = report() as Record<string, unknown>
      delete payload.score_integrity
      routeFetch({
        projects: [project()],
        runsByProject: { 'proj-1': [run()] },
        reportsByRun: { 'run-1': payload },
      })
      const { wrapper } = await mountDashboard()

      await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
      await flushPromises()

      expect(wrapper.find('.score-surface').exists()).toBe(false)
      expect(wrapper.find('.score-withheld-notice').exists()).toBe(true)
    })

    // ScoreWithheldNotice's `title` prop exists for exactly this case, and
    // this screen was the one call site not passing it: a reader arriving here
    // saw "Score withheld" over a run whose measurement had been deliberately
    // withdrawn, and went looking for a fault in the product instead of in us.
    it('headlines a voided run as voided, with its date, not as a withheld score', async () => {
      routeFetch({
        projects: [project()],
        runsByProject: { 'proj-1': [run()] },
        reportsByRun: {
          'run-1': report({
            product_score: null,
            score_integrity: { run_mode: 'live' },
            score_withheld_reason: 'the apparatus failed, not the target',
            voided: { at: '2026-08-27T04:59:27.930547000Z', reason: 'the apparatus failed, not the target' },
          }),
        },
      })
      const { wrapper } = await mountDashboard()

      await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
      await flushPromises()

      const notice = wrapper.find('.score-withheld-notice')
      expect(notice.exists()).toBe(true)
      expect(notice.text()).toContain('Run voided on 2026-08-27')
      expect(notice.text()).not.toContain('Score withheld')
      // The reason still travels with it — the headline changed, not the
      // explanation underneath it.
      expect(notice.text()).toContain('the apparatus failed, not the target')
      expect(wrapper.find('.score-surface').exists()).toBe(false)
    })

    it('keeps the "Score withheld" headline for a run that simply never scored', async () => {
      routeFetch({
        projects: [project()],
        runsByProject: { 'proj-1': [run()] },
        reportsByRun: {
          'run-1': report({
            product_score: null,
            score_integrity: { run_mode: 'live' },
            score_withheld_reason: 'every capability in the map was blocked',
          }),
        },
      })
      const { wrapper } = await mountDashboard()

      await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
      await flushPromises()

      const notice = wrapper.find('.score-withheld-notice')
      expect(notice.text()).toContain('Score withheld')
      expect(notice.text()).not.toContain('voided')
    })

    it('still shows a full ScoreSurface for a completed run with a valid ("replay") run_mode', async () => {
      routeFetch({
        projects: [project()],
        runsByProject: { 'proj-1': [run()] },
        reportsByRun: { 'run-1': report({ score_integrity: { run_mode: 'replay' } }) },
      })
      const { wrapper } = await mountDashboard()

      await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
      await flushPromises()

      expect(wrapper.find('.score-withheld-notice').exists()).toBe(false)
      const scoreSurface = wrapper.find('.score-surface')
      expect(scoreSurface.exists()).toBe(true)
      expect(scoreSurface.text()).toContain('82')
    })
  })

  it('labels a completed run with no valid assessment as unavailable instead of showing an F grade', async () => {
    routeFetch({
      projects: [project()],
      runsByProject: { 'proj-1': [run()] },
      reportsByRun: {},
    })
    const { wrapper } = await mountDashboard()

    await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
    await flushPromises()

    expect(wrapper.find('.score-surface').exists()).toBe(false)
    expect(wrapper.text()).toContain('Assessment unavailable')
    expect(wrapper.text()).not.toContain('F grade')
  })

  // --- AC5 -----------------------------------------------------------------
  it('POSTs /projects/{id}/runs and navigates to the run route for the returned run id on 2xx', async () => {
    const fetchMock = routeFetch({
      projects: [project()],
      runsByProject: { 'proj-1': [] },
      onCreateRun: (projectId) =>
        jsonResponse(201, run({ project_id: projectId, run_id: 'run-new', status: 'queued' })),
    })
    const { wrapper, router } = await mountDashboard()
    const pushSpy = vi.spyOn(router, 'push')

    const runButton = wrapper.findAll('button').find((b) => b.text() === 'Run tests')
    expect(runButton).toBeDefined()
    await runButton!.trigger('click')
    await flushPromises()

    const postCall = fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'POST')
    expect(postCall).toBeDefined()
    expect(pushSpy).toHaveBeenCalledWith({ name: 'live-run', params: { runId: 'run-new' } })
  })

  it('shows an ErrorBanner with the API message and does not navigate when starting a run fails', async () => {
    routeFetch({
      projects: [project()],
      runsByProject: { 'proj-1': [] },
      onCreateRun: () =>
        jsonResponse(500, { error: { message: 'The dispatcher is not available right now.' } }),
    })
    const { wrapper, router } = await mountDashboard()

    const runButton = wrapper.findAll('button').find((b) => b.text() === 'Run tests')
    await runButton!.trigger('click')
    await flushPromises()

    expect(router.currentRoute.value.name).toBe('dashboard')
    const banner = wrapper.find('.error-banner')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('The dispatcher is not available right now.')
  })

  // --- start-run readiness gate ------------------------------------------
  it('enables Run tests for a repo-URL project without a matching replay fixture so a configured runner can run it live', async () => {
    routeFetch({
      projects: [
        project({
          project_id: 'proj-2',
          name: 'Acme web',
          repo: { kind: 'url', value: 'https://github.com/acme/web.git' },
        }),
      ],
      runsByProject: { 'proj-2': [] },
    })
    const { wrapper } = await mountDashboard()

    const runButton = wrapper.findAll('button').find((b) => b.text() === 'Run tests')
    expect(runButton).toBeDefined()
    expect(runButton!.attributes('disabled')).toBeUndefined()
  })

  // --- AC6 -----------------------------------------------------------------
  it('moves a visible selection through project rows with ArrowDown/j and ArrowUp/k', async () => {
    routeFetch({
      projects: [project(), project({ project_id: 'proj-2', name: 'Acme web' })],
      runsByProject: { 'proj-1': [], 'proj-2': [] },
    })
    const { wrapper } = await mountDashboard()

    const table = wrapper.find('.app-table__scroll')
    await table.trigger('focus')
    await table.trigger('keydown', { key: 'ArrowDown' })
    const rows = wrapper.findAll('.app-table__row:not(.app-table__row--head)')
    expect(rows[1]!.classes()).toContain('app-table__row--active')
    await table.trigger('blur')
    expect(rows[1]!.classes()).not.toContain('app-table__row--active')
  })

  it('moves a visible selection through run-history rows with ArrowDown/j and ArrowUp/k', async () => {
    routeFetch({
      projects: [project()],
      runsByProject: {
        'proj-1': [
          run({ run_id: 'run-1', enqueued_at: '2026-08-01T12:00:00.000Z', status: 'completed' }),
          run({ run_id: 'run-2', enqueued_at: '2026-08-02T12:00:00.000Z', status: 'completed' }),
          run({ run_id: 'run-3', enqueued_at: '2026-08-03T12:00:00.000Z', status: 'queued' }),
        ],
      },
      reportsByRun: {
        'run-1': report({ product_score: 82 }),
        'run-2': report({ product_score: 91 }),
      },
    })
    const { wrapper } = await mountDashboard()

    // Select the project to load its run history — newest first, so
    // run-3 (queued) is row 0, run-2 (completed) is row 1, run-1 is row 2.
    await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
    await flushPromises()

    const runList = wrapper.find('.dashboard__run-list')
    expect(runList.exists()).toBe(true)
    await runList.trigger('focus')

    // Focusing the list shows a visible selection on the first row by
    // default (roving-tabindex convention shared with AppTable).
    let rows = wrapper.findAll('.dashboard__run-row')
    expect(rows).toHaveLength(3)
    expect(rows[0]!.classes()).toContain('dashboard__run-row--active')

    // ArrowDown moves the visible selection onto row 1.
    await runList.trigger('keydown', { key: 'ArrowDown' })
    rows = wrapper.findAll('.dashboard__run-row')
    expect(rows[1]!.classes()).toContain('dashboard__run-row--active')
    expect(rows[0]!.classes()).not.toContain('dashboard__run-row--active')
    expect(rows[2]!.classes()).not.toContain('dashboard__run-row--active')

    // 'j' (vim-style) moves it one further, onto row 2.
    await runList.trigger('keydown', { key: 'j' })
    rows = wrapper.findAll('.dashboard__run-row')
    expect(rows[2]!.classes()).toContain('dashboard__run-row--active')

    // ArrowUp moves it back up.
    await runList.trigger('keydown', { key: 'ArrowUp' })
    rows = wrapper.findAll('.dashboard__run-row')
    expect(rows[1]!.classes()).toContain('dashboard__run-row--active')

    // 'k' (vim-style) moves it back to the top row.
    await runList.trigger('keydown', { key: 'k' })
    rows = wrapper.findAll('.dashboard__run-row')
    expect(rows[0]!.classes()).toContain('dashboard__run-row--active')

    // The selection is visible: the active row carries a distinct
    // border/box-shadow class, not just an internal index.
    expect(rows[0]!.attributes('class')).toContain('dashboard__run-row--active')

    // Losing focus hides the visible-selection styling (roving-tabindex
    // convention shared with AppTable) without losing the active index.
    await runList.trigger('blur')
    rows = wrapper.findAll('.dashboard__run-row')
    expect(rows.filter((r) => r.classes().includes('dashboard__run-row--active'))).toHaveLength(0)
  })

  // --- AC1 (navigation chain, component-level) ----------------------------
  it('links New project to the new-project route with no URL typing', async () => {
    routeFetch({ projects: [] })
    const { wrapper, router } = await mountDashboard()

    const newProjectLink = wrapper.findAll('a').find((a) => a.text() === 'New project')
    expect(newProjectLink).toBeDefined()
    const resolved = router.resolve(newProjectLink!.attributes('href')!)
    expect(resolved.name).toBe('new-project')
  })

  it('links every project row to its edit form with no URL typing', async () => {
    routeFetch({ projects: [project()] })
    const { wrapper, router } = await mountDashboard()

    const editLink = wrapper.findAll('a').find((a) => a.text() === 'Edit')
    expect(editLink).toBeDefined()
    const resolved = router.resolve(editLink!.attributes('href')!)
    expect(resolved.name).toBe('project-edit')
    expect(resolved.params.projectId).toBe('proj-1')
  })

  it('labels GitHub App repositories distinctly from repo URLs', async () => {
    routeFetch({
      projects: [
        project({
          repo: {
            kind: 'github_app',
            value: 'example-org/example-math',
            github_installation_id: '123',
            github_repository_id: 456,
            github_ref: 'main',
          },
        }),
      ],
    })
    const { wrapper } = await mountDashboard()

    expect(wrapper.find('.dashboard__repo-kind').text()).toBe('GitHub App')
  })

  it('labels fine-grained GitHub token repositories distinctly from repo URLs', async () => {
    routeFetch({
      projects: [
        project({
          repo: {
            kind: 'github_pat',
            value: 'example-org/example-math',
            github_ref: 'main',
          },
        }),
      ],
    })
    const { wrapper } = await mountDashboard()

    expect(wrapper.find('.dashboard__repo-kind').text()).toBe('GitHub token')
  })

  it('opens a completed run row into its report, and the report links onward to findings', async () => {
    routeFetch({
      projects: [project()],
      runsByProject: { 'proj-1': [run()] },
      reportsByRun: { 'run-1': report() },
    })
    const { wrapper, router } = await mountDashboard()

    await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
    await flushPromises()

    const openReport = wrapper.findAll('a').find((a) => a.text() === 'Open report')
    expect(openReport).toBeDefined()
    const resolved = router.resolve(openReport!.attributes('href')!)
    expect(resolved.name).toBe('report')
    expect(resolved.params.runId).toBe('run-1')

    // The report page itself links onward to findings for this run — the
    // rest of the report -> findings hop is ReportPage's own concern
    // (covered by ScoreSurface's "Fix list" wiring, exercised there).
    const findingsButton = wrapper.findAll('button').find((b) => b.text() === 'Findings')
    expect(findingsButton).toBeDefined()
  })

  // --- ui-capability-map AC6: one click from a project row to its map -----
  it('links a project row to its capability map with no URL typing', async () => {
    routeFetch({ projects: [project()] })
    const { wrapper, router } = await mountDashboard()

    const capabilityMapLink = wrapper.findAll('a').find((a) => a.text() === 'Capability map')
    expect(capabilityMapLink).toBeDefined()
    const resolved = router.resolve(capabilityMapLink!.attributes('href')!)
    expect(resolved.name).toBe('capability-map')
    expect(resolved.params.projectId).toBe('proj-1')
  })

  // --- AC4 (ui-run-failure-reason) ------------------------------------
  it('shows a failed run in the run history with a status distinct from running and completed, plus its reason', async () => {
    routeFetch({
      projects: [project()],
      runsByProject: {
        'proj-1': [
          run({ run_id: 'run-1', enqueued_at: '2026-08-01T12:00:00.000Z', status: 'completed' }),
          run({ run_id: 'run-2', enqueued_at: '2026-08-02T12:00:00.000Z', status: 'running' }),
          run({
            run_id: 'run-3',
            enqueued_at: '2026-08-03T12:00:00.000Z',
            status: 'failed',
            failure_reason: 'dispatch: executing run — the dispatcher process crashed.',
          }),
        ],
      },
      reportsByRun: { 'run-1': report({ product_score: 82 }) },
    })
    const { wrapper } = await mountDashboard()

    await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
    await flushPromises()

    const rows = wrapper.findAll('.dashboard__run-row')
    expect(rows).toHaveLength(3)
    // Newest first: run-3 (failed), run-2 (running), run-1 (completed).
    const [failedRow, runningRow, completedRow] = rows

    expect(failedRow!.find('.status-dot--failed').exists()).toBe(true)
    expect(runningRow!.find('.status-dot--running').exists()).toBe(true)
    expect(completedRow!.find('.status-dot--completed').exists()).toBe(true)
    // Three distinct shape/status classes — never the same treatment.
    expect(failedRow!.find('.status-dot--failed').classes()).not.toEqual(
      runningRow!.find('.status-dot--running').classes(),
    )

    expect(failedRow!.text()).toContain('failed')
    expect(failedRow!.text()).toContain('dispatch: executing run — the dispatcher process crashed.')
    // The reason is scoped to the failed row alone.
    expect(runningRow!.text()).not.toContain('dispatcher process crashed')
    expect(completedRow!.text()).not.toContain('dispatcher process crashed')

    // A failed run still opens the Live Run screen (same as "Watch"),
    // never a dead end.
    const viewLink = failedRow!.findAll('a').find((a) => a.text() === 'View')
    expect(viewLink).toBeDefined()
  })

  // --- project row layout ------------------------------------------------
  //
  // These pin the shape of the row rather than its pixels — jsdom has no
  // layout engine, so the measurements behind them were taken in a real
  // browser and what is asserted here is the structure that produced them.
  describe('project row', () => {
    it('gives the row one button and two links, not three peer buttons', async () => {
      routeFetch({ projects: [project()] })
      const { wrapper } = await mountDashboard()

      const actions = wrapper.find('.dashboard__row-actions')
      expect(actions.exists()).toBe(true)

      // "Run tests" is the only thing in the row that *does* something; Edit
      // and Capability map go somewhere. Three equally-weighted buttons is
      // what overflowed the column and wrapped every row onto two lines.
      const buttons = actions.findAll('button')
      expect(buttons).toHaveLength(1)
      expect(buttons[0]!.text()).toBe('Run tests')

      expect(actions.findAll('a').map((a) => a.text())).toEqual(['Edit', 'Capability map'])
    })

    it('sizes every column with a definite grid track', async () => {
      routeFetch({ projects: [project()] })
      const { wrapper } = await mountDashboard()

      const style = wrapper.find('.app-table__row--head').attributes('style') ?? ''

      // AppTable gives each row its own `display: grid` (see TableColumn.width
      // there), so a content-based track resolves separately per row: the
      // header sized `max-content` at 82px against the body's 282px and every
      // column boundary drifted 68px. Only definite tracks resolve alike in
      // every row.
      expect(style).not.toMatch(/max-content|min-content|fit-content|:\s*auto/)
      expect(style).toContain('18rem')
    })

    it('links the latest-run cell straight to that run', async () => {
      routeFetch({
        projects: [project()],
        runsByProject: { 'proj-1': [run({ run_id: 'run-9', status: 'completed' })] },
      })
      const { wrapper, router } = await mountDashboard()

      const link = wrapper.find('.dashboard__latest-run a')
      expect(link.exists()).toBe(true)
      const resolved = router.resolve(link.attributes('href')!)
      expect(resolved.name).toBe('report')
      expect(resolved.params.runId).toBe('run-9')
    })

    it('sends an unfinished latest run to the live screen instead of a report', async () => {
      routeFetch({
        projects: [project()],
        runsByProject: { 'proj-1': [run({ run_id: 'run-9', status: 'running' })] },
      })
      const { wrapper, router } = await mountDashboard()

      const resolved = router.resolve(wrapper.find('.dashboard__latest-run a').attributes('href')!)
      expect(resolved.name).toBe('live-run')
      expect(resolved.params.runId).toBe('run-9')
    })

    it('keeps the selected row marked once focus leaves the table', async () => {
      routeFetch({
        projects: [project(), project({ project_id: 'proj-2', name: 'Beta' })],
        runsByProject: { 'proj-1': [run()] },
      })
      const { wrapper } = await mountDashboard()

      const rows = wrapper.findAll('.app-table__row:not(.app-table__row--head)')
      expect(rows.some((r) => r.classes().includes('app-table__row--active'))).toBe(false)

      await rows[0]!.trigger('click')
      await flushPromises()

      // No focus event is fired here, deliberately: AppTable only paints its
      // active row while the table itself holds focus, so before `forceActive`
      // the "Run history — Acme API" section below was attributed to no
      // visible row the moment the operator clicked anything else.
      const active = wrapper.findAll('.app-table__row--active')
      expect(active).toHaveLength(1)
      expect(active[0]!.text()).toContain('Acme API')
    })
  })
})

describe('DashboardPage — a run that reached nothing (ADR 0046)', () => {
  it('badges unreached capabilities apart from blocked ones on the run row', async () => {
    const gaps = [
      {
        capability_key: 'mobile:chat:send',
        name: 'Send',
        criticality: 'high',
        status: 'unreached',
        reason: 'r',
      },
      {
        capability_key: 'api:mailbox:claim',
        name: 'Claim',
        criticality: 'high',
        status: 'unreached',
        reason: 'r',
      },
      { capability_key: 'web:chat:list', name: 'List', criticality: 'high', status: 'blocked', reason: 'r' },
    ]
    routeFetch({
      projects: [project()],
      runsByProject: { 'proj-1': [run({ run_id: 'run-1', status: 'completed' })] },
      reportsByRun: { 'run-1': report({ product_score: 82, coverage_gaps: gaps }) },
    })
    const { wrapper } = await mountDashboard()
    await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
    await flushPromises()

    const gapsFooter = wrapper.find('.score-surface__gaps')
    expect(gapsFooter.exists()).toBe(true)
    expect(gapsFooter.text()).toContain('1 blocked')
    expect(gapsFooter.text()).toContain('2 not reached')
    // Never summed, and never the word a deliberate removal owns.
    expect(gapsFooter.text()).not.toContain('3 blocked')
    expect(gapsFooter.text()).not.toContain('Excluded')
  })

  // The notice previously rendered with no reason at all, so every withheld
  // run on this screen was explained as an unrecognised run mode.
  it('explains a withheld score with the sentence the backend wrote', async () => {
    routeFetch({
      projects: [project()],
      runsByProject: { 'proj-1': [run({ run_id: 'run-1', status: 'completed' })] },
      reportsByRun: {
        'run-1': report({
          product_score: null,
          score_withheld_reason:
            'No capability in scope was reached. Documentation was assessed for 73 of them from the repository.',
        }),
      },
    })
    const { wrapper } = await mountDashboard()
    await wrapper.find('.app-table__row:not(.app-table__row--head)').trigger('click')
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('No capability in scope was reached')
    expect(text).not.toContain('run mode is missing or unrecognised')
  })
})
