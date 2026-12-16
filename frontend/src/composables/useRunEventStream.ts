import { unref, type Ref } from 'vue'

import { api } from '../api'

/**
 * Consumes `GET /runs/{id}/events` (backend/internal/routes/runs.go's
 * `handleRunEvents`, PRD §8.2) — LiveRunPage's SSE activity stream.
 *
 * A native `EventSource` can't set the `Authorization: Bearer` header
 * `requireSession` demands (see the ui-live-run task survey), so this
 * reads the response body of `api.stream()` as a raw
 * `ReadableStream<Uint8Array>` and parses SSE frames by hand. That also
 * makes the parser a plain, framework-free function (`parseSseFrame`,
 * `splitSseFrames`) unit-testable with no Vue runtime or network involved.
 *
 * Resume semantics (AC3 — "no duplicated or missing lines" across a
 * drop/reconnect): the server's `Last-Event-ID` replay is driven by a
 * `?lastEventId=` query param here (a plain fetch call can't set the
 * `Last-Event-ID` *header* `EventSource` would send automatically on
 * reconnect — the server already accepts the same watermark via query
 * param as its documented fallback for exactly this kind of client,
 * `parseLastEventID` in runs.go). `lastSeq` persists across reconnects
 * (it's a variable captured by the closure below, not component state
 * that could reset), and every incoming event is also deduped against it
 * client-side (`payload.seq <= lastSeq` is dropped) as a second, redundant
 * guard against ever rendering the same line twice.
 */

export interface RunActivityEvent {
  seq: number
  event_type: string
  phase?: string
  message: string
  timestamp: string
}

interface ParsedSseFrame {
  id?: string
  event?: string
  data?: string
  /** True for a comment-only frame (the heartbeat's `: heartbeat`) or an
   *  otherwise-empty frame — never carries an `event_type` payload, but
   *  still proves the connection is alive (UX-1). */
  isComment: boolean
}

/** Splits an accumulated buffer into complete SSE frames (each terminated
 *  by a blank line) plus whatever incomplete tail remains — the same
 *  buffering a chunked streamed body needs regardless of parser. */
export function splitSseFrames(buffer: string): { frames: string[]; rest: string } {
  const frames: string[] = []
  let rest = buffer.replace(/\r\n/g, '\n')
  let boundary = rest.indexOf('\n\n')
  while (boundary !== -1) {
    frames.push(rest.slice(0, boundary))
    rest = rest.slice(boundary + 2)
    boundary = rest.indexOf('\n\n')
  }
  return { frames, rest }
}

/** Parses one complete SSE frame's `id:`/`event:`/`data:` lines. A frame
 *  made entirely of comment (`:`-prefixed) or blank lines — the
 *  heartbeat — reports `isComment: true` with everything else undefined. */
export function parseSseFrame(frame: string): ParsedSseFrame {
  const lines = frame.split('\n')
  let id: string | undefined
  let event: string | undefined
  let data: string | undefined
  let sawContent = false

  for (const line of lines) {
    if (line === '' || line.startsWith(':')) continue
    sawContent = true
    if (line.startsWith('id:')) id = line.slice(3).trim()
    else if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:'))
      data = data === undefined ? line.slice(5).trim() : `${data}\n${line.slice(5).trim()}`
  }

  if (!sawContent) return { isComment: true }
  return { id, event, data, isComment: false }
}

export interface RunEventStreamCallbacks {
  /** A well-formed run event was parsed and is new (not already delivered
   *  this session). */
  onEvent: (event: RunActivityEvent) => void
  /** Any frame at all arrived — heartbeat comment or real event. Drives
   *  the "still working — last update Ns ago" watchdog (UX-1, AC2); never
   *  fires for a raw named event alone so a silent-but-connected stream
   *  still counts as activity. */
  onActivity: () => void
  /** The live connection's up/down state changed — drives a "reconnecting…"
   *  treatment rather than letting the view go silent and look stalled. */
  onConnectionChange?: (connected: boolean) => void
}

export interface RunEventStream {
  start: () => void
  stop: () => void
}

const RECONNECT_DELAY_MS = 1500

/** Opens (and keeps re-opening) the SSE connection for one run. Call
 *  `start()` once (e.g. `onMounted`) and `stop()` on teardown
 *  (`onBeforeUnmount`) — `stop()` aborts any in-flight request and cancels
 *  the pending reconnect timer so nothing fires after the page unmounts. */
export function useRunEventStream(
  runId: Ref<string> | string,
  callbacks: RunEventStreamCallbacks,
): RunEventStream {
  let lastSeq = 0
  let controller: AbortController | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  async function connect() {
    if (stopped) return
    controller = new AbortController()

    try {
      const response = await api.stream(`/runs/${unref(runId)}/events`, {
        query: lastSeq > 0 ? { lastEventId: lastSeq } : undefined,
        signal: controller.signal,
      })
      callbacks.onConnectionChange?.(true)

      const reader = response.body?.getReader()
      if (!reader) throw new Error('useRunEventStream: this browser cannot stream a fetch response body.')

      const decoder = new TextDecoder()
      let buffer = ''

      // server closes the stream (terminal run status) or stop() aborts it.
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        const { frames, rest } = splitSseFrames(buffer)
        buffer = rest

        for (const frame of frames) {
          const parsed = parseSseFrame(frame)
          callbacks.onActivity()
          if (parsed.isComment || parsed.data === undefined) continue

          let payload: RunActivityEvent
          try {
            payload = JSON.parse(parsed.data) as RunActivityEvent
          } catch {
            // Malformed data — never surface the raw text; skip the frame.
            continue
          }
          if (typeof payload.seq !== 'number' || payload.seq <= lastSeq) continue
          lastSeq = payload.seq
          callbacks.onEvent(payload)
        }
      }
    } catch {
      // Aborted by stop(), or the connection dropped — either way fall
      // through to the reconnect scheduling below (skipped if stopped).
    } finally {
      callbacks.onConnectionChange?.(false)
      if (!stopped) {
        reconnectTimer = setTimeout(() => {
          void connect()
        }, RECONNECT_DELAY_MS)
      }
    }
  }

  return {
    start() {
      stopped = false
      void connect()
    },
    stop() {
      stopped = true
      controller?.abort()
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
    },
  }
}
