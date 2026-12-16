import { describe, expect, it } from 'vitest'
import { applyRunEvent, createInitialActivityState } from '../runActivityLog'
import type { RunActivityEvent } from '../useRunEventStream'

function event(overrides: Partial<RunActivityEvent> & { message: string }): RunActivityEvent {
  return {
    seq: 1,
    event_type: 'phase_degraded',
    timestamp: '2026-08-10T00:00:00.000Z',
    ...overrides,
  }
}

/**
 * The reason the testing phase exercised nothing is parsed out of a plain
 * English sentence (see the module doc comment — there is no structured field
 * on the SSE payload). A loose parser here is worse than none: it would label
 * a run with a word lifted out of the prose around the reason.
 */
describe('applyRunEvent — why the testing phase exercised nothing', () => {
  it('reads the reason code out of the not-performed sentence', () => {
    const state = createInitialActivityState()
    applyRunEvent(
      state,
      event({
        phase: 'testing',
        message:
          'Testing was not performed: production_policy: dynamic capability testing is disabled for production targets; only non-destructive readiness and recall inspection are authorized.',
      }),
    )

    expect(state.testingBlockedCode).toBe('production_policy')
    expect(state.testingBlockedReason).toContain('only non-destructive readiness')
  })

  it('reads it out of the end-of-phase sentence too', () => {
    const state = createInitialActivityState()
    applyRunEvent(
      state,
      event({
        phase: 'testing',
        message:
          'Testing phase exercised none of the 67 mapped capability/capabilities: production_policy: dynamic capability testing is disabled for production targets.',
      }),
    )

    expect(state.testingBlockedCode).toBe('production_policy')
  })

  it('does not mistake a word in the surrounding prose for the reason code', () => {
    const state = createInitialActivityState()
    applyRunEvent(
      state,
      event({ phase: 'testing', message: 'A testing batch degraded (the phase timebox elapsed).' }),
    )

    expect(state.testingBlockedCode).toBeNull()
    expect(state.testingBlockedReason).toBeNull()
    // The line is still shown to the human verbatim — parsing never gates it.
    expect(state.lines.at(-1)?.text).toContain('timebox elapsed')
  })

  it('keeps a caught exception attached to its code rather than splitting on it', () => {
    const state = createInitialActivityState()
    applyRunEvent(
      state,
      event({
        phase: 'testing',
        message:
          'Testing was not performed: testing_phase_failed: Error: connect ECONNREFUSED 10.244.1.7:8080',
      }),
    )

    expect(state.testingBlockedCode).toBe('testing_phase_failed')
    expect(state.testingBlockedReason).toBe('Error: connect ECONNREFUSED 10.244.1.7:8080')
  })

  it('ignores a degrade on another phase', () => {
    const state = createInitialActivityState()
    applyRunEvent(
      state,
      event({ phase: 'comprehension', message: 'Testing was not performed: production_policy: nope.' }),
    )

    expect(state.testingBlockedCode).toBeNull()
  })

  it('starts with no reason, so a healthy run shows no notice', () => {
    expect(createInitialActivityState().testingBlockedCode).toBeNull()
  })
})

/**
 * A phase chip left spinning on a run that is over is a lie the page tells
 * indefinitely — nothing further will ever arrive to clear it. It happened for
 * real: posting the hand-off payload makes the run terminal, the control plane
 * then refuses the hand-off's own `phase_completed` with a 409, and the runner
 * correctly does not retry it. The runner no longer emits that event too late,
 * but every run recorded before that fix still has the gap, and any future lost
 * event would reopen it.
 */
describe('applyRunEvent — a terminal run leaves no phase in progress', () => {
  function startHandoff(state: ReturnType<typeof createInitialActivityState>) {
    applyRunEvent(
      state,
      event({
        event_type: 'phase_started',
        phase: 'handoff',
        message: 'Assembling the final hand-off payload.',
      }),
    )
    expect(state.phases.handoff).toBe('running')
  }

  it('closes a hand-off phase whose completion event never arrived', () => {
    const state = createInitialActivityState()
    startHandoff(state)

    applyRunEvent(
      state,
      event({ event_type: 'run_completed', message: 'Run abc completed (termination_reason: completed).' }),
    )

    expect(state.phases.handoff).toBe('completed')
  })

  it('does not paint a phase green on a run that failed', () => {
    const state = createInitialActivityState()
    startHandoff(state)

    applyRunEvent(
      state,
      event({ event_type: 'run_failed', message: 'Run abc failed: control plane returned 503.' }),
    )

    // The phase genuinely did not finish. Reporting it complete would be the
    // same lie as the stuck chip, pointed the other way.
    expect(state.phases.handoff).toBe('degraded')
  })

  it('does not paint a phase green on a cancelled run either', () => {
    const state = createInitialActivityState()
    startHandoff(state)

    applyRunEvent(
      state,
      event({ event_type: 'run_cancelled', message: 'Run abc was cancelled by the operator.' }),
    )

    expect(state.phases.handoff).toBe('degraded')
  })

  it('leaves a phase that already reported its own outcome alone', () => {
    const state = createInitialActivityState()
    applyRunEvent(
      state,
      event({
        event_type: 'phase_degraded',
        phase: 'testing',
        message: 'Testing was not performed: production_policy: policy.',
      }),
    )

    applyRunEvent(state, event({ event_type: 'run_completed', message: 'Run abc completed.' }))

    // Only `'running'` is unresolved. A degrade the run actually reported must
    // survive the run completing, or a policy-blocked run goes green at the end.
    expect(state.phases.testing).toBe('degraded')
  })

  it('does not start phases that never ran', () => {
    const state = createInitialActivityState()
    applyRunEvent(state, event({ event_type: 'run_completed', message: 'Run abc completed.' }))

    expect(state.phases.intake).toBe('pending')
    expect(state.phases.handoff).toBe('pending')
  })
})
