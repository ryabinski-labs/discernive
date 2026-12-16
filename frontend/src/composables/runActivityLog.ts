import type { RunActivityEvent } from './useRunEventStream'

/**
 * Reduces the SSE event stream (`RunActivityEvent[]`, applied one at a
 * time as they arrive) into everything LiveRunPage renders: the
 * human-readable activity log, per-phase progress, the per-capability
 * status grid, and the budget-degrade signal. Framework-free on purpose —
 * `applyRunEvent` is a plain reducer over a plain object, so its parsing of
 * the runner's plain-English messages (`runner/src/pipeline.ts`'s `emit()`
 * calls — the wire contract this module's regexes are written against) is
 * unit-testable with no Vue runtime involved.
 *
 * There is deliberately no structured `capability_key`/cost field on the
 * SSE payload itself (see the ui-live-run task survey) — every derived
 * field below is recovered from the message text the backend already
 * guarantees is plain English (CONVENTIONS.md invariant 2 doesn't cover
 * this, but backend/internal/routes/runs.go's own AC3 does: "never a raw
 * SDKMessage/tool_use/tool_result payload"). A message this module's
 * regexes fail to match still renders verbatim in the log — nothing here
 * ever blocks the human-readable line on successfully parsing it.
 */

export type CapabilityLiveStatus = 'untested' | 'running' | 'pass' | 'warn' | 'blocked'

export interface CapabilityRow {
  [key: string]: unknown
  key: string
  name: string
  status: CapabilityLiveStatus
  detail: string
}

export const PHASE_ORDER = [
  'intake',
  'comprehension',
  'provisioning',
  'recall',
  'testing',
  'handoff',
] as const
export type PhaseId = (typeof PHASE_ORDER)[number]

export const PHASE_LABEL: Record<PhaseId, string> = {
  intake: 'Intake',
  comprehension: 'Comprehension',
  provisioning: 'Provisioning',
  recall: 'Recall',
  testing: 'Testing',
  handoff: 'Hand-off',
}

export type PhaseStatus = 'pending' | 'running' | 'completed' | 'degraded'

export interface ActivityLine {
  seq: number
  event_type: string
  phase?: string
  timestamp: string
  text: string
}

export interface RunActivityState {
  lines: ActivityLine[]
  phases: Record<PhaseId, PhaseStatus>
  capabilities: Map<string, CapabilityRow>
  capabilityOrder: string[]
  testingTotal: number | null
  testingStartedCount: number
  budgetCeilingUsd: number | null
  /** True once an event reports the run budget actually *stopped* the run —
   *  capabilities left untested and marked `blocked (budget)`. Only reachable
   *  under the runner's `enforcement: 'stop'` mode (see runner/src/budget.ts);
   *  the default finishes the assessment instead, which is `budgetOverrun`
   *  below. Independent of ever seeing an exact live spend figure, which the
   *  current event schema never carries — see the module doc comment. */
  budgetDegraded: boolean
  /** True once an event reports the run passed its ceiling and kept testing.
   *  This is a cost signal, not a coverage one: nothing was left unmeasured,
   *  it simply cost more than the ceiling. Kept distinct from
   *  `budgetDegraded` because conflating "spent more" with "measured less"
   *  is what made the old banner promise blocked capabilities on a run that
   *  blocked none. */
  budgetOverrun: boolean
  /** The blocked-reason code (`production_policy`, `testing_phase_failed`, …)
   *  when the testing phase reported that it exercised nothing, else null.
   *  Without this the live run showed 67 capabilities marked blocked, a
   *  Testing phase reading "Completed", and no statement anywhere of the
   *  policy that stopped it — a run that never tested anything looked like a
   *  clean run that found nothing. */
  testingBlockedCode: string | null
  /** The same reason as free text, for a code this build has no copy for. */
  testingBlockedReason: string | null
  terminalEventType: 'run_completed' | 'run_failed' | 'run_cancelled' | null
}

export function createInitialActivityState(): RunActivityState {
  return {
    lines: [],
    phases: {
      intake: 'pending',
      comprehension: 'pending',
      provisioning: 'pending',
      recall: 'pending',
      testing: 'pending',
      handoff: 'pending',
    },
    capabilities: new Map(),
    capabilityOrder: [],
    testingTotal: null,
    testingStartedCount: 0,
    budgetCeilingUsd: null,
    budgetDegraded: false,
    budgetOverrun: false,
    testingBlockedCode: null,
    testingBlockedReason: null,
    terminalEventType: null,
  }
}

/** Anchored on the two `phase_degraded` sentences `runner/src/pipeline.ts`
 *  emits when the testing phase exercised nothing, rather than hunting for a
 *  `code:` token anywhere in the text — a loose match would happily read
 *  "performed" out of "Testing was not performed:" and label the run with it.
 *  A message that does not match leaves the state null and renders verbatim
 *  in the log, exactly like every other unparsed line. */
const TESTING_NOT_PERFORMED =
  /^(?:Testing was not performed|Testing phase exercised none of [^:]*): ([a-z][a-z0-9_]*): ?(.*)$/

/** Seeds the capability grid from `GET /projects/{id}/capabilities` so
 *  every mapped capability appears (as "untested") before the testing
 *  phase — and its `capability_started` events — ever reaches it (UX-1:
 *  the grid has real content from the moment the page opens, not a blank
 *  panel that fills in over the next several minutes). A capability the
 *  events later reference by a key not seeded here (the fetch failed, or
 *  raced the stream) is still added on demand by `applyRunEvent`. */
export function seedCapabilities(
  state: RunActivityState,
  capabilities: { capability_key: string; name: string }[],
): void {
  for (const cap of capabilities) {
    if (state.capabilities.has(cap.capability_key)) continue
    state.capabilities.set(cap.capability_key, {
      key: cap.capability_key,
      name: cap.name,
      status: 'untested',
      detail: 'Not yet tested',
    })
    state.capabilityOrder.push(cap.capability_key)
  }
}

function extractQuoted(message: string): string | null {
  const match = message.match(/"([^"]+)"/)
  return match?.[1] ?? null
}

function upsertCapability(
  state: RunActivityState,
  key: string,
  name: string,
  status: CapabilityLiveStatus,
  detail: string,
) {
  const existing = state.capabilities.get(key)
  if (existing) {
    existing.name = name
    existing.status = status
    existing.detail = detail
    return
  }
  state.capabilities.set(key, { key, name, status, detail })
  state.capabilityOrder.push(key)
}

/** `capability_result` messages repeat only the capability's *name*, not
 *  its `capability_key` (see the module doc comment) — this recovers the
 *  row the matching `capability_started` created, preferring one that's
 *  still `'running'` so two differently-keyed capabilities that happen to
 *  share a display name resolve to whichever is actually in flight. */
function findByName(state: RunActivityState, name: string): CapabilityRow | undefined {
  let firstMatch: CapabilityRow | undefined
  for (const key of state.capabilityOrder) {
    const row = state.capabilities.get(key)
    if (!row || row.name !== name) continue
    if (row.status === 'running') return row
    firstMatch ??= row
  }
  return firstMatch
}

export function applyRunEvent(state: RunActivityState, event: RunActivityEvent): void {
  let text = event.message

  if (event.phase && (PHASE_ORDER as readonly string[]).includes(event.phase)) {
    const phase = event.phase as PhaseId
    if (event.event_type === 'phase_started') state.phases[phase] = 'running'
    else if (event.event_type === 'phase_completed') state.phases[phase] = 'completed'
    else if (event.event_type === 'phase_degraded') state.phases[phase] = 'degraded'
  }

  if (event.event_type === 'run_started') {
    const budgetMatch = event.message.match(/\$([0-9]+(?:\.[0-9]+)?) budget/)
    if (budgetMatch?.[1]) state.budgetCeilingUsd = Number(budgetMatch[1])
  }

  if (event.event_type === 'phase_started' && event.phase === 'testing') {
    const totalMatch = event.message.match(/Testing (\d+) capabilit/)
    if (totalMatch?.[1]) state.testingTotal = Number(totalMatch[1])
  }

  if (event.event_type === 'capability_started') {
    const match = event.message.match(/^Testing capability "([^"]+)" \(([^)]+)\)\.$/)
    if (match) {
      const [, name, key] = match as [string, string, string]
      state.testingStartedCount += 1
      upsertCapability(state, key, name, 'running', 'Testing…')
      const total = state.testingTotal ?? (state.capabilityOrder.length || null)
      text = `Testing capability '${name}' — ${state.testingStartedCount}${total ? ` of ${total}` : ''}`
    }
  }

  if (event.event_type === 'capability_result') {
    const name = extractQuoted(event.message)
    if (name) {
      const row = findByName(state, name)
      const key = row?.key ?? name
      if (/budget is exhausted/i.test(event.message)) {
        upsertCapability(state, key, name, 'blocked', 'blocked (budget)')
        state.budgetDegraded = true
      } else if (/could not be fully exercised/i.test(event.message)) {
        // Not "see finding detail": this branch fires when the runner could
        // not exercise the capability at all, and a run in that state
        // routinely produces no findings whatsoever — a production run left
        // all 67 of its capabilities pointing at a finding that was never
        // written. Sending someone to look for a record that does not exist
        // is worse than saying plainly that nothing was collected.
        upsertCapability(state, key, name, 'blocked', 'blocked — not exercised')
      } else {
        const reasonMatch = event.message.match(/could not be tested: (.+)\.$/i)
        if (reasonMatch?.[1]) {
          upsertCapability(state, key, name, 'blocked', `blocked — ${reasonMatch[1]}`)
        } else {
          const findingsMatch = event.message.match(/(\d+) finding/)
          const count = findingsMatch?.[1] ? Number(findingsMatch[1]) : 0
          upsertCapability(
            state,
            key,
            name,
            count > 0 ? 'warn' : 'pass',
            count > 0 ? `${count} finding${count === 1 ? '' : 's'}` : 'No findings',
          )
        }
      }
    }
  }

  if (event.event_type === 'phase_degraded' && /budget was exhausted/i.test(event.message)) {
    state.budgetDegraded = true
  }

  // The runner's overrun notice (budget.ts `overrunNotice`) — the run passed
  // its ceiling and carried on testing. Matched separately from the sentences
  // above so the page can say what actually happened: more money, not less
  // coverage.
  if (event.event_type === 'phase_degraded' && /passed the \$[\d.]+ run budget/i.test(event.message)) {
    state.budgetOverrun = true
  }

  if (event.event_type === 'phase_degraded' && event.phase === 'testing') {
    const match = event.message.match(TESTING_NOT_PERFORMED)
    if (match) {
      const [, code, reason] = match as [string, string, string]
      state.testingBlockedCode = code
      state.testingBlockedReason = reason.trim() || null
    }
  }

  if (
    event.event_type === 'run_completed' ||
    event.event_type === 'run_failed' ||
    event.event_type === 'run_cancelled'
  ) {
    state.terminalEventType = event.event_type
    // The run is over, so no phase can still be in progress — whatever the
    // chips say, nothing further is coming. A phase left `'running'` here
    // means its closing event never arrived, which is exactly what the
    // hand-off 409 produced: run `dfce4a4e5b3a1453775091283e3e142b` reads
    // "completed" with Hand-off spinning. The runner no longer emits that
    // event too late, but runs recorded before the fix keep their gap, and
    // any future lost event would reopen it.
    //
    // A completed run resolves to `'completed'`: the run's own terminal
    // statement is that it finished, and it could not have finished without
    // the phase doing so. A failed or cancelled run resolves to
    // `'degraded'` — that phase genuinely did not finish, and rendering it
    // green would be the same class of lie in the other direction.
    const unresolved = event.event_type === 'run_completed' ? 'completed' : 'degraded'
    for (const phase of PHASE_ORDER) {
      if (state.phases[phase] === 'running') state.phases[phase] = unresolved
    }
  }

  state.lines.push({
    seq: event.seq,
    event_type: event.event_type,
    phase: event.phase,
    timestamp: event.timestamp,
    text,
  })
}
