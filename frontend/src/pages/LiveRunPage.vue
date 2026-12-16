<script setup lang="ts">
/**
 * The live run view (PRD §9.1 item 4, UX-1): `GET /runs/{id}/events`'s SSE
 * activity stream rendered as a human-readable log, phase progress, a
 * per-capability status grid, a budget meter, cancel, and — once the run
 * completes — a one-click link to its report. Replaces ui-dashboard's
 * polling placeholder (see the git history of this file) now that the SSE
 * endpoint (api-runs-sse) exists.
 *
 * UX-1 is binding: "a long-running agentic process must never look
 * stalled." Three separate mechanisms carry that here: the activity log
 * itself (a new line at least every few seconds during testing), the
 * phase-progress row (always shows which of the six phases is active), and
 * the "still working — last update Ns ago" watchdog (AC2) — driven by
 * *any* SSE frame, including the server's 15s heartbeat comment, so a slow
 * phase with no capability events yet still visibly proves the connection
 * is alive rather than going silent.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api, ApiError } from '../api'
import { retryLabelFor } from '../utils/apiError'
import AppButton from '../components/AppButton.vue'
import AppModal from '../components/AppModal.vue'
import AppTable, { type TableColumn } from '../components/AppTable.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import InlineNotice from '../components/InlineNotice.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import SelectField, { type SelectOption } from '../components/SelectField.vue'
import StatusDot, { type Status } from '../components/StatusDot.vue'
import TextField from '../components/TextField.vue'
import {
  applyRunEvent,
  createInitialActivityState,
  PHASE_LABEL,
  PHASE_ORDER,
  seedCapabilities,
  type CapabilityRow,
  type PhaseStatus,
} from '../composables/runActivityLog'
import { useRunEventStream, type RunActivityEvent } from '../composables/useRunEventStream'

// Wire shape of GET /runs/{id} — mirrors backend/internal/db.Run's JSON
// tags (hand-typed: see docs/CONVENTIONS.md — generated types.gen.ts
// covers only the runner-emitted schemas, not this REST resource).
// budget_max_usd/budget_spent_usd and score/coverage are only ever
// non-zero once the run reaches a terminal state (backend/internal/runs's
// completeWithComputedScore / IngestResults are the only writers) — see
// budgetCeilingUsd below for where the *live* ceiling comes from instead.
interface RunResponse {
  run_id: string
  project_id: string
  enqueued_at: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  budget_max_usd?: number
  budget_spent_usd?: number
  score?: number
  coverage?: number
  // Set by backend/internal/db.FailRun/FailExpiredLeaseRun — a human-
  // readable, stage-naming explanation of why this run is "failed" (e.g.
  // "dispatch: resolving project ...", a dead dispatcher's stale lease).
  // Rendered verbatim (AC2); never parsed or matched against.
  failure_reason?: string
}

interface ProjectCapability {
  capability_key: string
  name: string
}
interface ProjectCapabilitiesResponse {
  capabilities: (ProjectCapability & { removed?: boolean })[]
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled'])
// Any frame older than this without a fresh one is unambiguously stalled,
// not merely "the next line hasn't arrived yet" — well past the server's
// own 15s heartbeat interval (backend/internal/routes/runs.go's
// HeartbeatInterval), so a healthy connection never spends long here.
const STALL_THRESHOLD_S = 20
// SSE provides the live timeline, but a runner may fail before it can post a
// terminal event. Refreshing the run resource prevents that case stranding an
// already-open page on its initial queued/running snapshot.
const STATUS_REFRESH_INTERVAL_MS = 10_000

const route = useRoute()
const router = useRouter()

const runId = computed(() => String(route.params.runId ?? ''))

const status = ref<'loading' | 'error' | 'ready'>('loading')
const errorMessage = ref('')
// undefined once the failure is a not-found — see utils/apiError.ts.
const errorRetryLabel = ref<string | undefined>('Retry')
const run = ref<RunResponse | null>(null)
const cancelling = ref(false)
const cancelError = ref('')
const cancelModalOpen = ref(false)
const connected = ref(false)
const hasConnectedOnce = ref(false)
const lastActivityAt = ref<number | null>(null)
const nowTick = ref(Date.now())

const activity = reactive(createInitialActivityState())

const capabilityStatusFilter = ref('all')
const capabilitySearch = ref('')

// The activity log is the one boxed scroll region this page is allowed (see
// its CSS comment and styles/__tests__/nested-scroll.spec.ts, both of which
// justify the box by claiming the newest line is always in view). Nothing was
// making that true: the box kept its initial scroll position while the run
// appended forty-eight capability lines below the fold, so the operator had to
// chase the feed downward to watch a run they were already watching.
//
// So the box follows its tail, with the caveat every terminal pager makes:
// following stops the moment the operator scrolls up to read an earlier line,
// and resumes when they come back to the bottom. Yanking someone off the line
// they are reading is worse than a viewport that has gone stale by their own
// choice — and `tailPaused` below gives that choice a way back.
const activityLog = ref<HTMLElement | null>(null)
const followActivityTail = ref(true)
// Fractional device-pixel ratios mean scrollTop + clientHeight seldom lands
// exactly on scrollHeight even when the box is visually at its end.
const TAIL_SLACK_PX = 24

function distanceFromTail(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight
}

function onActivityScroll(): void {
  const el = activityLog.value
  if (el === null) return
  followActivityTail.value = distanceFromTail(el) <= TAIL_SLACK_PX
}

function scrollActivityToTail(): void {
  const el = activityLog.value
  if (el === null) return
  el.scrollTop = el.scrollHeight
}

function resumeActivityTail(): void {
  followActivityTail.value = true
  scrollActivityToTail()
}

// Only offered once there is something below the fold to come back to, so it
// never appears on a log short enough to read whole.
const tailPaused = computed(() => !followActivityTail.value && activity.lines.length > 0)

// The stream replays a run's stored history on connect, so this fires in
// bursts (one per line) as well as one line at a time during testing.
watch(
  () => activity.lines.length,
  async () => {
    if (!followActivityTail.value) return
    await nextTick()
    scrollActivityToTail()
  },
)

let tickHandle: ReturnType<typeof setInterval> | null = null
let lastStatusRefreshAt = 0
let statusRefreshInFlight = false
const eventStream = useRunEventStream(runId, {
  onEvent: (event: RunActivityEvent) => {
    applyRunEvent(activity, event)
    lastActivityAt.value = Date.now()
  },
  onActivity: () => {
    lastActivityAt.value = Date.now()
  },
  onConnectionChange: (isConnected) => {
    connected.value = isConnected
    if (isConnected) {
      hasConnectedOnce.value = true
      return
    }
    // A terminal run's stream has nothing further to say — the backend
    // itself never closes it (a terminal run's connection just heartbeats
    // forever once its stored history is replayed), but a dropped/closed
    // connection (a proxy timeout, a test harness, anything else) must
    // never be treated as "reconnect and try again" once the run is
    // already done (AC1): that reconnect loop is exactly what left this
    // screen ticking forever on a stranded run. stop() runs synchronously
    // here, inside connect()'s own onConnectionChange(false) call, before
    // its finally block decides whether to schedule a reconnect — so this
    // suppresses that reconnect rather than racing it.
    if (run.value && TERMINAL_STATUSES.has(run.value.status)) eventStream.stop()
  },
})

const isTerminal = computed(() => (run.value ? TERMINAL_STATUSES.has(run.value.status) : false))
const canCancel = computed(() =>
  run.value ? run.value.status === 'queued' || run.value.status === 'running' : false,
)
const statusDotStatus = computed<Status | null>(() => (run.value ? (run.value.status as Status) : null))

const secondsSinceUpdate = computed(() => {
  if (lastActivityAt.value === null) return 0
  return Math.max(0, Math.floor((nowTick.value - lastActivityAt.value) / 1000))
})
const looksStalled = computed(() => !isTerminal.value && secondsSinceUpdate.value >= STALL_THRESHOLD_S)

async function loadRun() {
  const next = await api.get<RunResponse>(`/runs/${runId.value}`)
  run.value = next
  return next
}

async function fetchCapabilities(projectId: string) {
  try {
    const res = await api.get<ProjectCapabilitiesResponse>(`/projects/${projectId}/capabilities`)
    seedCapabilities(
      activity,
      res.capabilities.filter((c) => !c.removed),
    )
  } catch {
    // The capability grid still builds itself from capability_started/
    // capability_result events alone (runActivityLog.ts adds rows on
    // demand) — a failed pre-seed only means the grid is empty a little
    // longer, never a page-level error.
  }
}

function onStreamTerminal() {
  eventStream.stop()
  if (tickHandle !== null) {
    clearInterval(tickHandle)
    tickHandle = null
  }
  // Picks up the authoritative budget_spent_usd/score/coverage that only
  // exist once the run is terminal (see RunResponse's doc comment) —
  // best-effort: the terminal status itself already came from the SSE
  // event, so a failure here degrades the budget meter's final numbers,
  // never the header's status.
  void loadRun().catch(() => {})
}

watch(
  () => activity.terminalEventType,
  (terminalEventType) => {
    if (!terminalEventType) return
    if (run.value)
      run.value = {
        ...run.value,
        status:
          terminalEventType === 'run_completed'
            ? 'completed'
            : terminalEventType === 'run_failed'
              ? 'failed'
              : 'cancelled',
      }
    onStreamTerminal()
  },
)

async function retry() {
  status.value = 'loading'
  errorMessage.value = ''
  try {
    const next = await loadRun()
    status.value = 'ready'
    if (!TERMINAL_STATUSES.has(next.status)) startTicking()
    eventStream.start()
  } catch (error) {
    errorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'This run could not be loaded. Check your connection and try again.'
    errorRetryLabel.value = retryLabelFor(error)
    status.value = 'error'
  }
}

function startTicking() {
  if (lastActivityAt.value === null) lastActivityAt.value = Date.now()
  nowTick.value = Date.now()
  if (tickHandle !== null) return
  tickHandle = setInterval(() => {
    const now = Date.now()
    nowTick.value = now
    if (statusRefreshInFlight || now - lastStatusRefreshAt < STATUS_REFRESH_INTERVAL_MS) return

    lastStatusRefreshAt = now
    statusRefreshInFlight = true
    void loadRun()
      .then((next) => {
        if (TERMINAL_STATUSES.has(next.status)) onStreamTerminal()
      })
      // The SSE connection remains the primary live transport. A failed
      // status refresh must not turn an otherwise healthy run page into an
      // error state.
      .catch(() => {})
      .finally(() => {
        statusRefreshInFlight = false
      })
  }, 1000)
}

async function cancelRun() {
  if (!run.value) return
  cancelling.value = true
  cancelError.value = ''
  try {
    const next = await api.post<RunResponse>(`/runs/${run.value.run_id}/cancel`)
    run.value = next
    cancelModalOpen.value = false
  } catch (error) {
    cancelError.value =
      error instanceof ApiError ? error.message : 'This run could not be cancelled. Try again.'
  } finally {
    cancelling.value = false
  }
}

function openReport() {
  void router.push({ name: 'report', params: { runId: runId.value } })
}

const CAPABILITY_FILTER_OPTIONS: SelectOption[] = [
  { value: 'all', label: 'All statuses' },
  { value: 'untested', label: 'Untested' },
  { value: 'running', label: 'Running' },
  { value: 'pass', label: 'Pass' },
  { value: 'warn', label: 'Warning' },
  { value: 'blocked', label: 'Blocked' },
]

const capabilityRows = computed<CapabilityRow[]>(() =>
  activity.capabilityOrder
    .map((key) => activity.capabilities.get(key))
    .filter((row): row is CapabilityRow => !!row),
)
const filteredCapabilityRows = computed(() => {
  const query = capabilitySearch.value.trim().toLowerCase()
  return capabilityRows.value.filter((row) => {
    if (capabilityStatusFilter.value !== 'all' && row.status !== capabilityStatusFilter.value) return false
    if (query && !row.name.toLowerCase().includes(query)) return false
    return true
  })
})
function clearCapabilityFilters() {
  capabilityStatusFilter.value = 'all'
  capabilitySearch.value = ''
}

const capabilityColumns: TableColumn[] = [
  { key: 'status', label: 'Status', width: '9rem' },
  // `wrap`, for the same reason the findings table wraps its statement column:
  // the capability name *is* the row. Clipped to one line it read "Submit a
  // quote request from the pricing…" — the one column a reader opens this
  // table for was the only one they could not finish reading, while Status and
  // Detail sat on fixed tracks wide enough for "Not yet tested" and nothing
  // else needed the space.
  { key: 'name', label: 'Capability', wrap: true },
  { key: 'detail', label: 'Detail', width: '14rem' },
]

const PHASE_STATUS_LABEL: Record<PhaseStatus, string> = {
  pending: 'Not started',
  running: 'In progress',
  completed: 'Completed',
  degraded: 'Degraded',
}
function phaseDotStatus(phaseStatus: PhaseStatus): Status {
  if (phaseStatus === 'pending') return 'untested'
  if (phaseStatus === 'degraded') return 'warn'
  return phaseStatus
}

// --- Budget meter (AC4) -----------------------------------------------
// The event schema carries no incremental spend figure (see
// runActivityLog.ts's doc comment) — budget_spent_usd only exists once the
// run is terminal. Before that, the meter shows the live ceiling
// (parsed from the run_started event) and, once any event reports the
// governor's threshold reached, switches straight to the degrade notice
// rather than rendering a fabricated percentage.
const budgetCeilingUsd = computed(() => run.value?.budget_max_usd || activity.budgetCeilingUsd)
const budgetSpentUsd = computed(() => (isTerminal.value ? (run.value?.budget_spent_usd ?? null) : null))
const budgetPercent = computed(() => {
  if (budgetSpentUsd.value === null || !budgetCeilingUsd.value) return null
  return Math.min(100, Math.round((budgetSpentUsd.value / budgetCeilingUsd.value) * 100))
})
// A terminal run with no spend on it is not "still counting" — it ended
// without reporting one, and that is a different sentence. The caption used
// to fall through to "the running total is reported once the run completes"
// in this state, which told the operator of a run that had already completed
// to wait for a number that was never coming — while the meter beside it sat
// at 0% for a run that had in fact spent its whole comprehension ceiling.
//
// Runs that fail now report their spend, so this is the narrower case it
// always should have been: a run that died before it could say anything at
// all, or one that failed before its ceiling was even parsed.
const budgetSpendUnreported = computed(() => isTerminal.value && budgetSpentUsd.value === null)

// Two different things used to be one banner, and it fired at 80%: "This run
// has crossed 80% of its $8.00 budget — it will finish and report what was
// completed, and remaining capabilities will be marked blocked (budget)."
// Every clause of that was a problem. 80% was never the ceiling, so the
// warning arrived while a fifth of the budget was still unspent; and the
// promise of blocked capabilities is now simply false, because the runner
// defaults to finishing the assessment and reporting the overrun instead
// (runner/src/budget.ts). Worse, the notice *replaced* the meter, so the
// moment the number mattered most it was the one thing not on screen.
//
// So: the meter always renders, and the two outcomes are told apart.
// `budgetStopped` is the one that costs coverage; `budgetOverrun` only ever
// costs money.
const budgetStopped = computed(() => activity.budgetDegraded)
const budgetOverrun = computed(() => {
  if (activity.budgetOverrun) return true
  if (budgetSpentUsd.value === null || !budgetCeilingUsd.value) return false
  return budgetSpentUsd.value > budgetCeilingUsd.value
})

// --- Testing did not run ----------------------------------------------
// A run whose testing phase exercised nothing still fills the capability
// grid with rows and still reaches "completed". Every visible signal on this
// page therefore looked like a finished assessment; only the blocked count
// hinted otherwise, and nothing said why. These sentences describe the
// *live run* ("no capability was exercised"), not the report ("there is no
// score") — same codes, different question being answered, so the copy is
// deliberately not shared with ReportPage.
const TESTING_BLOCKED_COPY: Record<string, string> = {
  production_policy:
    'No capability was exercised. This run targets a production environment, and the platform performs only non-destructive readiness and recall inspection against production — it does not drive functional or reliability tests there. Point the project at a non-production deployment for a graded run.',
  budget:
    'No capability was exercised: the run budget was exhausted before testing could start. Raising the run budget will let testing proceed.',
  testing_phase_failed:
    'No capability was exercised: the testing phase failed before it could reach them. This is a platform fault, not a result about the product under test.',
}

const testingBlockedMessage = computed(() => {
  const code = activity.testingBlockedCode
  if (code === null) return null
  return TESTING_BLOCKED_COPY[code] ?? activity.testingBlockedReason
})

// A deliberate policy decision is not a malfunction and must not be coloured
// like one; a testing phase that crashed is, and must not be coloured like a
// considered choice.
const DELIBERATE_BLOCKS = new Set(['production_policy', 'budget'])
const testingBlockedTone = computed(() =>
  activity.testingBlockedCode !== null && DELIBERATE_BLOCKS.has(activity.testingBlockedCode)
    ? ('neutral' as const)
    : ('danger' as const),
)

onMounted(async () => {
  status.value = 'loading'
  try {
    const initial = await loadRun()
    status.value = 'ready'
    void fetchCapabilities(initial.project_id)
    if (!TERMINAL_STATUSES.has(initial.status)) startTicking()
    eventStream.start()
  } catch (error) {
    errorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'This run could not be loaded. Check your connection and try again.'
    errorRetryLabel.value = retryLabelFor(error)
    status.value = 'error'
  }
})

onBeforeUnmount(() => {
  eventStream.stop()
  if (tickHandle !== null) clearInterval(tickHandle)
})
</script>

<template>
  <section class="live-run">
    <header class="live-run__header">
      <h1 class="live-run__title">Run</h1>
      <p class="live-run__subtitle">
        <code>{{ runId }}</code>
      </p>
    </header>

    <div v-if="status === 'loading' && !run" class="live-run__loading">
      <LoadingSkeleton variant="card" />
    </div>

    <ErrorBanner
      v-else-if="status === 'error'"
      title="Run failed to load"
      :description="errorMessage"
      :retry-label="errorRetryLabel"
      @retry="retry"
    />

    <template v-else-if="run">
      <div class="live-run__status" role="status">
        <StatusDot v-if="statusDotStatus" :status="statusDotStatus" size="md" />
        <span class="live-run__status-label">{{ run.status }}</span>
        <span
          v-if="!isTerminal"
          class="live-run__watching"
          :class="{ 'live-run__watching--stalled': looksStalled }"
        >
          still working — last update {{ secondsSinceUpdate }}s ago
          <span v-if="!connected && hasConnectedOnce" class="live-run__reconnecting">(reconnecting…)</span>
        </span>
        <div class="live-run__header-actions">
          <AppButton v-if="canCancel" variant="danger" :loading="cancelling" @click="cancelModalOpen = true">
            Cancel run
          </AppButton>
          <AppButton v-if="run.status === 'completed'" variant="primary" @click="openReport">
            Open report
          </AppButton>
        </div>
      </div>

      <!-- AC2 — the run's own failure_reason, verbatim, once it reaches
           terminal `failed` (the lifecycle fix means a stranded run now
           always gets one — see FailRun/FailExpiredLeaseRun). -->
      <ErrorBanner
        v-if="run.status === 'failed'"
        title="Run failed"
        :description="run.failure_reason || 'This run failed before it could record a reason.'"
      />

      <ErrorBanner v-if="cancelError" title="Could not cancel run" :description="cancelError" />

      <!-- Placed above the phase chips on purpose: those chips are the thing
           this notice contradicts. Without it the page reads as an assessment
           that ran and found nothing. -->
      <InlineNotice v-if="testingBlockedMessage" :tone="testingBlockedTone">
        {{ testingBlockedMessage }}
      </InlineNotice>

      <AppModal :open="cancelModalOpen" title="Cancel this run?" @close="cancelModalOpen = false">
        <p>
          The run will stop where it is. Capabilities already tested keep their results; anything not yet
          reached stays untested. This cannot be undone.
        </p>
        <template #footer>
          <AppButton variant="ghost" :disabled="cancelling" @click="cancelModalOpen = false"
            >Keep running</AppButton
          >
          <AppButton variant="danger" :loading="cancelling" @click="cancelRun">Cancel run</AppButton>
        </template>
      </AppModal>

      <section class="live-run__section" aria-labelledby="live-run-phases-heading">
        <h2 id="live-run-phases-heading" class="live-run__section-title">Phases</h2>
        <ol class="live-run__phases">
          <li v-for="phase in PHASE_ORDER" :key="phase" class="live-run__phase">
            <StatusDot :status="phaseDotStatus(activity.phases[phase])" size="sm" />
            <span class="live-run__phase-name">{{ PHASE_LABEL[phase] }}</span>
            <span class="live-run__phase-status">{{ PHASE_STATUS_LABEL[activity.phases[phase]] }}</span>
          </li>
        </ol>
      </section>

      <section class="live-run__section" aria-labelledby="live-run-budget-heading">
        <h2 id="live-run-budget-heading" class="live-run__section-title">Budget</h2>
        <InlineNotice v-if="budgetStopped" tone="danger">
          This run reached its
          <template v-if="budgetCeilingUsd">${{ budgetCeilingUsd.toFixed(2) }}</template>
          <template v-else>run</template>
          budget and stopped dispatching new tests. The capabilities it never reached are marked blocked
          (budget) and are not counted against the score.
        </InlineNotice>
        <InlineNotice v-else-if="budgetOverrun" tone="warn">
          This run has passed its
          <template v-if="budgetCeilingUsd">${{ budgetCeilingUsd.toFixed(2) }}</template>
          <template v-else>run</template>
          budget and is still testing, so every capability is measured rather than left blocked. It will cost
          more than the ceiling.
        </InlineNotice>
        <div
          class="live-run__budget-meter"
          role="img"
          :aria-label="
            budgetPercent !== null ? `Budget spend ${budgetPercent}% of ceiling` : 'Budget spend not reported'
          "
        >
          <div class="live-run__budget-meter-fill" :style="{ width: `${budgetPercent ?? 0}%` }" />
        </div>
        <p class="live-run__budget-caption">
          <template v-if="budgetSpentUsd !== null && budgetCeilingUsd">
            ${{ budgetSpentUsd.toFixed(2) }} of ${{ budgetCeilingUsd.toFixed(2) }} spent ({{
              budgetPercent
            }}%)
          </template>
          <template v-else-if="budgetSpendUnreported && budgetCeilingUsd">
            This run ended without reporting what it spent. The ceiling in force was ${{
              budgetCeilingUsd.toFixed(2)
            }}.
          </template>
          <template v-else-if="budgetSpendUnreported">
            This run ended without reporting what it spent.
          </template>
          <template v-else-if="budgetCeilingUsd">
            Tracking spend against a ${{ budgetCeilingUsd.toFixed(2) }} ceiling — the running total is
            reported once the run completes.
          </template>
          <template v-else> Waiting for the run to report its budget ceiling. </template>
        </p>
      </section>

      <div class="live-run__grid">
        <section
          class="live-run__section live-run__section--activity"
          aria-labelledby="live-run-activity-heading"
        >
          <h2 id="live-run-activity-heading" class="live-run__section-title">Activity</h2>
          <div class="live-run__activity-viewport">
            <div
              ref="activityLog"
              class="live-run__activity-log"
              role="log"
              aria-live="polite"
              aria-labelledby="live-run-activity-heading"
              tabindex="0"
              @scroll.passive="onActivityScroll"
            >
              <p v-if="activity.lines.length === 0" class="live-run__activity-empty">
                Waiting for the run to start…
              </p>
              <p v-for="line in activity.lines" :key="line.seq" class="live-run__activity-line">
                <span class="live-run__activity-time">{{
                  new Date(line.timestamp).toLocaleTimeString()
                }}</span>
                <span>{{ line.text }}</span>
              </p>
            </div>
            <button
              v-if="tailPaused"
              type="button"
              class="live-run__activity-resume"
              @click="resumeActivityTail"
            >
              Jump to latest
            </button>
          </div>
        </section>

        <section class="live-run__section" aria-labelledby="live-run-capabilities-heading">
          <h2 id="live-run-capabilities-heading" class="live-run__section-title">
            Capabilities
            <span v-if="capabilityRows.length" class="live-run__section-count"
              >({{ capabilityRows.length }})</span
            >
          </h2>

          <template v-if="capabilityRows.length === 0">
            <EmptyState
              title="No capabilities yet"
              description="Capabilities appear here once comprehension finds the Capability Map, and are marked as testing starts."
            />
          </template>
          <template v-else>
            <div v-if="capabilityRows.length > 20" class="live-run__capability-filters">
              <SelectField
                v-model="capabilityStatusFilter"
                label="Filter by status"
                hide-label
                :options="CAPABILITY_FILTER_OPTIONS"
              />
              <TextField
                v-model="capabilitySearch"
                label="Search capabilities"
                hide-label
                placeholder="Search by name…"
              />
            </div>

            <EmptyState
              v-if="filteredCapabilityRows.length === 0"
              title="No capabilities match these filters"
              description="Try a different status or clear the search to see the full list."
            >
              <template #action>
                <AppButton variant="secondary" @click="clearCapabilityFilters">Clear filters</AppButton>
              </template>
            </EmptyState>
            <AppTable
              v-else
              ariaLabel="Capability status"
              :columns="capabilityColumns"
              :rows="filteredCapabilityRows"
              :row-key="(row: CapabilityRow) => row.key"
              stack-below="sm"
            >
              <template #cell-status="{ row }">
                <span class="live-run__capability-status">
                  <StatusDot :status="(row as CapabilityRow).status" size="sm" />
                  {{ (row as CapabilityRow).status }}
                </span>
              </template>
            </AppTable>
          </template>
        </section>
      </div>

      <div class="live-run__actions">
        <AppButton v-if="run.status === 'failed'" variant="secondary" disabled>
          Run failed — no report was produced
        </AppButton>
        <AppButton v-if="run.status === 'cancelled'" variant="ghost" disabled> Run was cancelled </AppButton>
        <AppButton variant="ghost" :to="{ name: 'dashboard' }">Back to dashboard</AppButton>
      </div>
    </template>
  </section>
</template>

<style scoped>
.live-run {
  max-width: 72rem;
  margin: 0 auto;
  padding: var(--space-8) var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}

.live-run__header {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.live-run__title {
  font-size: var(--text-xl);
  font-weight: var(--weight-bold);
  color: var(--color-text);
}

.live-run__subtitle code {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.live-run__loading {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.live-run__status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding: var(--space-4);
  background: var(--color-surface);
  border: var(--border-hairline);
  border-radius: var(--radius-lg);
}

.live-run__status-label {
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
  text-transform: capitalize;
}

.live-run__watching {
  font-size: var(--text-xs);
  color: var(--color-text-faint);
}

.live-run__watching--stalled {
  color: var(--color-warn-text);
  font-weight: var(--weight-medium);
}

.live-run__reconnecting {
  color: var(--color-warn-text);
  font-weight: var(--weight-medium);
}

.live-run__header-actions {
  margin-left: auto;
  display: flex;
  gap: var(--space-2);
}

.live-run__section {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-width: 0;
}

/* A page section heading was one pixel from the subsection heading below
 * it and shared its weight and colour, so the hierarchy existed in the
 * markup and nowhere on screen. --text-md (16px) puts real distance
 * between a section and both the 13px body text and the subsections
 * under it, without reaching for the 20px display size this dense a
 * layout would not carry. */
.live-run__section-title {
  font-size: var(--text-md);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.live-run__section-count {
  color: var(--color-text-faint);
  font-weight: var(--weight-regular);
  text-transform: none;
  letter-spacing: normal;
}

/* A grid rather than `flex-wrap`, for two reasons that both show up worst at
   the narrow end. Flex items size to their content, so "Intake / Not started"
   and "Comprehension / In progress" are visibly different widths — stacked one
   per line at 390px that reads as a ragged column of mismatched boxes, not as
   one progress indicator. And a wrapping flex row breaks wherever it runs out
   of room, which strands a single chip alone on the last line.

   The column counts below all divide PHASE_ORDER.length exactly, so every row
   is full and no phase is ever orphaned — see
   src/styles/__tests__/phase-grid.spec.ts, which fails if a phase is added
   without revisiting them. Widths come from the BREAKPOINTS scale
   (src/styles/breakpoints.ts): md=768, xl=1280. One chip needs roughly 14rem
   to keep its label and status on one line, which is what rules out packing
   all six across at anything narrower than xl. */
.live-run__phases {
  display: grid;
  grid-template-columns: 1fr;
  gap: var(--space-3);
  list-style: none;
  margin: 0;
  padding: 0;
}

@media (min-width: 768px) {
  .live-run__phases {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (min-width: 1280px) {
  .live-run__phases {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

.live-run__phase {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  background: var(--color-surface);
  border: var(--border-hairline);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
}

.live-run__phase-name {
  font-weight: var(--weight-medium);
  color: var(--color-text);
}

/* Pushed to the trailing edge of its now-equal-width cell, so the six statuses
   line up in a column the eye can run down instead of each one starting
   wherever its phase name happened to end. */
.live-run__phase-status {
  margin-left: auto;
  color: var(--color-text-faint);
  font-size: var(--text-xs);
}

.live-run__budget-meter {
  height: 0.5rem;
  border-radius: var(--radius-full);
  background: var(--color-surface-sunken);
  overflow: hidden;
}

.live-run__budget-meter-fill {
  height: 100%;
  background: var(--color-accent);
  transition: width 0.3s ease;
}

.live-run__budget-caption {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.live-run__grid {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr);
  gap: var(--space-6);
  align-items: start;
}

@media (max-width: 1024px) {
  .live-run__grid {
    grid-template-columns: 1fr;
  }
}

.live-run__section--activity {
  min-width: 0;
}

.live-run__activity-viewport {
  position: relative;
}

/* This one keeps its scroll box, unlike the tables — the exception, and worth
 * naming as one. It is a live feed with no end: a run appends events for
 * twenty minutes, so an uncapped log would push the capability grid, the
 * budget meter and Cancel further down the page with every event that
 * arrives, and the controls a watching operator most needs would drift out of
 * reach precisely because the run is progressing. Nothing is hidden by this
 * either: the box follows its tail (see followActivityTail above), so the
 * newest line is the one that matters and it is always in view. A finite list
 * of results is a different thing and is not boxed. */
.live-run__activity-log {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  max-height: 28rem;
  overflow-y: auto;
  /* The box owns the whole gesture rather than handing its overscroll to the
   * page: a run reading the log on touch should not fall through to scrolling
   * the report underneath the moment the feed hits an end. */
  overscroll-behavior: contain;
  padding: var(--space-3);
  background: var(--color-surface);
  border: var(--border-hairline);
  border-radius: var(--radius-lg);
  font-size: var(--text-sm);
}

/* Keyboard-scrollable (tabindex="0" — WCAG 2.1.1: a region only a mouse wheel
 * or a touch drag can move is unreachable), so it takes focus and must show
 * it. */
.live-run__activity-log:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

/* Only rendered while following is paused, and deliberately over the feed's
 * last line rather than beside it: it is the way back to the tail, so it
 * belongs where the tail is. Inverted surface (the toast's polarity) so it
 * reads as an overlay on the log rather than another line in it. */
.live-run__activity-resume {
  position: absolute;
  right: var(--space-4);
  bottom: var(--space-3);
  padding: var(--space-1) var(--space-3);
  background: var(--color-text);
  color: var(--color-surface);
  border: none;
  border-radius: var(--radius-full);
  box-shadow: var(--shadow-md);
  font: inherit;
  font-size: var(--text-xs);
  cursor: pointer;
}

.live-run__activity-resume:hover {
  box-shadow:
    var(--shadow-md),
    var(--color-inverse-hover) 0 0 0 999px inset;
}

.live-run__activity-resume:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.live-run__activity-empty {
  color: var(--color-text-faint);
}

.live-run__activity-line {
  display: flex;
  gap: var(--space-3);
  padding: var(--space-1) 0;
  border-bottom: var(--border-hairline);
  color: var(--color-text);
  overflow-wrap: anywhere;
}

.live-run__activity-line:last-child {
  border-bottom: none;
}

.live-run__activity-time {
  flex: none;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-text-faint);
}

.live-run__capability-filters {
  display: flex;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.live-run__capability-filters > * {
  flex: 1 1 12rem;
}

.live-run__capability-status {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  text-transform: capitalize;
}

.live-run__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}
</style>
