<script setup lang="ts">
/**
 * The navigation spine for the whole M1 slice (ui-dashboard): a dense
 * project list, a per-project run history, "New project", "Edit", "Run
 * tests", and rows that open a run's report and its findings — every M1 screen is
 * reachable from here with no URL typing (AC1).
 *
 * Scores render only through ScoreSurface (docs/CONVENTIONS.md invariant
 * 7) — this file never prints a raw score/coverage/recall number itself.
 */
import { computed, onMounted, reactive, ref } from 'vue'
import { RouterLink, useRouter, type RouteLocationRaw } from 'vue-router'

import { api, ApiError } from '../api'
import AppBadge from '../components/AppBadge.vue'
import AppButton from '../components/AppButton.vue'
import AppTable, { type TableColumn } from '../components/AppTable.vue'
import BriefDownloadButton from '../components/BriefDownloadButton.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import ScoreSurface, { type Grade, type ScoreInterval } from '../components/ScoreSurface.vue'
import ScoreWithheldNotice from '../components/ScoreWithheldNotice.vue'
import StatusDot, { type Status } from '../components/StatusDot.vue'
import EmptyState from '../components/EmptyState.vue'
import { briefFilenameStamp } from '../utils/brief'
import { buildDashboardBrief } from '../utils/briefs'
import { filenameSlug } from '../utils/download'
import { scoreIsWithheld } from '../utils/runMode'
import { runBlockedReason, runBlockedReasonMessage, type RepoSource } from '../utils/runReadiness'

// --- wire shapes (hand-typed REST resources — see docs/CONVENTIONS.md;
// generated types.gen.ts covers only the runner-emitted schemas) ---------

interface ProjectResponse {
  project_id: string
  name: string
  repo: RepoSource
}

type RunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

interface RunListItem {
  run_id: string
  project_id: string
  enqueued_at: string
  status: RunStatus
  // Verbatim from backend/internal/db.Run.FailureReason (ui-run-failure-
  // reason) — only ever set once status is "failed". Shown next to the
  // row so an operator scanning run history sees why without opening the
  // run (interface standard: a consequence they can't otherwise see).
  failure_reason?: string
}

interface CoverageGapSummary {
  // 'unreached' (ADR 0046) is a capability the run scored only on its
  // documentation dimension, read out of the repository.
  //
  // Widening this union does not by itself change any count — a union is
  // erased at runtime. What the missing member did was make the correct
  // filter unwriteable: `gap.status === 'unreached'` against a two-value
  // union is a no-overlap type error, so there was no unreached filter and
  // no prop for the result to arrive on. A run that reached 6 of 79
  // capabilities therefore showed no gap badge beside its coverage
  // percentage: nought blocked, and seventy-three with nowhere to go.
  status: 'blocked' | 'excluded' | 'unreached'
}

interface CapabilityEditCountsSummary {
  added: number
  edited: number
  removed: number
}

interface ReportSummary {
  scoring_strategy: string
  product_score: number | null
  score_withheld_reason?: string
  // Mirrors ReportPage.vue's ReportSummary.voided. The score is already
  // withheld by the backend when this is present; this screen needs it only to
  // headline the run correctly. See ADR 0047.
  voided?: { at: string; reason: string }
  product_grade: Grade
  // PRD §6.3 — present for as long as NFR-9's measured spread stays outside
  // target. Optional on the wire (the backend omits it when no interval is
  // owed) and normalised to null before it reaches ScoreSurface, which
  // requires the prop.
  product_score_interval?: ScoreInterval
  coverage_percent: number
  recall_estimate_percent: number
  recall_floor_percent: number
  coverage_gaps?: CoverageGapSummary[]
  is_baseline: boolean
  // Optional/defensive the same way coverage_gaps is above — see
  // ReportPage.vue's ScoreIntegrityDto for the full shape this is a subset
  // of; a partial/malformed payload degrades to no edit-count badges
  // rather than throwing.
  score_integrity?: {
    capability_edits?: CapabilityEditCountsSummary
    // score-integrity-run-mode (FR-6.6) — mirrors ReportPage.vue's
    // ScoreIntegrityDto.run_mode. A completed run's report with this
    // missing or outside 'live'/'replay' shows no ScoreSurface for that
    // run row (hasValidRunMode below), the same gate ReportPage.vue
    // applies to its own ScoreSurface.
    run_mode?: string
  }
}

const router = useRouter()

// --- projects -------------------------------------------------------------

const projectsStatus = ref<'loading' | 'error' | 'ready'>('loading')
const projectsErrorMessage = ref('')
const projects = ref<ProjectResponse[]>([])
const latestRunByProject = reactive<Record<string, RunListItem | null | 'loading'>>({})

// Mirrors the template's v-else-if chain so the header can suppress its own
// "New project" button on exactly the branch that renders one of its own.
// Derived rather than duplicated as a second condition in the template,
// because the two drifting apart shows up as either two primary buttons or
// none — and neither is loud enough to notice in review.
const showEmptyState = computed(
  () => projectsStatus.value !== 'loading' && projectsStatus.value !== 'error' && projects.value.length === 0,
)

// The one line under the page title used to read "Signed in as <email>".
// That is identity chrome the sidebar footer already carries, so the most
// prominent line on the screen after the word "Dashboard" told the viewer
// something they knew before they arrived. This says what the list below
// actually contains, which is the question someone opens this page with.
//
// Counts only what the rows can already prove: a run that has not loaded yet
// contributes to neither `scored` nor `attention`, so the summary never
// asserts more than the table beside it shows.
const projectSummary = computed(() => {
  const total = projects.value.length
  if (total === 0) return ''

  const runs = projects.value.map((project) => latestRunOf(project))
  const scored = runs.filter((run) => run?.status === 'completed').length
  const attention = runs.filter((run) => run?.status === 'failed' || run?.status === 'cancelled').length
  const neverRun = runs.filter((run) => run === null).length

  const parts = [`${total} ${total === 1 ? 'project' : 'projects'}`]
  if (scored > 0) parts.push(`${scored} scored`)
  if (attention > 0) parts.push(`${attention} needs attention`)
  if (neverRun > 0) parts.push(`${neverRun} never run`)
  return parts.join(' · ')
})

async function loadProjects() {
  projectsStatus.value = 'loading'
  projectsErrorMessage.value = ''
  try {
    projects.value = await api.get<ProjectResponse[]>('/projects')
    projectsStatus.value = 'ready'
    for (const project of projects.value) {
      void loadLatestRun(project.project_id)
    }
  } catch (error) {
    projectsErrorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'Projects could not be loaded. Check your connection and try again.'
    projectsStatus.value = 'error'
  }
}

async function loadLatestRun(projectId: string) {
  latestRunByProject[projectId] = 'loading'
  try {
    const runs = await api.get<RunListItem[]>(`/projects/${projectId}/runs`)
    latestRunByProject[projectId] = runs.length > 0 ? runs[runs.length - 1]! : null
  } catch {
    // A project row degrades to "no run history available" rather than
    // failing the whole dashboard over one project's run-list fetch.
    latestRunByProject[projectId] = null
  }
}

onMounted(loadProjects)

/**
 * Track sizes, not fixed pixel budgets.
 *
 * These were `18rem`/`12rem`/`20rem` against an unconstrained `minmax(0, 1fr)`
 * name column, and both halves of that failed at once. The three fixed
 * columns sum to 800px, so at a 1024px viewport — a MacBook Air's default
 * window, minus the 218px shell sidebar — the *primary* column resolved to
 * literally `0px`: every project name collapsed onto the repo cell beside it
 * and rendered as an unreadable overprint ("mITHUB TOKEN"), while the actions
 * column ran off the right edge behind an overlay scrollbar macOS keeps
 * hidden until something is already scrolling. Meanwhile the 20rem actions
 * column was 2px narrower than the cluster it held (322px of buttons), so
 * every row on every width wrapped to two lines and stood 81px tall against
 * this design system's own 32px dense-row token.
 *
 * So: every content column gets a floor it can never be squeezed below, and
 * the actions column gets a definite width with real slack above the cluster
 * it holds — 288px against 250px of measured content (Edit 40 + Capability
 * map 108 + Run tests 86 + two 8px gaps), so the labels can grow by 38px, or
 * a locale can render them wider, before anything moves.
 *
 * It is *not* `max-content`, which is the obvious answer and is wrong here:
 * AppTable gives every row its own `display: grid`, so a content-based track
 * resolves per row rather than across the table. The header row — whose
 * actions cell holds the word "Actions" — sized that track at 82px while the
 * body rows sized it at 282px, and every column boundary drifted 68px between
 * the header and the rows beneath it. Only definite track sizes (rem, fr,
 * minmax of definite bounds) resolve identically in every row.
 *
 * Those floors add up to 696px, which is why the table carries
 * `stack-below="lg"`. Measured container widths, not viewport widths, decide
 * that: AppShell's sidebar is 14rem of the viewport from 769px up and only
 * leaves flow at 768px and below, so the container is `viewport - 50` up to
 * 768px and `viewport - 274` from 769px. The grid therefore fit at a 768px
 * viewport (718px of container), broke at 800px (526px), and fit again at
 * 1000px (726px) — two separate broken bands, 481-745px and 769-969px, with
 * a working island between them. A single stack breakpoint at `lg` covers
 * both; the alternative, trimming the tracks, cannot, because no honest set
 * of four columns fits the 526px this page has at an 800px viewport.
 */
const projectColumns: TableColumn[] = [
  { key: 'name', label: 'Project', width: 'minmax(7rem, 1.3fr)' },
  { key: 'repo', label: 'Repo source', width: 'minmax(7rem, 1.5fr)' },
  // Wide enough for the longest thing this cell can hold — "Cancelled" plus a
  // narrow relative time — because a clipped timestamp is worse than no
  // timestamp: "4 days ago" cut to "4 da" is noise, and "13 hours ago" cut to
  // "13" reads as a count of something. The repo column truncates instead; it
  // is the one cell here with a title tooltip behind it.
  { key: 'latest_run', label: 'Latest run', width: 'minmax(11.5rem, 0.9fr)' },
  { key: 'actions', label: 'Actions', width: '18rem', align: 'right' },
]

// --- latest run ------------------------------------------------------------

function latestRunOf(project: ProjectResponse): RunListItem | null {
  const entry = latestRunByProject[project.project_id]
  return entry && entry !== 'loading' ? entry : null
}

function isLoadingLatestRun(project: ProjectResponse): boolean {
  return latestRunByProject[project.project_id] === 'loading'
}

/** Where a run row/link goes — the same completed-vs-in-flight split
 *  `openRun` applies, hoisted so the dashboard's latest-run cell can be a
 *  real link (right-click, middle-click, "copy link") instead of a click
 *  handler. */
function runRoute(run: RunListItem): RouteLocationRaw {
  return run.status === 'completed'
    ? { name: 'report', params: { runId: run.run_id } }
    : { name: 'live-run', params: { runId: run.run_id } }
}

// "Latest run: Completed" answers half a question — completed *when*? A
// status with no time attached can't distinguish a run from ten minutes ago
// from one from March, which is exactly what an operator scanning this index
// is trying to tell apart. The absolute timestamp stays on `title` for anyone
// who needs the real instant.
// `narrow` ("13h ago") rather than `long` ("13 hours ago"): this sits in a
// dense cell beside a status word, and the long form is most of a column on
// its own. `always` rather than `auto` because `auto` swaps in "yesterday" for
// exactly one bucket, which is both the widest string the cell can hold and
// the only one that doesn't line up with the others when scanning down.
const RELATIVE_TIME = new Intl.RelativeTimeFormat(undefined, { numeric: 'always', style: 'narrow' })
const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 31_536_000],
  ['month', 2_592_000],
  ['week', 604_800],
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
]

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  const seconds = (then - Date.now()) / 1000
  for (const [unit, size] of RELATIVE_UNITS) {
    // `minute` is the terminal case: anything newer than a minute rounds to
    // "this minute" rather than falling through to an empty string.
    if (Math.abs(seconds) >= size || unit === 'minute') {
      return RELATIVE_TIME.format(Math.round(seconds / size), unit)
    }
  }
  return ''
}

function absoluteTime(iso: string): string {
  const then = new Date(iso)
  return Number.isNaN(then.getTime()) ? '' : then.toLocaleString()
}

// --- start a run (AC5) -----------------------------------------------------

const startingProject = reactive<Record<string, boolean>>({})
const startErrorByProject = reactive<Record<string, string>>({})

function repoLabel(repo: RepoSource): string {
  if (repo.kind === 'local_path') return 'Local path'
  if (repo.kind === 'github_app') return 'GitHub App'
  if (repo.kind === 'github_pat') return 'GitHub token'
  return 'Repo URL'
}

function blockedReasonFor(project: ProjectResponse): string | null {
  const reason = runBlockedReason(project.repo)
  return reason ? runBlockedReasonMessage(reason) : null
}

async function startRun(project: ProjectResponse) {
  if (blockedReasonFor(project)) return
  startingProject[project.project_id] = true
  startErrorByProject[project.project_id] = ''
  try {
    const run = await api.post<RunListItem>(`/projects/${project.project_id}/runs`)
    void router.push({ name: 'live-run', params: { runId: run.run_id } })
  } catch (error) {
    startErrorByProject[project.project_id] =
      error instanceof ApiError
        ? error.message
        : 'This run could not be started. Check your connection and try again.'
  } finally {
    startingProject[project.project_id] = false
  }
}

// --- selected project / run history ----------------------------------------

const selectedProject = ref<ProjectResponse | null>(null)
// Two-way with AppTable's roving active row. Selecting a project renders a
// whole "Run history — <name>" section further down the page, and nothing in
// the table said which row put it there: AppTable's active treatment only
// paints while the table itself holds focus, so clicking a row and then
// clicking anything else left the section below attributed to nothing. Bound
// here and forced on (see `force-active` in the template) once a project is
// selected, the row and the section it opened stay visibly tied together.
const activeProjectKey = ref<string | undefined>(undefined)
const runHistoryStatus = ref<'idle' | 'loading' | 'error' | 'ready'>('idle')
const runHistoryErrorMessage = ref('')
const runHistory = ref<RunListItem[]>([])
const reportsByRunId = reactive<Record<string, ReportSummary | 'loading' | 'error'>>({})

// --- markdown brief ---------------------------------------------------------
//
// Scoped to the selected project's run history, which is the only place on
// this screen that holds runs *and* their scores. A run whose report has not
// arrived yet (or failed to) contributes a row with no score rather than being
// dropped: a history brief that silently omitted the runs it could not price
// would misrepresent how many runs the project has.
function buildBrief() {
  const project = selectedProject.value
  if (!project) return null
  return buildDashboardBrief({
    runs: runHistory.value.map((run) => {
      const report = reportsByRunId[run.run_id]
      const loaded = typeof report === 'object' ? report : undefined
      return {
        run_id: run.run_id,
        project_name: project.name,
        status: run.status,
        finished_at: run.enqueued_at,
        product_score: loaded?.product_score,
        product_grade: loaded?.product_grade,
        coverage_percent: loaded?.coverage_percent,
        run_mode: loaded?.score_integrity?.run_mode,
        score_withheld_reason: loaded?.score_withheld_reason,
        voided: loaded?.voided,
      }
    }),
    sourceUrl: typeof window === 'undefined' ? undefined : window.location.href,
  })
}

function briefFilename() {
  return `runs-${filenameSlug(selectedProject.value?.name ?? '', 'project')}-${briefFilenameStamp()}`
}

async function selectProject(project: ProjectResponse) {
  selectedProject.value = project
  activeProjectKey.value = project.project_id
  runHistoryStatus.value = 'loading'
  runHistoryErrorMessage.value = ''
  try {
    const runs = await api.get<RunListItem[]>(`/projects/${project.project_id}/runs`)
    // Newest first — the most recent run is what an operator checking in on
    // a project wants to see without scrolling.
    runHistory.value = [...runs].reverse()
    runHistoryStatus.value = 'ready'
    for (const run of runHistory.value) {
      if (run.status === 'completed') void loadReport(run.run_id)
    }
  } catch (error) {
    runHistoryErrorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'Run history could not be loaded. Check your connection and try again.'
    runHistoryStatus.value = 'error'
  }
}

async function loadReport(runId: string) {
  reportsByRunId[runId] = 'loading'
  try {
    reportsByRunId[runId] = await api.get<ReportSummary>(`/runs/${runId}/report`)
  } catch {
    reportsByRunId[runId] = 'error'
  }
}

// score-integrity-run-mode (FR-6.6) — same gate as ReportPage.vue's
// Applied here so a completed run's row never shows a score the Report screen
// itself would refuse to show — which now covers two cases, not one: an
// unrecognised run mode, and a score the backend withheld because no
// capability scored (ADR 0030). Named for what it decides rather than for one
// of its inputs.
function showsProductScore(report: ReportSummary): boolean {
  return !scoreIsWithheld(report.score_integrity?.run_mode, report.product_score)
}

// Mirrors ReportPage.vue's scoreWithheldReason. Without it this screen fell
// back to ScoreWithheldNotice's default sentence, which names an unrecognised
// run mode — false for the now-common case of a run whose score was withheld
// because it reached no capability. undefined (not an empty string) when the
// backend sent no reason, so the default wording still applies where it is
// the true one.
function scoreWithheldReasonFor(report: ReportSummary): string | undefined {
  return report.score_withheld_reason !== undefined && report.score_withheld_reason !== ''
    ? report.score_withheld_reason
    : undefined
}

// Mirrors ReportPage.vue's scoreWithheldTitle, and exists for the reason that
// component's `title` prop exists: "Score withheld" over a voided run sends the
// reader looking for a measurement problem in a run whose problem was already
// diagnosed. This screen is where they look first, so it is the screen that can
// least afford the wrong headline. Calendar date off the RFC3339 timestamp, no
// date library and no timezone opinion — same as the Report screen.
function scoreWithheldTitleFor(report: ReportSummary): string | undefined {
  const voided = report.voided
  if (!voided) return undefined
  return `Run voided${voided.at ? ` on ${voided.at.slice(0, 10)}` : ''}`
}

function retryRunHistory() {
  if (selectedProject.value) void selectProject(selectedProject.value)
}

// --- run row navigation -----------------------------------------------------

function openRun(run: RunListItem) {
  if (run.status === 'completed') {
    void router.push({ name: 'report', params: { runId: run.run_id } })
  } else {
    void router.push({ name: 'live-run', params: { runId: run.run_id } })
  }
}

function openFindings(run: RunListItem) {
  void router.push({ name: 'findings-list', params: { runId: run.run_id } })
}

// --- run history keyboard nav (arrow/j-k, mirrors AppTable's model — see
// that component's doc comment — but rows here carry a full ScoreSurface,
// which AppTable's single-line grid cells clip, so this list is built by
// hand rather than through AppTable) --------------------------------------

const activeRunIndex = ref(0)
const runListFocused = ref(false)

function clampRunIndex(index: number): number {
  return Math.max(0, Math.min(runHistory.value.length - 1, index))
}

function onRunListKeydown(event: KeyboardEvent) {
  if (runHistory.value.length === 0) return
  switch (event.key) {
    case 'ArrowDown':
    case 'j':
      event.preventDefault()
      activeRunIndex.value = clampRunIndex(activeRunIndex.value + 1)
      break
    case 'ArrowUp':
    case 'k':
      event.preventDefault()
      activeRunIndex.value = clampRunIndex(activeRunIndex.value - 1)
      break
    case 'Enter':
    case ' ': {
      event.preventDefault()
      const run = runHistory.value[activeRunIndex.value]
      if (run) openRun(run)
      break
    }
    default:
      break
  }
}

function selectRunRow(index: number, run: RunListItem) {
  activeRunIndex.value = index
  openRun(run)
}
</script>

<template>
  <section class="dashboard">
    <header class="dashboard__header">
      <div>
        <h1 class="dashboard__title">Dashboard</h1>
        <p v-if="projectSummary" class="dashboard__subtitle">{{ projectSummary }}</p>
      </div>
      <!-- Suppressed while the empty state is showing: that state already
           carries "New project" as its primary action, and offering the same
           destination twice on a screen with nothing else on it reads as an
           unfinished layout rather than as two useful routes. Secondary once
           projects exist, so the page's weight sits on the list. -->
      <AppButton v-if="!showEmptyState" variant="secondary" :to="{ name: 'new-project' }"
        >New project</AppButton
      >
    </header>

    <div v-if="projectsStatus === 'loading'" class="dashboard__loading">
      <LoadingSkeleton variant="row" />
      <LoadingSkeleton variant="row" />
      <LoadingSkeleton variant="row" />
    </div>

    <ErrorBanner
      v-else-if="projectsStatus === 'error'"
      title="Projects failed to load"
      :description="projectsErrorMessage"
      retry-label="Retry"
      @retry="loadProjects"
    />

    <EmptyState
      v-else-if="showEmptyState"
      title="No projects yet"
      description="A project points at one repo URL or local path, and keeps every run and report made against it. Naming that target is the only setup there is."
    >
      <template #action>
        <AppButton variant="primary" :to="{ name: 'new-project' }">New project</AppButton>
      </template>
    </EmptyState>

    <template v-else>
      <AppTable
        v-model:active-key="activeProjectKey"
        ariaLabel="Projects"
        :columns="projectColumns"
        :rows="projects"
        :row-key="(row: ProjectResponse) => row.project_id"
        :force-active="selectedProject !== null"
        stack-below="lg"
        @activate="(row: ProjectResponse) => selectProject(row)"
      >
        <template #cell-name="{ row }">
          <span class="dashboard__project-name" :title="(row as ProjectResponse).name">{{
            (row as ProjectResponse).name
          }}</span>
        </template>

        <!-- The repo kind used to be set in the column headers' exact
             treatment — uppercase, letter-spaced, semibold, --text-xs — so
             "GITHUB TOKEN" sitting in a cell read as table structure rather
             than as this row's content, and the eye kept re-parsing it as a
             second header. It is provenance, which is what AppBadge's
             `neutral` tone is for. The value itself goes mono: it is a path
             or an org/repo slug, it is the column that truncates, and mono
             makes a truncated identifier legible instead of merely shorter. -->
        <template #cell-repo="{ row }">
          <span class="dashboard__repo" :title="(row as ProjectResponse).repo.value">
            <AppBadge tone="neutral" class="dashboard__repo-kind">
              {{ repoLabel((row as ProjectResponse).repo) }}
            </AppBadge>
            <span class="dashboard__repo-value">{{ (row as ProjectResponse).repo.value }}</span>
          </span>
        </template>

        <template #cell-latest_run="{ row }">
          <span class="dashboard__latest-run">
            <LoadingSkeleton v-if="isLoadingLatestRun(row as ProjectResponse)" variant="text" width="6rem" />
            <!-- A real link, not a click handler: the run this row is
                 reporting on was previously reachable only by selecting the
                 project, scrolling to the run history it opens below, and
                 clicking the run there. -->
            <RouterLink
              v-else-if="latestRunOf(row as ProjectResponse)"
              class="dashboard__latest-run-link"
              :to="runRoute(latestRunOf(row as ProjectResponse)!)"
              :title="absoluteTime(latestRunOf(row as ProjectResponse)!.enqueued_at)"
              @click.stop
            >
              <StatusDot :status="latestRunOf(row as ProjectResponse)!.status as Status" size="sm" />
              <span class="dashboard__latest-run-label">{{
                latestRunOf(row as ProjectResponse)!.status
              }}</span>
              <span class="dashboard__latest-run-time">{{
                relativeTime(latestRunOf(row as ProjectResponse)!.enqueued_at)
              }}</span>
            </RouterLink>
            <span v-else class="dashboard__latest-run-empty">No runs yet</span>
          </span>
        </template>

        <!-- One button, two links.
             These were three peer AppButtons — a ghost, a secondary and a
             ghost — which cost 322px in a 320px column (hence the wrap) and
             gave a rarely-used "Edit" the same visual weight as the one verb
             this whole product exists for. Navigation and action are not the
             same kind of thing and no longer look alike: "Edit" and
             "Capability map" are quiet text links that find the accent on
             approach, "Run tests" keeps its button. Both destinations stay
             one click away — AC6 (ui-capability-map) is a link, not a menu
             item. -->
        <template #cell-actions="{ row }">
          <div class="dashboard__row-actions" @click.stop>
            <RouterLink
              class="dashboard__row-link"
              :to="{ name: 'project-edit', params: { projectId: (row as ProjectResponse).project_id } }"
            >
              Edit
            </RouterLink>
            <RouterLink
              class="dashboard__row-link"
              :to="{ name: 'capability-map', params: { projectId: (row as ProjectResponse).project_id } }"
            >
              Capability map
            </RouterLink>
            <AppButton
              variant="secondary"
              :disabled="!!blockedReasonFor(row as ProjectResponse)"
              :title="blockedReasonFor(row as ProjectResponse) ?? undefined"
              :loading="startingProject[(row as ProjectResponse).project_id]"
              @click="startRun(row as ProjectResponse)"
            >
              Run tests
            </AppButton>
          </div>
        </template>
      </AppTable>

      <!-- AC1/UX — the reason a disabled "Run tests" can't succeed is
           always visible on screen, not just in a title tooltip. -->
      <p
        v-for="project in projects.filter((p) => blockedReasonFor(p))"
        :key="`blocked-${project.project_id}`"
        class="dashboard__blocked-note"
      >
        <strong>{{ project.name }}:</strong> {{ blockedReasonFor(project) }}
      </p>

      <ErrorBanner
        v-for="project in projects.filter((p) => startErrorByProject[p.project_id])"
        :key="`start-error-${project.project_id}`"
        :title="`Could not start a run for ${project.name}`"
        :description="startErrorByProject[project.project_id]!"
      />
    </template>

    <!-- Per-project run history -->
    <section v-if="selectedProject" class="dashboard__history" aria-labelledby="dashboard-history-title">
      <header class="dashboard__history-header">
        <h2 id="dashboard-history-title" class="dashboard__history-title">
          Run history — {{ selectedProject.name }}
        </h2>
        <BriefDownloadButton
          v-if="runHistoryStatus === 'ready'"
          :build="buildBrief"
          :filename="briefFilename"
          label="Download run history"
        />
      </header>

      <div v-if="runHistoryStatus === 'loading'" class="dashboard__loading">
        <LoadingSkeleton variant="card" />
        <LoadingSkeleton variant="card" />
      </div>

      <ErrorBanner
        v-else-if="runHistoryStatus === 'error'"
        title="Run history failed to load"
        :description="runHistoryErrorMessage"
        retry-label="Retry"
        @retry="retryRunHistory"
      />

      <EmptyState
        v-else-if="runHistoryStatus === 'ready' && runHistory.length === 0"
        title="No runs yet"
        description="Use Run tests above to start the first run for this project."
      />

      <div
        v-else-if="runHistoryStatus === 'ready'"
        class="dashboard__run-list"
        role="list"
        aria-label="Runs"
        tabindex="0"
        @keydown="onRunListKeydown"
        @focus="runListFocused = true"
        @blur="runListFocused = false"
      >
        <div
          v-for="(run, index) in runHistory"
          :key="run.run_id"
          role="listitem"
          class="dashboard__run-row"
          :class="{ 'dashboard__run-row--active': runListFocused && index === activeRunIndex }"
          @click="selectRunRow(index, run)"
        >
          <div class="dashboard__run-row-head">
            <StatusDot :status="run.status as Status" size="md" />
            <span class="dashboard__run-row-status">{{ run.status }}</span>
            <code class="dashboard__run-row-id">{{ run.run_id }}</code>
            <span class="dashboard__run-row-time">{{ new Date(run.enqueued_at).toLocaleString() }}</span>

            <div class="dashboard__run-row-actions" @click.stop>
              <AppButton
                v-if="run.status === 'queued' || run.status === 'running'"
                variant="secondary"
                :to="{ name: 'live-run', params: { runId: run.run_id } }"
              >
                Watch
              </AppButton>
              <AppButton
                v-if="run.status === 'completed'"
                variant="secondary"
                :to="{ name: 'report', params: { runId: run.run_id } }"
              >
                Open report
              </AppButton>
              <AppButton v-if="run.status === 'completed'" variant="ghost" @click="openFindings(run)">
                Findings
              </AppButton>
              <AppButton
                v-if="run.status === 'failed' || run.status === 'cancelled'"
                variant="ghost"
                :to="{ name: 'live-run', params: { runId: run.run_id } }"
              >
                View
              </AppButton>
            </div>
          </div>

          <!-- Failed run status is a diamond/red StatusDot above (distinct
               from running's pulsing accent circle and completed's green
               circle — StatusDot.vue's run-lifecycle treatments); the
               reason it failed goes right under the row, not just on the
               Live Run screen a click away. -->
          <p v-if="run.status === 'failed' && run.failure_reason" class="dashboard__run-row-reason">
            {{ run.failure_reason }}
          </p>

          <!-- Scores render only through ScoreSurface (invariant 7) — this
               is the only score-bearing markup in this file. A completed
               run whose report has no valid disclosed run mode
               (score-integrity-run-mode, FR-6.6) shows the same
               withheld-score explanation ReportPage.vue's Score Integrity
               block shows, never a ScoreSurface. The two coverage-gap counts
               below stay in separate props deliberately: an unreached
               capability carries a documentation score and no measurement,
               so counting it as blocked would tell the reader it produced
               nothing at all. -->
          <template v-if="run.status === 'completed'">
            <LoadingSkeleton v-if="reportsByRunId[run.run_id] === 'loading'" variant="card" />
            <p v-else-if="reportsByRunId[run.run_id] === 'error'" class="dashboard__run-row-score-error">
              Assessment unavailable — this run produced no trustworthy score.
            </p>
            <ScoreWithheldNotice
              v-else-if="
                reportsByRunId[run.run_id] && !showsProductScore(reportsByRunId[run.run_id] as ReportSummary)
              "
              :reason="scoreWithheldReasonFor(reportsByRunId[run.run_id] as ReportSummary)"
              :title="scoreWithheldTitleFor(reportsByRunId[run.run_id] as ReportSummary)"
            />
            <ScoreSurface
              v-else-if="
                reportsByRunId[run.run_id] &&
                (reportsByRunId[run.run_id] as ReportSummary).product_score !== null
              "
              :score="(reportsByRunId[run.run_id] as ReportSummary).product_score as number"
              :grade="(reportsByRunId[run.run_id] as ReportSummary).product_grade"
              :score_interval="(reportsByRunId[run.run_id] as ReportSummary).product_score_interval ?? null"
              :coverage_pct="(reportsByRunId[run.run_id] as ReportSummary).coverage_percent"
              :recall_estimate="(reportsByRunId[run.run_id] as ReportSummary).recall_estimate_percent / 100"
              :recall-floor="(reportsByRunId[run.run_id] as ReportSummary).recall_floor_percent / 100"
              :strategy_id="(reportsByRunId[run.run_id] as ReportSummary).scoring_strategy"
              :blocked-count="
                ((reportsByRunId[run.run_id] as ReportSummary).coverage_gaps ?? []).filter(
                  (gap) => gap.status === 'blocked',
                ).length
              "
              :unreached-count="
                ((reportsByRunId[run.run_id] as ReportSummary).coverage_gaps ?? []).filter(
                  (gap) => gap.status === 'unreached',
                ).length
              "
              :is_baseline="(reportsByRunId[run.run_id] as ReportSummary).is_baseline"
              :added-count="
                (reportsByRunId[run.run_id] as ReportSummary).score_integrity?.capability_edits?.added
              "
              :edited-count="
                (reportsByRunId[run.run_id] as ReportSummary).score_integrity?.capability_edits?.edited
              "
              :removed-count="
                (reportsByRunId[run.run_id] as ReportSummary).score_integrity?.capability_edits?.removed
              "
              @fix-list="openFindings(run)"
            />
          </template>
        </div>
      </div>
    </section>
  </section>
</template>

<style scoped>
.dashboard {
  max-width: 72rem;
  margin: 0 auto;
  padding: var(--space-8) var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}

.dashboard__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
  flex-wrap: wrap;
}

.dashboard__title {
  font-size: var(--text-xl);
  font-weight: 700;
  color: var(--color-text);
}

.dashboard__subtitle {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.dashboard__loading {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.dashboard__project-name {
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.dashboard__repo {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  color: var(--color-text-muted);
}

.dashboard__repo-kind {
  flex: none;
}

.dashboard__repo-value {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

.dashboard__latest-run {
  display: inline-flex;
  align-items: center;
  min-width: 0;
}

.dashboard__latest-run-link {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  padding: var(--space-1) var(--space-2);
  margin: 0 calc(var(--space-2) * -1);
  border-radius: var(--radius-sm);
  color: var(--color-text);
  text-decoration: none;
  transition: color var(--duration-fast) var(--ease-standard);
}

.dashboard__latest-run-link:hover {
  color: var(--color-accent-hover);
}

.dashboard__latest-run-link:hover .dashboard__latest-run-label {
  text-decoration: underline;
}

.dashboard__latest-run-label {
  text-transform: capitalize;
}

/* The half of "latest run" the status alone never carried. Muted and
   tabular so it reads as a timestamp beside the status rather than as a
   second status. */
.dashboard__latest-run-time {
  flex: none;
  font-size: var(--text-xs);
  color: var(--color-text-faint);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.dashboard__row-actions {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  /* The row's height comes from this cluster, and it has to leave room for
     the global focus ring — 4px of accent outside the control, drawn as a
     box-shadow, inside a cell that is `overflow: hidden` so its text columns
     can ellipsis. At the default 36px button height the row closed to 37px
     and clipped the top and bottom of that ring off every control in the
     table. 8px here is the ring's 4px plus margin. */
  padding: var(--space-2) 0;
  white-space: nowrap;
}

/* AppButton's default 2.25rem is a form-and-toolbar height; in a dense table
   row it is taller than the row itself. Matching --row-height-min lines the
   button up with the two links beside it, so the cluster reads as one
   horizontal band rather than a button with text floating next to it. Scoped
   to this cluster — every other AppButton in the app keeps its own height. */
.dashboard__row-actions :deep(.app-button) {
  height: var(--row-height-min);
  padding: 0 var(--space-3);
}

/* Quiet by default so ten rows of these don't turn the table into a field of
   blue — the accent's job here is the one primary action, not every
   destination — but unmistakably interactive on approach. Sized for the
   pointer target WCAG 2.2 asks for (>= 24x24 CSS px) even though the text
   itself is smaller than that. */
.dashboard__row-link {
  display: inline-flex;
  align-items: center;
  height: 1.75rem;
  padding: 0 var(--space-2);
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-text-muted);
  text-decoration: none;
  white-space: nowrap;
  transition: color var(--duration-fast) var(--ease-standard);
}

.dashboard__row-link:hover {
  color: var(--color-accent-hover);
  text-decoration: underline;
}

.dashboard__blocked-note {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.dashboard__history {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding-top: var(--space-4);
  border-top: var(--border-hairline);
}

/* The header had no rule of its own — it was a bare <header> holding one
 * heading. It now holds a control beside it, so it needs one. */
.dashboard__history-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.dashboard__history-title {
  font-size: var(--text-lg);
  font-weight: var(--weight-bold);
  color: var(--color-text);
}

.dashboard__run-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  border-radius: var(--radius-lg);
}

.dashboard__run-list:focus-visible {
  outline: none;
}

.dashboard__run-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3);
  border: var(--border-hairline);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  cursor: pointer;
}

.dashboard__run-row--active {
  border-color: var(--color-accent);
  box-shadow: var(--focus-ring-inset);
}

.dashboard__run-row-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.dashboard__run-row-status {
  font-weight: var(--weight-semibold);
  color: var(--color-text);
  text-transform: capitalize;
}

.dashboard__run-row-id {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.dashboard__run-row-time {
  font-size: var(--text-xs);
  color: var(--color-text-faint);
}

.dashboard__run-row-actions {
  display: flex;
  gap: var(--space-2);
  margin-left: auto;
}

.dashboard__run-row-score-error {
  font-size: var(--text-sm);
  color: var(--color-fail-text);
}

.dashboard__run-row-reason {
  font-size: var(--text-xs);
  color: var(--color-fail-text);
}

@media (max-width: 480px) {
  .dashboard {
    padding: var(--space-6) var(--space-4);
  }

  .dashboard__header {
    flex-direction: column;
    align-items: stretch;
  }

  /* Project table's repo-source cell (AppTable's stackOnMobile already wraps
     text at this width via inherited white-space: normal) — a repo URL/path
     is one unbroken token that wouldn't otherwise find a wrap point, so it
     still overflows the stacked card without this. */
  .dashboard__repo {
    flex-wrap: wrap;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  /* Ellipsis is the right answer in a fixed-width grid cell and the wrong one
     in a stacked card, where there is a whole line's worth of room below. */
  .dashboard__repo-value {
    overflow: visible;
    text-overflow: clip;
    overflow-wrap: anywhere;
  }

  /* `nowrap` above is what guarantees the desktop cluster stays on one line;
     inside a card there is no column to overflow, so wrapping is preferable
     to running past the card's edge on a 320px screen. */
  .dashboard__row-actions {
    flex-wrap: wrap;
    justify-content: flex-start;
    gap: var(--space-1) var(--space-3);
  }

  .dashboard__row-link {
    padding-left: 0;
  }
}
</style>
