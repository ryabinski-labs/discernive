import { mount, flushPromises } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { routes } from '../../router'
import { useSessionStore } from '../../stores/session'
import LiveRunPage from '../LiveRunPage.vue'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

interface SseEvent {
  seq: number
  event_type: string
  phase?: string
  message: string
  timestamp?: string
}

function sseFrame(e: SseEvent): string {
  const data = JSON.stringify({ timestamp: '2026-08-07T12:00:00.000Z', ...e })
  return `id: ${e.seq}\nevent: ${e.event_type}\ndata: ${data}\n\n`
}

/** A streamed Response whose body never naturally ends (mirrors the real
 *  server, which keeps the connection open on heartbeats) — closed only
 *  when the test aborts it via the request's AbortSignal. */
function openSseResponse(frames: string[], signal?: AbortSignal | null): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      const onAbort = () => {
        try {
          controller.close()
        } catch {
          /* already closed */
        }
      }
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort)
      }
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

/** A streamed Response that delivers its frames and then closes on its own
 *  — simulating a dropped connection (as opposed to `openSseResponse`,
 *  which stays open until the caller aborts it). */
function droppedSseResponse(frames: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

function run(overrides: Record<string, unknown> = {}) {
  return {
    run_id: 'run-1',
    project_id: 'proj-1',
    enqueued_at: '2026-08-01T12:00:00.000Z',
    status: 'running',
    ...overrides,
  }
}

function capabilitiesResponse(caps: { capability_key: string; name: string; removed?: boolean }[]) {
  return { capabilities: caps, edit_counts: { added: 0, edited: 0, removed: 0 } }
}

async function mountLiveRun(runId = 'run-1') {
  const session = useSessionStore()
  session.setSession('token', { id: 'u1', email: 'operator@example.com' })

  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push(`/runs/${runId}`)
  await router.isReady()
  const wrapper = mount(LiveRunPage, { global: { plugins: [router], stubs: { teleport: true } } })
  await settle()
  return { wrapper, router }
}

/** The SSE reader loop awaits reader.read() repeatedly — each queued chunk
 *  needs its own microtask tick to surface, so a single flushPromises()
 *  isn't always enough to drain every already-enqueued frame. */
async function settle(rounds = 30) {
  for (let i = 0; i < rounds; i++) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

describe('LiveRunPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    window.localStorage.clear()
    vi.useRealTimers()
  })

  // AC1 — human-readable activity stream, never raw tool JSON.
  it('renders capability_started as "Testing capability \'X\' — N of M" and never a raw JSON/tool_use line', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/events')) {
        return openSseResponse(
          [
            sseFrame({
              seq: 1,
              event_type: 'run_started',
              message: 'Run run-1 started with a $10.00 budget.',
            }),
            sseFrame({
              seq: 2,
              event_type: 'phase_started',
              phase: 'testing',
              message: 'Testing 17 capability/capabilities for functional correctness and reliability.',
            }),
            sseFrame({
              seq: 3,
              event_type: 'capability_started',
              phase: 'testing',
              message: 'Testing capability "Login" (auth:login:web-form).',
            }),
            sseFrame({
              seq: 4,
              event_type: 'capability_started',
              phase: 'testing',
              message: 'Testing capability "Logout" (auth:logout:web-form).',
            }),
            sseFrame({
              seq: 5,
              event_type: 'capability_started',
              phase: 'testing',
              message: 'Testing capability "Password reset" (auth:reset:web-form).',
            }),
          ],
          (init as RequestInit | undefined)?.signal ?? null,
        )
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'running' }))
    })
    const { wrapper } = await mountLiveRun()
    await settle()

    expect(wrapper.text()).toContain("Testing capability 'Password reset' — 3 of 17")

    const lines = wrapper.findAll('.live-run__activity-line').map((l) => l.text())
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      expect(line.toLowerCase()).not.toContain('tool_use')
      expect(line.toLowerCase()).not.toContain('tool_result')
      expect(line).not.toMatch(/^\s*[{[]/) // never a raw JSON blob
    }
    expect(fetchMock).toHaveBeenCalled()
    wrapper.unmount()
  })

  // AC2 — "still working" watchdog, driven by any frame (heartbeat included).
  it('shows a "still working — last update Ns ago" indicator that increments with no new event', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events'))
        return openSseResponse([sseFrame({ seq: 1, event_type: 'run_started', message: 'Run started.' })])
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'running' }))
    })

    const session = useSessionStore()
    session.setSession('token', { id: 'u1', email: 'operator@example.com' })
    const router = createRouter({ history: createMemoryHistory(), routes })
    await router.push('/runs/run-1')
    await router.isReady()
    const wrapper = mount(LiveRunPage, { global: { plugins: [router] } })
    await vi.advanceTimersByTimeAsync(50)

    expect(wrapper.text()).toContain('still working — last update')

    await vi.advanceTimersByTimeAsync(3000)
    expect(wrapper.text()).toMatch(/last update [23]s ago/)

    wrapper.unmount()
  })

  it('refreshes an active run status when no terminal SSE event arrives', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let runRequests = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/events'))
        return openSseResponse([], (init as RequestInit | undefined)?.signal ?? null)
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      runRequests += 1
      return jsonResponse(
        200,
        run({ status: runRequests === 1 ? 'queued' : 'failed', failure_reason: 'Runner failed.' }),
      )
    })

    const session = useSessionStore()
    session.setSession('token', { id: 'u1', email: 'operator@example.com' })
    const router = createRouter({ history: createMemoryHistory(), routes })
    await router.push('/runs/run-1')
    await router.isReady()
    const wrapper = mount(LiveRunPage, { global: { plugins: [router], stubs: { teleport: true } } })
    await vi.advanceTimersByTimeAsync(100)

    expect(wrapper.text()).toContain('queued')
    await vi.advanceTimersByTimeAsync(10_000)
    await flushPromises()

    expect(wrapper.text()).toContain('failed')
    expect(wrapper.text()).toContain('Runner failed.')
    wrapper.unmount()
  })

  // AC3 — drop + reconnect resumes from Last-Event-ID with no dupes/gaps.
  it('resumes from the last seq on reconnect with no duplicated or missing activity lines', async () => {
    let eventsCallCount = 0
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        eventsCallCount += 1
        if (eventsCallCount === 1) {
          // First connection: two events, then the stream drops (closes
          // with no explicit terminal event) — simulating a lost connection.
          return droppedSseResponse([
            sseFrame({ seq: 1, event_type: 'run_started', message: 'Run started.' }),
            sseFrame({
              seq: 2,
              event_type: 'phase_started',
              phase: 'intake',
              message: 'Preparing the repository under test.',
            }),
          ])
        }
        // Reconnect: must have requested lastEventId=2, and the server
        // replays only what came after it — seq 3 onward.
        expect(url).toContain('lastEventId=2')
        return openSseResponse([
          sseFrame({
            seq: 3,
            event_type: 'phase_completed',
            phase: 'intake',
            message: 'Repository is ready to read.',
          }),
        ])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'running' }))
    })

    vi.useFakeTimers({ shouldAdvanceTime: true })
    const session = useSessionStore()
    session.setSession('token', { id: 'u1', email: 'operator@example.com' })
    const router = createRouter({ history: createMemoryHistory(), routes })
    await router.push('/runs/run-1')
    await router.isReady()
    const wrapper = mount(LiveRunPage, { global: { plugins: [router] } })
    await vi.advanceTimersByTimeAsync(50)
    await settle()

    // Reconnect delay elapses -> second connect() call fires.
    await vi.advanceTimersByTimeAsync(2000)
    await settle()

    expect(eventsCallCount).toBe(2)
    const seqs = wrapper.findAll('.live-run__activity-line').map((l) => l.attributes())
    // Exactly 3 lines rendered (seq 1,2,3) — no duplicates, nothing missing.
    expect(wrapper.findAll('.live-run__activity-line')).toHaveLength(3)
    expect(seqs).toBeDefined()
    expect(fetchMock).toHaveBeenCalled()

    wrapper.unmount()
  })

  // AC4 — the budget notice, which now has to tell two outcomes apart.
  it('shows the budget-stopped notice once an event reports the run budget is exhausted', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        return openSseResponse([
          sseFrame({ seq: 1, event_type: 'run_started', message: 'Run run-1 started with a $10.00 budget.' }),
          sseFrame({
            seq: 2,
            event_type: 'capability_result',
            phase: 'testing',
            message: 'Capability "Checkout" was not tested: the run budget is exhausted.',
          }),
        ])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'running' }))
    })
    const { wrapper } = await mountLiveRun()
    await settle()

    expect(wrapper.text()).toContain('stopped dispatching new tests')
    expect(wrapper.text()).toContain('blocked (budget)')
    // The meter is what the operator came for; it used to be replaced by the
    // notice at exactly the moment its number mattered most.
    expect(wrapper.find('.live-run__budget-meter').exists()).toBe(true)
    wrapper.unmount()
  })

  // The default outcome, and the one the old banner described wrongly. It
  // promised "remaining capabilities will be marked blocked (budget)" on a
  // run that blocks nothing — the overrun costs money, not coverage, and
  // saying otherwise sent operators looking for missing results.
  it('shows an overrun notice, not a blocked-capability warning, when a run passes its ceiling and keeps testing', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        return openSseResponse([
          sseFrame({ seq: 1, event_type: 'run_started', message: 'Run run-1 started with a $8.00 budget.' }),
          sseFrame({
            seq: 2,
            event_type: 'phase_degraded',
            phase: 'testing',
            message:
              'budget: cumulative SDK spend $9.1000 has passed the $8.00 run budget by $1.1000; testing continued so the remaining capabilities are measured rather than reported as blocked.',
          }),
        ])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'running' }))
    })
    const { wrapper } = await mountLiveRun()
    await settle()

    expect(wrapper.text()).toContain('is still testing')
    expect(wrapper.text()).toContain('rather than left blocked')
    expect(wrapper.text()).not.toContain('stopped dispatching new tests')
    expect(wrapper.find('.live-run__budget-meter').exists()).toBe(true)
    wrapper.unmount()
  })

  // A capability the runner could not exercise usually has no finding behind
  // it — a production run marked all 67 of its capabilities blocked and wrote
  // zero findings, while every row invited the operator to go read one.
  it('does not point a blocked capability at a finding that was never written', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        return openSseResponse([
          sseFrame({
            seq: 1,
            event_type: 'capability_result',
            phase: 'testing',
            message: 'Capability "Landing page" could not be fully exercised — see its blocked_reason.',
          }),
        ])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'running' }))
    })
    const { wrapper } = await mountLiveRun()
    await settle()

    expect(wrapper.text()).toContain('blocked — not exercised')
    expect(wrapper.text()).not.toContain('see finding detail')
    wrapper.unmount()
  })

  // A production run marked all 67 of its capabilities blocked, showed
  // Testing as "Completed", and never once said that our own production
  // policy is what stopped it — so the page read as an assessment that ran
  // and found nothing.
  it('says the production policy is why no capability was exercised', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        return openSseResponse([
          sseFrame({
            seq: 1,
            event_type: 'phase_degraded',
            phase: 'testing',
            message:
              'Testing phase exercised none of the 67 mapped capability/capabilities: production_policy: dynamic capability testing is disabled for production targets; only non-destructive readiness and recall inspection are authorized.',
          }),
        ])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'completed' }))
    })
    const { wrapper } = await mountLiveRun()
    await settle()

    expect(wrapper.text()).toContain('No capability was exercised')
    expect(wrapper.text()).toContain('production environment')
    expect(wrapper.text()).toContain('non-production deployment')
    // The phase must not also claim it completed.
    expect(wrapper.text()).not.toContain('Testing phase finished')
    wrapper.unmount()
  })

  it('shows no not-exercised notice on a run whose testing phase ran normally', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        return openSseResponse([
          sseFrame({
            seq: 1,
            event_type: 'phase_completed',
            phase: 'testing',
            message: 'Testing phase finished: 2 finding(s), 0 unconfirmed observation(s).',
          }),
        ])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'completed' }))
    })
    const { wrapper } = await mountLiveRun()
    await settle()

    expect(wrapper.text()).not.toContain('No capability was exercised')
    wrapper.unmount()
  })

  it('shows a budget meter against the ceiling before the threshold is crossed', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        return openSseResponse([
          sseFrame({ seq: 1, event_type: 'run_started', message: 'Run run-1 started with a $10.00 budget.' }),
        ])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'running' }))
    })
    const { wrapper } = await mountLiveRun()
    await settle()

    expect(wrapper.find('.live-run__budget-meter').exists()).toBe(true)
    expect(wrapper.text()).toContain('$10.00')
    wrapper.unmount()
  })

  it('reports what a failed run spent, rather than promising a total it already had the chance to give', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        return openSseResponse([
          sseFrame({ seq: 1, event_type: 'run_started', message: 'Run run-1 started with a $8.00 budget.' }),
        ])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'failed', budget_max_usd: 8, budget_spent_usd: 3 }))
    })
    const { wrapper } = await mountLiveRun()
    await settle()

    expect(wrapper.text()).toContain('$3.00 of $8.00 spent')
    expect(wrapper.text()).not.toContain('once the run completes')
    wrapper.unmount()
  })

  // The caption used to fall through to "the running total is reported once
  // the run completes" whenever spend was absent — including on a run that had
  // already completed, where the total was never coming. The meter beside it
  // read 0% for a run that may well have spent its whole ceiling.
  it('says a terminal run reported no spend instead of telling the reader to wait for one', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        return openSseResponse([
          sseFrame({ seq: 1, event_type: 'run_started', message: 'Run run-1 started with a $8.00 budget.' }),
        ])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'failed', budget_max_usd: 8 }))
    })
    const { wrapper } = await mountLiveRun()
    await settle()

    expect(wrapper.text()).toContain('ended without reporting what it spent')
    expect(wrapper.text()).not.toContain('once the run completes')
    // 0% would be a claim about spend; there isn't one to claim.
    expect(wrapper.find('.live-run__budget-meter').attributes('aria-label')).toBe('Budget spend not reported')
    wrapper.unmount()
  })

  it('still tells a running run its total is coming', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        return openSseResponse([
          sseFrame({ seq: 1, event_type: 'run_started', message: 'Run run-1 started with a $8.00 budget.' }),
        ])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'running', budget_max_usd: 8 }))
    })
    const { wrapper } = await mountLiveRun()
    await settle()

    expect(wrapper.text()).toContain('once the run completes')
    expect(wrapper.text()).not.toContain('ended without reporting')
    wrapper.unmount()
  })

  // AC5 — cancel opens a confirmation Modal; confirming transitions status.
  it('cancels via a confirmation Modal and transitions the header status to cancelled', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'POST' && url.includes('/cancel')) {
        return jsonResponse(200, run({ status: 'cancelled' }))
      }
      if (url.includes('/events')) return openSseResponse([])
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'running' }))
    })
    const { wrapper } = await mountLiveRun()
    await settle()

    const cancelButton = wrapper.findAll('button').find((b) => b.text().includes('Cancel run'))
    expect(cancelButton).toBeDefined()
    await cancelButton!.trigger('click')
    await settle()

    // Modal is open, not yet cancelled.
    expect(wrapper.text()).not.toContain('cancelled')
    const confirmButton = wrapper
      .findAll('.app-modal button, [role="dialog"] button')
      .find((b) => b.text() === 'Cancel run' && b.classes().some((c) => c.includes('danger')))
    expect(confirmButton).toBeDefined()
    await confirmButton!.trigger('click')
    await settle()

    const postCall = fetchMock.mock.calls.find(
      (c) => (c[1] as RequestInit | undefined)?.method === 'POST' && String(c[0]).includes('/cancel'),
    )
    expect(postCall).toBeDefined()
    expect(wrapper.text()).toContain('cancelled')
    wrapper.unmount()
  })

  // AC6 — completion offers a one-click report control.
  it('shows an "Open report" control once the run completes, navigating to the report route', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) return openSseResponse([])
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(200, run({ status: 'completed', run_id: 'run-55' }))
    })
    const { wrapper, router } = await mountLiveRun('run-55')
    await settle()

    const openReport = wrapper.findAll('button').find((b) => b.text() === 'Open report')
    expect(openReport).toBeDefined()
    const pushSpy = vi.spyOn(router, 'push')
    await openReport!.trigger('click')
    await pushSpy.mock.results[0]!.value
    await settle()

    expect(router.currentRoute.value.name).toBe('report')
    expect(router.currentRoute.value.params.runId).toBe('run-55')
    wrapper.unmount()
  })

  // AC1/AC2 (ui-run-failure-reason) — the lifecycle fix means a stranded
  // run now reaches terminal `failed` with a reason; the screen must show
  // it, keep the phase timeline it reached visible, and — critically —
  // never keep reconnecting once it's terminal (the "poll forever" bug).
  it('stops polling once run_failed arrives, shows the failure reason verbatim, and keeps the reached phase timeline visible', async () => {
    let eventsCallCount = 0
    let runCallCount = 0
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        eventsCallCount += 1
        return openSseResponse([
          sseFrame({ seq: 1, event_type: 'run_started', message: 'Run run-1 started with a $10.00 budget.' }),
          sseFrame({
            seq: 2,
            event_type: 'phase_started',
            phase: 'intake',
            message: 'Preparing the repository under test.',
          }),
          sseFrame({
            seq: 3,
            event_type: 'phase_completed',
            phase: 'intake',
            message: 'Repository is ready to read.',
          }),
          sseFrame({
            seq: 4,
            event_type: 'run_failed',
            message: 'Run failed: dispatch: executing run — the dispatcher process crashed.',
          }),
        ])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      // First GET (initial mount) sees the run still running; every GET
      // after that (LiveRunPage's own post-terminal refresh) sees the
      // terminal record the backend lifecycle fix now always writes.
      runCallCount += 1
      return jsonResponse(
        200,
        runCallCount === 1
          ? run({ status: 'running' })
          : run({
              status: 'failed',
              failure_reason: 'dispatch: executing run — the dispatcher process crashed.',
            }),
      )
    })

    vi.useFakeTimers({ shouldAdvanceTime: true })
    const session = useSessionStore()
    session.setSession('token', { id: 'u1', email: 'operator@example.com' })
    const router = createRouter({ history: createMemoryHistory(), routes })
    await router.push('/runs/run-1')
    await router.isReady()
    const wrapper = mount(LiveRunPage, { global: { plugins: [router] } })
    await vi.advanceTimersByTimeAsync(50)
    await settle()

    expect(wrapper.find('.status-dot--failed').exists()).toBe(true)
    expect(wrapper.text()).toContain('dispatch: executing run — the dispatcher process crashed.')
    expect(wrapper.text()).not.toContain('still working')

    // Intake's phase row stays on screen showing it completed before the
    // failure — the timeline the run reached, not wiped on transition.
    const intakeRow = wrapper.findAll('.live-run__phase').find((el) => el.text().includes('Intake'))
    expect(intakeRow?.text()).toContain('Completed')

    const callsAtFailure = fetchMock.mock.calls.length
    const eventsCallsAtFailure = eventsCallCount

    // Well past the SSE reconnect delay (1500ms) and the 1s "still
    // working" tick — if the stream were still reconnecting or the ticker
    // still running, more activity would show up here.
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()

    expect(fetchMock.mock.calls.length).toBe(callsAtFailure)
    expect(eventsCallCount).toBe(eventsCallsAtFailure)
    wrapper.unmount()
  })

  // AC5 — a run that fails before any event was ever recorded (e.g.
  // FailRun's "dispatch: resolving project ..." — backend/internal/db/
  // run.go) must render safely: no thrown error, no infinite "still
  // working" spinner, and — since the mocked connection also drops
  // immediately, the worst case for the old reconnect-forever bug — no
  // reconnect storm hitting the events endpoint.
  it('renders a failed run with an empty timeline safely, with no error, no infinite spinner, and no reconnect storm', async () => {
    let eventsCallCount = 0
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/events')) {
        eventsCallCount += 1
        return droppedSseResponse([])
      }
      if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
      return jsonResponse(
        200,
        run({
          status: 'failed',
          failure_reason: 'dispatch: resolving project — the repository could not be reached.',
        }),
      )
    })

    vi.useFakeTimers({ shouldAdvanceTime: true })
    const session = useSessionStore()
    session.setSession('token', { id: 'u1', email: 'operator@example.com' })
    const router = createRouter({ history: createMemoryHistory(), routes })
    await router.push('/runs/run-1')
    await router.isReady()
    const wrapper = mount(LiveRunPage, { global: { plugins: [router] } })
    await vi.advanceTimersByTimeAsync(50)
    await settle()

    expect(wrapper.find('.status-dot--failed').exists()).toBe(true)
    expect(wrapper.text()).toContain('dispatch: resolving project — the repository could not be reached.')
    expect(wrapper.text()).toContain('Waiting for the run to start…')
    expect(wrapper.find('.empty-state').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('still working')

    const eventsCallsAtFailure = eventsCallCount
    await vi.advanceTimersByTimeAsync(15_000)
    await settle()

    expect(eventsCallCount).toBe(eventsCallsAtFailure)
    expect(fetchMock).toHaveBeenCalled()
    wrapper.unmount()
  })

  it('shows an ErrorBanner with retry when the run fails to load', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(404, { error: { message: 'Run not found.' } }))
      .mockResolvedValue(jsonResponse(200, run({ status: 'completed' })))
    const { wrapper } = await mountLiveRun()

    const banner = wrapper.find('.error-banner')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('Run not found.')

    await wrapper.find('.error-banner__retry').trigger('click')
    await settle()

    expect(fetchMock).toHaveBeenCalled()
    expect(wrapper.find('.status-dot--completed').exists()).toBe(true)
    wrapper.unmount()
  })

  // The activity log is the one region on this page allowed to cap its height
  // and scroll (styles/__tests__/nested-scroll.spec.ts), and the reason on
  // record for allowing it is that the newest line is always in view. These
  // cover the mechanism that makes that true, and the one case where it must
  // deliberately stop being true.
  describe('activity log follows its tail', () => {
    /** jsdom lays nothing out, so a scroll box has no geometry to follow.
     *  Give the real element some, with a scrollTop that actually stores what
     *  is written to it (jsdom's own is inert), and a way to drive a user
     *  scroll through the same event the component listens for. */
    function stubScrollGeometry(el: HTMLElement, scrollHeight: number, clientHeight: number) {
      let scrollTop = 0
      Object.defineProperty(el, 'scrollHeight', { get: () => scrollHeight, configurable: true })
      Object.defineProperty(el, 'clientHeight', { get: () => clientHeight, configurable: true })
      Object.defineProperty(el, 'scrollTop', {
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value
        },
        configurable: true,
      })
      return {
        get scrollTop() {
          return scrollTop
        },
        get atTail() {
          return scrollTop === scrollHeight
        },
        async userScrollsTo(value: number) {
          scrollTop = value
          el.dispatchEvent(new Event('scroll'))
          await flushPromises()
        },
      }
    }

    /** An SSE body the test appends to after mount, so geometry can be stubbed
     *  on a rendered element before the lines under test arrive. */
    function controllableSse() {
      const encoder = new TextEncoder()
      let controller: ReadableStreamDefaultController<Uint8Array> | null = null
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
        },
      })
      return {
        response: new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
        push(event: SseEvent) {
          controller?.enqueue(encoder.encode(sseFrame(event)))
        },
      }
    }

    async function mountWithLiveFeed() {
      const sse = controllableSse()
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input)
        if (url.includes('/events')) return sse.response
        if (url.includes('/capabilities')) return jsonResponse(200, capabilitiesResponse([]))
        return jsonResponse(200, run({ status: 'running' }))
      })
      const { wrapper } = await mountLiveRun()
      const log = wrapper.find('.live-run__activity-log').element as HTMLElement
      const geometry = stubScrollGeometry(log, 1000, 400)
      return { wrapper, sse, geometry }
    }

    function capabilityFrame(seq: number, name: string): SseEvent {
      return {
        seq,
        event_type: 'capability_started',
        phase: 'testing',
        message: `Testing capability "${name}" (cap:${seq}).`,
      }
    }

    it('scrolls to the newest line as events arrive', async () => {
      const { wrapper, sse, geometry } = await mountWithLiveFeed()

      sse.push(capabilityFrame(1, 'Login'))
      await settle()

      expect(geometry.atTail).toBe(true)
      wrapper.unmount()
    })

    it('stops following once the operator scrolls up to read an earlier line', async () => {
      const { wrapper, sse, geometry } = await mountWithLiveFeed()

      sse.push(capabilityFrame(1, 'Login'))
      await settle()
      await geometry.userScrollsTo(120)

      sse.push(capabilityFrame(2, 'Logout'))
      await settle()

      // The line they were reading is still the line on screen.
      expect(geometry.scrollTop).toBe(120)
      expect(wrapper.text()).toContain("Testing capability 'Logout'")
      wrapper.unmount()
    })

    it('offers a way back to the tail, and resumes following after it is used', async () => {
      const { wrapper, sse, geometry } = await mountWithLiveFeed()

      sse.push(capabilityFrame(1, 'Login'))
      await settle()
      expect(wrapper.find('.live-run__activity-resume').exists()).toBe(false)

      await geometry.userScrollsTo(120)
      expect(wrapper.find('.live-run__activity-resume').exists()).toBe(true)

      await wrapper.find('.live-run__activity-resume').trigger('click')
      expect(geometry.atTail).toBe(true)
      expect(wrapper.find('.live-run__activity-resume').exists()).toBe(false)

      // ...and the next event still lands at the bottom.
      sse.push(capabilityFrame(2, 'Logout'))
      await settle()
      expect(geometry.atTail).toBe(true)
      wrapper.unmount()
    })

    it('resumes following on its own when the operator scrolls back to the bottom', async () => {
      const { wrapper, sse, geometry } = await mountWithLiveFeed()

      sse.push(capabilityFrame(1, 'Login'))
      await settle()
      await geometry.userScrollsTo(120)
      // 1000 - 590 - 400 = 10px from the end: visually at the bottom, which a
      // fractional device-pixel ratio alone can account for.
      await geometry.userScrollsTo(590)

      sse.push(capabilityFrame(2, 'Logout'))
      await settle()

      expect(geometry.atTail).toBe(true)
      expect(wrapper.find('.live-run__activity-resume').exists()).toBe(false)
      wrapper.unmount()
    })
  })
})
