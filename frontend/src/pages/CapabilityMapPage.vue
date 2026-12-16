<script setup lang="ts">
/**
 * The capability map review/edit screen (ui-capability-map) — a flat,
 * filterable table of every capability the platform knows about for one
 * project, grouped by surface with sticky group headers (the recorded
 * decision over the §9.1 tree: at corpus size a table is denser and
 * clearer than a collapsible tree).
 *
 * Data flows through useCapabilityStore (GET/POST /projects/{id}/
 * capabilities, PATCH/DELETE/restore on /capabilities/{capId}) — see that
 * file for the wire shapes, mirrored from backend/internal/routes/
 * capabilities.go. Reachable in one click from a dashboard project row
 * (DashboardPage.vue's "Capability map" action) — AC6.
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'

import { api, ApiError } from '../api'
import AppBadge from '../components/AppBadge.vue'
import AppButton from '../components/AppButton.vue'
import AppModal from '../components/AppModal.vue'
import AppToast from '../components/AppToast.vue'
import BriefDownloadButton from '../components/BriefDownloadButton.vue'
import CopyableCode from '../components/CopyableCode.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import SelectField, { type SelectOption } from '../components/SelectField.vue'
import StatusDot, { type Status } from '../components/StatusDot.vue'
import TextField from '../components/TextField.vue'
import { briefFilenameStamp } from '../utils/brief'
import { buildCapabilityMapBrief } from '../utils/briefs'
import { filenameSlug } from '../utils/download'
import {
  useCapabilityStore,
  type CapabilityDto,
  type Criticality,
  type Provenance,
  type Surface,
} from '../stores/useCapabilityStore'

const route = useRoute()
const projectId = computed(() => String(route.params.projectId ?? ''))

const store = useCapabilityStore()

// --- project name (for the header) — GET /projects/{id}, same endpoint
// NewProjectPage's edit mode reads. Best-effort: the page is still useful
// with just the project id in the title if this fails. ----------------------
interface ProjectSummary {
  project_id: string
  name: string
}
const project = ref<ProjectSummary | null>(null)

async function loadProject() {
  try {
    project.value = await api.get<ProjectSummary>(`/projects/${projectId.value}`)
  } catch {
    project.value = null
  }
}

// --- per-capability test status, merged in from the latest completed run's
// report (best-effort — a project with no completed run just renders every
// capability "untested", which is honest: nothing has judged it yet). This
// is what AC5's blocked/untested/tested StatusDot distinction is drawn
// from; the capability map endpoint itself carries no test outcome. --------
//
// Three of these are StatusDot treatments, which the report's tested/partial/
// blocked statuses map onto directly. 'unreached' is not — StatusDot has no
// treatment of its own for it and statusFor below borrows blocked's — but it
// is carried here in the report's own word anyway, because everything else
// about the row has to say "not reached" and never "blocked": the run scored
// the capability's documentation out of the repository and measured nothing
// else, which is a different thing for an operator to act on than a run that
// produced no usable result for it at all.
type CapabilityTestStatus = 'pass' | 'warn' | 'blocked' | 'unreached'
const statusByCapabilityKey = ref<Record<string, CapabilityTestStatus>>({})

interface RunListItemLite {
  run_id: string
  status: string
}
interface ReportCapabilityLite {
  capability_key: string
  status: string
}
// Mirrors backend/internal/scoring/types.go's CoverageGap (also consumed by
// ReportPage.vue's CoverageGapDto) — the same "blocked, unreached or
// user-excluded, named with a reason" record. This page needs the first two:
// exclusion_reason on CapabilityDto already carries a removed capability's
// reason (see sourceLocationFor's sibling `removed-tag` block below), so why
// the run could not test — or could not reach — a capability is the piece
// this page has no other source for.
interface ReportCoverageGapLite {
  capability_key: string
  status: string
  reason: string
}

/** UX-8 sibling — blocked, unreached and soft-removed (excluded) capabilities
 * all stop counting toward Coverage/ProductScore (CONVENTIONS.md invariant 6),
 * which made it easy to under-distinguish them: "excluded from scoring" reads
 * the same for a deliberate removal and an environment that could never be
 * reached. `reason` here is *why the run produced no measurement of the
 * capability*, always distinct from a removed capability's `exclusion_reason`
 * (*why a human chose to stop scoring it*) — see the blocked, unreached and
 * removed tags below, which render different labels and different reason text,
 * and the removed one a different tone as well. */
const gapReasonByCapabilityKey = ref<Record<string, string>>({})

async function loadLatestStatuses() {
  statusByCapabilityKey.value = {}
  gapReasonByCapabilityKey.value = {}
  try {
    const runs = await api.get<RunListItemLite[]>(`/projects/${projectId.value}/runs`)
    const latestCompleted = [...runs].reverse().find((r) => r.status === 'completed')
    if (!latestCompleted) return
    const report = await api.get<{
      capabilities: ReportCapabilityLite[]
      coverage_gaps?: ReportCoverageGapLite[]
    }>(`/runs/${latestCompleted.run_id}/report`)
    const map: Record<string, CapabilityTestStatus> = {}
    for (const cap of report.capabilities) {
      if (cap.status === 'tested') map[cap.capability_key] = 'pass'
      else if (cap.status === 'partial') map[cap.capability_key] = 'warn'
      else if (cap.status === 'blocked') map[cap.capability_key] = 'blocked'
      else if (cap.status === 'unreached') map[cap.capability_key] = 'unreached'
      // 'excluded' capabilities are already conveyed by removed === true on
      // the capability row itself — no separate status entry needed.
    }
    statusByCapabilityKey.value = map

    // An unreached gap carries its reason for exactly the purpose a blocked
    // one does — it names what stopped the run — and skipping it left the tag
    // on an unreached row announcing the status with nothing behind it, which
    // is the one question the operator opened this screen to answer. Only
    // 'excluded' is skipped: a removed capability's reason comes from its own
    // exclusion_reason, written by the person who removed it.
    const reasons: Record<string, string> = {}
    for (const gap of report.coverage_gaps ?? []) {
      if (gap.status === 'blocked' || gap.status === 'unreached') {
        reasons[gap.capability_key] = gap.reason
      }
    }
    gapReasonByCapabilityKey.value = reasons
  } catch {
    // Best-effort — the table still renders with every row "untested".
  }
}

/** The reason a blocked or unreached capability's Status cell has nothing to
 * point to on its own — falls back to an explicit placeholder (never a blank
 * tag) if the report carried such a capability with no matching coverage_gaps
 * entry, which the backend's own invariants (blocked without blocked_reason
 * fails scoring, and every unreached capability is written into coverage_gaps
 * beside its status, see internal/scoring/score.go) make defensive-only. */
function gapReasonFor(cap: CapabilityDto): string {
  return gapReasonByCapabilityKey.value[cap.capability_key] || 'No reason recorded.'
}

/** True when the latest run scored this capability's documentation and
 * measured nothing else. Guarded on `removed` for the same reason statusFor
 * is: a soft-removed row is presented as out of consideration whatever the
 * run last said about it. */
function isUnreached(cap: CapabilityDto): boolean {
  return !cap.removed && statusByCapabilityKey.value[cap.capability_key] === 'unreached'
}

/** AC5 — blocked/untested/tested are visually distinct via StatusDot, and a
 * removed row NEVER renders with the passing/tested treatment even if its
 * last known test status was passing — a soft removal is deliberately
 * "no longer under consideration", not "still passing".
 *
 * An unreached capability takes blocked's stop-sign treatment rather than
 * untested's hollow ring, which is where it landed before the status existed.
 * The ring says "nothing has looked at this yet", and on this screen — the one
 * an operator reads to decide what to fix — that is an instruction to go start
 * a run. Unreached means a run did look and could not get to the capability;
 * starting the same run again changes nothing. Reading the second as the first
 * costs the operator the entire finding. The stop sign carries the part the
 * two states genuinely share, that the run produced no measurement of this
 * capability; statusLabelFor and the tag below carry the part they do not, so
 * nothing on the row goes on to call an unreached capability blocked. */
function statusFor(cap: CapabilityDto): Status {
  if (cap.removed) return 'untested'
  const reported = statusByCapabilityKey.value[cap.capability_key]
  if (!reported) return 'untested'
  return reported === 'unreached' ? 'blocked' : reported
}

const STATUS_LABEL: Record<Status, string> = {
  pass: 'Tested',
  warn: 'Partial',
  fail: 'Fail',
  blocked: 'Blocked',
  untested: 'Untested',
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

/** The Status cell's text, keyed off the report status rather than the
 * StatusDot treatment, because unreached and blocked share a treatment and
 * must not share a word. "Blocked" over a capability whose documentation was
 * assessed tells the operator no result exists for it when a documentation
 * score does, and "Excluded" — this product's word for a capability a person
 * deliberately removed — would tell the customer they made a decision they
 * never made. "Not reached" is the reader-facing name, the same one the
 * report's coverage-gap list uses for it. */
function statusLabelFor(cap: CapabilityDto): string {
  return isUnreached(cap) ? 'Not reached' : STATUS_LABEL[statusFor(cap)]
}

onMounted(() => {
  void loadProject()
  void store.load(projectId.value)
  void loadLatestStatuses()
})

// --- filter (AC4 — narrows rows in place, no navigation) -------------------
const filterText = ref('')
const filterSurface = ref('')

const SURFACE_LABEL: Record<Surface, string> = {
  web: 'Web',
  api: 'API',
  cli: 'CLI',
  mobile: 'Mobile',
  background: 'Background',
}

// No explicit "All surfaces" entry — SelectField's `placeholder` below
// renders that as the unselected state (same convention as
// FindingsListPage's Dimension/Severity filters).
const surfaceOptions = computed<SelectOption[]>(() => {
  const present = Array.from(new Set(store.capabilities.map((cap) => cap.surface))).sort()
  return present.map((surface) => ({ value: surface, label: SURFACE_LABEL[surface] ?? surface }))
})

const filteredCapabilities = computed(() => {
  const text = filterText.value.trim().toLowerCase()
  return store.capabilities.filter((cap) => {
    if (filterSurface.value && cap.surface !== filterSurface.value) return false
    if (!text) return true
    return cap.name.toLowerCase().includes(text) || cap.capability_key.toLowerCase().includes(text)
  })
})

function clearFilters() {
  filterText.value = ''
  filterSurface.value = ''
}

// --- markdown brief ---------------------------------------------------------
//
// Built from the filtered view, with the unfiltered total passed alongside it
// so the scope line can say "12 of 219" rather than presenting a search result
// as the whole map. `in_scope` is derived here rather than in the serializer,
// because "removed" and "excluded from scoring" are this page's concepts —
// both mean the capability will not be scored, and the brief only needs that
// one answer plus the reason.
function buildBrief() {
  return buildCapabilityMapBrief({
    projectId: projectId.value,
    projectName: project.value?.name,
    capabilities: filteredCapabilities.value.map((cap) => ({
      capability_key: cap.capability_key,
      name: cap.name,
      surface: cap.surface,
      criticality: cap.criticality,
      provenance: cap.provenance,
      entry_points: cap.entry_points,
      in_scope: !cap.removed && !cap.excluded_from_scoring,
      exclusion_reason: cap.exclusion_reason,
    })),
    totalCount: store.capabilities.length,
    filters: [
      ...(filterSurface.value ? [`surface: ${filterSurface.value}`] : []),
      ...(filterText.value.trim() ? [`search: ${filterText.value.trim()}`] : []),
    ],
    sourceUrl: typeof window === 'undefined' ? undefined : window.location.href,
  })
}

function briefFilename() {
  return `capability-map-${filenameSlug(project.value?.name ?? projectId.value, 'project')}-${briefFilenameStamp()}`
}

interface SurfaceGroup {
  surface: Surface
  capabilities: CapabilityDto[]
}

const groups = computed<SurfaceGroup[]>(() => {
  const bySurface = new Map<Surface, CapabilityDto[]>()
  for (const cap of filteredCapabilities.value) {
    const list = bySurface.get(cap.surface) ?? []
    list.push(cap)
    bySurface.set(cap.surface, list)
  }
  return Array.from(bySurface.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([surface, capabilities]) => ({
      surface,
      capabilities: [...capabilities].sort((a, b) => a.name.localeCompare(b.name)),
    }))
})

// --- inline criticality editing --------------------------------------------
const CRITICALITY_OPTIONS: SelectOption[] = [
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
]

async function onCriticalityChange(cap: CapabilityDto, value: string) {
  const criticality = value as Criticality
  if (criticality === cap.criticality) return
  try {
    await store.updateCriticality(cap.id, criticality)
  } catch {
    // store.mutationError[cap.id] carries the message; rendered inline below.
  }
}

// --- provenance source location — copy to clipboard + Toast (AC3) ----------
const PROVENANCE_LABEL: Record<Provenance, string> = {
  auto: 'Auto',
  user_added: 'User added',
  user_edited: 'User edited',
  user_removed: 'User removed',
}

function sourceLocationFor(cap: CapabilityDto): string {
  if (cap.entry_points && cap.entry_points.length > 0) return cap.entry_points.join(', ')
  return cap.capability_key
}

const toastVisible = ref(false)
let toastTimer: ReturnType<typeof setTimeout> | undefined

function showCopiedToast() {
  toastVisible.value = true
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastVisible.value = false
  }, 2400)
}

// --- removal (AC1) — AppModal requiring a non-empty reason ------------------
const removeModalOpen = ref(false)
const removeTarget = ref<CapabilityDto | null>(null)
const removeReason = ref('')
const removeTouched = ref(false)
const removeSubmitting = ref(false)
const removeApiError = ref('')

const removeReasonError = computed(() =>
  removeTouched.value && removeReason.value.trim() === ''
    ? 'A reason is required — explain why this capability is being removed.'
    : undefined,
)

function openRemoveModal(cap: CapabilityDto) {
  removeTarget.value = cap
  removeReason.value = ''
  removeTouched.value = false
  removeApiError.value = ''
  removeModalOpen.value = true
}

function closeRemoveModal() {
  removeModalOpen.value = false
  removeTarget.value = null
}

async function confirmRemove() {
  removeTouched.value = true
  if (removeReason.value.trim() === '' || !removeTarget.value) return

  removeSubmitting.value = true
  removeApiError.value = ''
  try {
    await store.removeCapability(removeTarget.value.id, removeReason.value.trim())
    closeRemoveModal()
  } catch (error) {
    removeApiError.value = error instanceof ApiError ? error.message : 'This capability could not be removed.'
  } finally {
    removeSubmitting.value = false
  }
}

// --- restore -----------------------------------------------------------
const restoringId = ref<string | null>(null)
async function restore(cap: CapabilityDto) {
  restoringId.value = cap.id
  try {
    await store.restoreCapability(cap.id)
  } catch {
    // store.mutationError[cap.id] carries the message; rendered inline below.
  } finally {
    restoringId.value = null
  }
}

function formatTimestamp(value: string): string {
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString()
}

watch(projectId, (next, prev) => {
  if (next && next !== prev) {
    void loadProject()
    void store.load(next)
    void loadLatestStatuses()
  }
})
</script>

<template>
  <section class="capmap">
    <header class="capmap__header">
      <div>
        <p class="capmap__eyebrow">
          <RouterLink :to="{ name: 'dashboard' }" class="capmap__back">← Dashboard</RouterLink>
        </p>
        <h1 class="capmap__title">Capability map{{ project ? ` — ${project.name}` : '' }}</h1>
      </div>

      <BriefDownloadButton :build="buildBrief" :filename="briefFilename" />

      <!-- AC2 — added/removed/edited counts read from the API response
           (useCapabilityStore.editCounts, set from GET's edit_counts —
           never recomputed client-side). -->
      <dl class="capmap__edit-counts" aria-label="Capability edits">
        <div class="capmap__edit-count">
          <dt>Added</dt>
          <dd>{{ store.editCounts.added }}</dd>
        </div>
        <div class="capmap__edit-count">
          <dt>Edited</dt>
          <dd>{{ store.editCounts.edited }}</dd>
        </div>
        <div class="capmap__edit-count">
          <dt>Removed</dt>
          <dd>{{ store.editCounts.removed }}</dd>
        </div>
      </dl>
    </header>

    <div v-if="store.status === 'loading'" class="capmap__loading">
      <LoadingSkeleton variant="row" />
      <LoadingSkeleton variant="row" />
      <LoadingSkeleton variant="row" />
    </div>

    <ErrorBanner
      v-else-if="store.status === 'error'"
      title="Capability map failed to load"
      :description="store.errorMessage"
      :retry-label="store.retryLabel"
      @retry="store.load(projectId)"
    />

    <!-- This screen is read-only in this milestone: FR-1.1's add / merge /
         rename / re-prioritize editing is not built yet. The empty state
         previously offered "add capabilities by hand", which is an action
         nothing on this page (or any other) can perform — a dead end that
         reads as a bug. It names the one route that does work instead. -->
    <EmptyState
      v-else-if="store.status === 'ready' && store.capabilities.length === 0"
      title="No capabilities yet"
      description="The capability map is produced by comprehension during a run. Run tests once and it will appear here."
    >
      <template #action>
        <AppButton variant="secondary" :to="{ name: 'dashboard' }">Back to dashboard</AppButton>
      </template>
    </EmptyState>

    <template v-else-if="store.status === 'ready'">
      <!-- AC4 — filter text + surface select narrow rows in place, no
           navigation, no reload: both are plain reactive refs. -->
      <div class="capmap__filters">
        <TextField
          v-model="filterText"
          type="search"
          label="Filter capabilities"
          placeholder="e.g. checkout, api:/checkout:apply-promo…"
        />
        <SelectField
          v-model="filterSurface"
          label="Surface"
          placeholder="All surfaces"
          :options="surfaceOptions"
        />
      </div>

      <EmptyState
        v-if="filteredCapabilities.length === 0"
        title="No capabilities match this filter"
        description="Nothing matches the current filter/surface combination — clear it to see the full map again."
      >
        <template #action>
          <AppButton variant="secondary" @click="clearFilters">Clear filters</AppButton>
        </template>
      </EmptyState>

      <div v-else class="capmap__table" role="table" aria-label="Capabilities">
        <div class="capmap__scroll">
          <div class="capmap__row capmap__row--head" role="row">
            <span role="columnheader">Capability</span>
            <span role="columnheader">Surface</span>
            <span role="columnheader">Criticality</span>
            <span role="columnheader">Provenance</span>
            <span role="columnheader">Status</span>
            <span role="columnheader">Actor / updated</span>
            <span role="columnheader" class="capmap__cell--actions">Actions</span>
          </div>

          <template v-for="group in groups" :key="group.surface">
            <div class="capmap__group-header" role="row">
              <span role="rowheader">{{ SURFACE_LABEL[group.surface] ?? group.surface }}</span>
              <span role="cell" class="capmap__group-count">{{ group.capabilities.length }}</span>
            </div>

            <div
              v-for="cap in group.capabilities"
              :key="cap.id"
              class="capmap__row"
              :class="{ 'capmap__row--removed': cap.removed }"
              role="row"
              :data-capability-key="cap.capability_key"
            >
              <div role="cell" class="capmap__cell capmap__cell--capability">
                <span class="capmap__name" :class="{ 'capmap__name--struck': cap.removed }">{{
                  cap.name
                }}</span>
                <code class="capmap__key">{{ cap.capability_key }}</code>
                <!-- Intended behavior — fetched onto every CapabilityDto
                     (useCapabilityStore.ts) but, until now, never rendered
                     anywhere: the one piece of "what is this capability
                     supposed to do" a reviewer needs to judge whether a
                     test result makes sense, so it belongs on the row
                     itself rather than requiring a second screen. -->
                <p v-if="cap.intended_behavior" class="capmap__intended">{{ cap.intended_behavior }}</p>
                <p v-if="cap.removed" class="capmap__removed-tag">
                  <AppBadge tone="neutral">removed — excluded from scoring</AppBadge>
                  <span class="capmap__removed-detail"
                    >{{ cap.exclusion_reason || 'No reason recorded.' }} · {{ cap.provenance_actor }}</span
                  >
                </p>
                <!-- Not reached: the run assessed this capability's
                     documentation from the repository and measured nothing
                     else. It is a coverage gap, so it takes blocked's tone
                     rather than removed's grey — but never blocked's word,
                     which claims no result exists at all, and never
                     "excluded", which on this screen names a capability a
                     person chose to remove. This branch has to precede the
                     blocked one: statusFor projects both onto the same dot,
                     so a test on that would swallow this row. -->
                <p v-else-if="isUnreached(cap)" class="capmap__unreached-tag">
                  <!-- `hide-dot`, unlike the blocked badges below: AppBadge's
                       leading dot carries StatusDot's own accessible name for
                       the tone, so a screen reader would announce "Blocked"
                       over each of these badges — the one word this row must
                       not say — and AppBadge has no way to override it. The
                       violet wash still separates the tag from removed's grey,
                       and the shape cue is not lost: the row's Status cell
                       renders the octagon with "Not reached" as its label.
                       Same treatment the score surface's "not reached" badge
                       already uses. -->
                  <AppBadge tone="blocked" hide-dot
                    >not reached — only its documentation was assessed</AppBadge
                  >
                  <!-- The blocked row's second badge says "excluded from the
                       score". The same fact is stated here without the word:
                       on a row the platform failed to reach, "excluded" reads
                       as the deliberate removal it sits beside in this
                       table. -->
                  <AppBadge tone="blocked" hide-dot>not counted in coverage or the score</AppBadge>
                  <span class="capmap__unreached-detail">{{ gapReasonFor(cap) }}</span>
                </p>
                <!-- A blocked capability is never a deliberate removal — it's
                     still on the map, still meant to be tested, but this run
                     couldn't produce a usable result for it. Distinct tone
                     (blocked violet, not removed's neutral grey), distinct
                     label, and its own reason so it never reads as "the same
                     kind of gap" as the removed tag above. -->
                <p v-else-if="statusFor(cap) === 'blocked'" class="capmap__blocked-tag">
                  <AppBadge tone="blocked">blocked — could not be tested</AppBadge>
                  <!-- CONVENTIONS.md hard invariant 6: "blocked is excluded
                       from scores and reported as a coverage gap. It never
                       reads as passing." A second, explicit badge states
                       that in so many words — distinct from the "blocked —
                       could not be tested" badge above (which says *why*
                       there's no result) and from removed's "excluded from
                       scoring" badge above (a different, deliberate-removal
                       provenance) — so a blocked row visibly states both
                       facts: it wasn't tested, AND that means it does not
                       count toward the score. -->
                  <AppBadge tone="blocked">excluded from the score</AppBadge>
                  <span class="capmap__blocked-detail">{{ gapReasonFor(cap) }}</span>
                </p>
              </div>

              <div role="cell" class="capmap__cell" data-label="Surface">
                <AppBadge tone="neutral">{{ SURFACE_LABEL[cap.surface] ?? cap.surface }}</AppBadge>
              </div>

              <div role="cell" class="capmap__cell" data-label="Criticality">
                <SelectField
                  :model-value="cap.criticality"
                  label="Criticality"
                  hide-label
                  :options="CRITICALITY_OPTIONS"
                  :disabled="cap.removed || store.mutating[cap.id]"
                  class="capmap__criticality-select"
                  @update:model-value="(value) => onCriticalityChange(cap, value)"
                />
              </div>

              <!-- AC3 — the provenance cell renders the source location in
                   monospace; clicking it copies the value and shows a Toast. -->
              <div
                role="cell"
                class="capmap__cell capmap__cell--provenance"
                data-label="Provenance"
                :title="sourceLocationFor(cap)"
              >
                <AppBadge tone="neutral">{{ PROVENANCE_LABEL[cap.provenance] }}</AppBadge>
                <CopyableCode
                  :value="sourceLocationFor(cap)"
                  label="capability source location"
                  @copied="showCopiedToast"
                />
              </div>

              <div role="cell" class="capmap__cell" data-label="Status">
                <!-- `label` is passed rather than left to StatusDot's own
                     per-status default, which would announce "Blocked" on an
                     unreached row and put the dot's accessible name at odds
                     with the words printed next to it. -->
                <StatusDot :status="statusFor(cap)" size="sm" :label="statusLabelFor(cap)" />
                <span class="capmap__status-label">{{ statusLabelFor(cap) }}</span>
              </div>

              <div role="cell" class="capmap__cell capmap__cell--actor" data-label="Actor / updated">
                <span>{{ cap.provenance_actor }}</span>
                <span class="capmap__updated">{{ formatTimestamp(cap.provenance_at) }}</span>
              </div>

              <div role="cell" class="capmap__cell capmap__cell--actions" data-label="Actions">
                <!-- `danger-quiet`, not `danger`: this repeats once per row,
                     and a solid fail-red fill on every row made Remove the
                     loudest thing on a page about capabilities. The modal's
                     confirming button below keeps the solid `danger`. -->
                <AppButton
                  v-if="!cap.removed"
                  variant="danger-quiet"
                  :disabled="store.mutating[cap.id]"
                  @click="openRemoveModal(cap)"
                >
                  Remove
                </AppButton>
                <AppButton
                  v-else
                  variant="secondary"
                  :loading="restoringId === cap.id"
                  :disabled="store.mutating[cap.id]"
                  @click="restore(cap)"
                >
                  Restore
                </AppButton>
                <p v-if="store.mutationError[cap.id]" class="capmap__row-error">
                  {{ store.mutationError[cap.id] }}
                </p>
              </div>
            </div>
          </template>
        </div>
      </div>
    </template>

    <!-- AC1 — removal requires a non-empty reason. Row stays visible after
         removal (the table above re-renders it greyed/struck via
         capmap__row--removed / capmap__name--struck), tagged "removed —
         excluded from scoring" with reason and actor. -->
    <AppModal :open="removeModalOpen" title="Remove capability" @close="closeRemoveModal">
      <p class="capmap__modal-intro">
        Remove <strong>{{ removeTarget?.name }}</strong
        >? It stays visible in the table, greyed out, and is excluded from scoring — this can be undone with
        Restore at any time.
      </p>
      <TextField
        v-model="removeReason"
        label="Reason"
        placeholder="Why is this capability being removed?"
        required
        :error="removeReasonError"
      />
      <p v-if="removeApiError" class="capmap__modal-error" role="alert">{{ removeApiError }}</p>

      <template #footer>
        <AppButton variant="secondary" @click="closeRemoveModal">Cancel</AppButton>
        <AppButton variant="danger" :loading="removeSubmitting" @click="confirmRemove">Remove</AppButton>
      </template>
    </AppModal>

    <div class="capmap__toast-host" role="presentation">
      <AppToast
        v-if="toastVisible"
        tone="success"
        title="Location copied"
        description="The capability's source location is on your clipboard."
        @dismiss="toastVisible = false"
      />
    </div>
  </section>
</template>

<style scoped>
.capmap {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  max-width: 88rem;
  margin: 0 auto;
  padding: var(--space-8) var(--space-6);
}

.capmap__header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}

.capmap__eyebrow {
  margin: 0 0 var(--space-1);
}

.capmap__back {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  text-decoration: none;
}

.capmap__back:hover,
.capmap__back:focus-visible {
  color: var(--color-accent);
}

.capmap__title {
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.capmap__edit-counts {
  display: flex;
  align-items: center;
  gap: var(--space-5);
  margin: 0;
  padding: var(--space-3) var(--space-4);
  background: var(--color-surface);
  border: var(--border-hairline);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-sm);
}

.capmap__edit-count {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 3.5rem;
}

.capmap__edit-count dt {
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  color: var(--color-text-faint);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.capmap__edit-count dd {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
  font-variant-numeric: tabular-nums;
}

.capmap__loading {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.capmap__filters {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--space-3);
}

.capmap__filters :deep(.text-field),
.capmap__filters :deep(.select-field) {
  min-width: 14rem;
}

/* --- table: sticky column header + sticky per-surface group headers,
 * stacked so both stay pinned while scrolling (AC4, verified at 1440px). -- */
.capmap__table {
  border: var(--border-hairline);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  overflow: hidden;
}

/* No max-height — see AppTable.vue's scroll container for the full reasoning.
 * This table already made the exception below 480px; the argument for it was
 * never about viewport width, so it now applies at every size. The sticky
 * column header and per-surface group headers below are what make a long map
 * readable, and they are unaffected. */
.capmap__scroll {
  overflow-x: auto;
}

.capmap__row,
.capmap__group-header {
  display: grid;
  /* The Capability column is the only variable-content one (name + key +
   * intended behavior + a blocked/unreached/removed tag with a full-sentence
   * reason, see capmap__blocked-tag/capmap__unreached-tag/capmap__removed-tag
   * below), so it gets the sole
   * `fr` track and absorbs whatever the fixed columns don't need.
   *
   * `minmax(16rem, …)`, not a bare `fr`. A grid item defaults to
   * min-width:auto, but .capmap__cell sets `min-width: 0` so cells can
   * ellipsize — which also removed the only floor this track had. The six
   * fixed tracks previously totalled 51rem (816px) plus gaps, more than the
   * ~980px this table actually gets inside the shell at a 1280px viewport,
   * so the `fr` track absorbed the shortfall by collapsing: names and
   * intended behavior wrapped one word per line and every row grew past
   * 250px tall. The column that says *what the capability is* was the least
   * readable thing on the page.
   *
   * Two changes, both needed: the minmax gives the track a floor no
   * over-subscription can push it under, and the fixed tracks are trimmed to
   * what their content actually measures (none of them was full).
   *
   * The numbers are measured against the real container, not estimated. These
   * tracks total 54.5rem (872px) plus 48px of gaps and 24px of padding =
   * 944px, inside ~980px. A first pass at minmax(18rem, 2.4fr) with wider
   * fixed tracks came to 1032px and pushed the Actions column off the right
   * edge — which is how these came to be measured rather than guessed.
   * Below ~980px the overflow goes to .capmap__scroll's `overflow-x: auto`,
   * a horizontal scrollbar being the correct failure mode for a dense table
   * and the one this markup was already built for.
   *
   * Provenance later went 8rem -> 10rem, spending the 36px of slack the
   * arithmetic above left (976px inside ~980px). It holds a source path in
   * monospace, the longest fixed-column content in the table by a wide
   * margin, and at 8rem every path broke mid-word — "/public/qu" / "ote-" /
   * "submission" — inflating rows to ~230px so barely two of a 67-row map
   * fit on screen. See .capmap__cell--provenance for the other half of that
   * fix; the mobile card layout below was already rendering the same content
   * correctly, which is what identified this as column allocation rather
   * than content. */
  grid-template-columns: minmax(16rem, 2.2fr) 4.5rem 7rem 10rem 6rem 7.5rem 5.5rem;
  align-items: center;
  gap: var(--space-2);
  padding: 0 var(--space-3);
  border-bottom: var(--border-hairline);
}

.capmap__row {
  min-height: 3rem;
}

.capmap__row--head {
  position: sticky;
  top: 0;
  z-index: var(--z-sticky);
  height: var(--row-height-dense);
  min-height: var(--row-height-dense);
  background: var(--color-surface-sunken);
  border-bottom: var(--border-hairline-strong);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

/* Pinned directly below the column header — both use the same fixed
 * --row-height-dense box, so the offset lines up exactly regardless of
 * either row's content (no measured/guessed pixel value). */
.capmap__group-header {
  position: sticky;
  top: var(--row-height-dense);
  z-index: calc(var(--z-sticky) - 1);
  height: var(--row-height-dense);
  min-height: var(--row-height-dense);
  grid-template-columns: 1fr auto;
  background: var(--color-accent-wash);
  border-bottom: var(--border-hairline);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  color: var(--color-accent-hover);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.capmap__group-count {
  font-variant-numeric: tabular-nums;
  color: var(--color-text-muted);
}

.capmap__row:last-child {
  border-bottom: none;
}

.capmap__row:not(.capmap__row--head):hover {
  background: var(--color-surface-sunken);
}

/* AC1 — a removed row stays visible, greyed and struck, never with a
 * passing treatment. */
.capmap__row--removed {
  background: var(--color-surface-sunken);
  opacity: 0.65;
}

.capmap__row--removed:hover {
  background: var(--color-surface-sunken);
}

.capmap__cell {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  font-size: var(--text-sm);
  color: var(--color-text);
}

.capmap__cell--capability {
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-1);
  padding: var(--space-2) 0;
}

.capmap__name {
  font-weight: var(--weight-medium);
  color: var(--color-text);
}

.capmap__name--struck {
  text-decoration: line-through;
  color: var(--color-text-muted);
}

.capmap__key {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-text-faint);
  /* The one string here that legitimately breaks mid-token: a capability key
   * is a single unspaced identifier, so without this it would be the thing
   * that forces the column wider than its track. */
  overflow-wrap: anywhere;
}

.capmap__intended {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  line-height: var(--leading-normal);
  /* `anywhere`, which this used to be, breaks mid-word — it turned
   * "non-positive" into "non-/positive" once the track collapsed. Prose wants
   * normal wrapping; it is the capability *key* below that needs to break
   * anywhere, and .capmap__key sets that for itself. */
  overflow-wrap: normal;
  /* Two lines, then ellipsis. Intended behavior is here to let a reviewer
   * judge whether a result makes sense at a glance, not to be read in full —
   * and an unbounded paragraph in a grid row destroys the row alignment that
   * makes the rest of the table scannable. The full text stays in the DOM for
   * find-in-page and screen readers. */
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
}

.capmap__removed-tag {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
}

.capmap__removed-detail {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  overflow-wrap: anywhere;
}

/* Grouped, not duplicated: the unreached tag is the blocked tag's sibling in
 * every way the layout cares about — badges then a full-sentence reason — and
 * the two differing in spacing would read as a difference in kind rather than
 * the difference in cause the copy states. */
.capmap__blocked-tag,
.capmap__unreached-tag {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
}

.capmap__blocked-detail,
.capmap__unreached-detail {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  overflow-wrap: anywhere;
}

.capmap__cell--provenance {
  flex-wrap: wrap;
}

/* CopyableCode sets `overflow-wrap: anywhere` globally, which is right in a
 * wide container (FindingDetailPage) and wrong in a 10rem column: a path has
 * no spaces, so "anywhere" is the only break opportunity it has and every row
 * grew to four lines of two-syllable fragments.
 *
 * Clamped to two lines with an ellipsis instead, with the full value on the
 * cell's title. Nothing is lost that this cell was for: the value is here to
 * be *copied*, and the button that copies it is right there — the reader
 * never had to transcribe it by eye. Overriding here rather than in the
 * primitive keeps the wide-container behaviour intact everywhere else. */
.capmap__cell--provenance :deep(.copyable-code__text) {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
}

.capmap__criticality-select {
  width: 100%;
}

.capmap__status-label {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.capmap__cell--actor {
  flex-direction: column;
  align-items: flex-start;
  gap: 0;
}

.capmap__updated {
  font-size: var(--text-xs);
  color: var(--color-text-faint);
}

.capmap__cell--actions {
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-1);
}

.capmap__row-error {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-fail-text);
  overflow-wrap: anywhere;
}

.capmap__modal-intro {
  margin: 0 0 var(--space-4);
  color: var(--color-text);
}

.capmap__modal-error {
  margin: var(--space-3) 0 0;
  font-size: var(--text-sm);
  color: var(--color-fail-text);
}

.capmap__toast-host {
  position: fixed;
  right: var(--space-6);
  bottom: var(--space-6);
  z-index: var(--z-toast);
}

/* Below 480px this table's fixed grid-template-columns (2fr 6rem 8rem 12rem
 * 7rem 10rem 8rem — capmap__row above) sum to well over a 390px viewport,
 * squeezing every non-primary column to a sliver and wrapping their content
 * many lines deep (found capturing the 390px demo screenshot — the page
 * rendered over 100x taller than the viewport). Same fix AppTable.vue's
 * `stackOnMobile` already applies to the Dashboard/Report tables: below the
 * breakpoint, drop the grid and stack each row as label/value pairs
 * instead — the sticky column header hides (its row labels move inline via
 * `data-label` + `::before` instead) and the sticky per-surface group
 * header stays as a plain heading. At 480px and above this is unchanged. */
@media (max-width: 480px) {
  .capmap__group-header {
    position: static;
    top: auto;
  }

  /* :not(.capmap__row--head), not a separate later `display: none` rule —
   * capmap__row--head carries BOTH `capmap__row` and `capmap__row--head`
   * (see the template), so two same-specificity single-class rules fight on
   * source order alone; :not() here is what actually keeps the header row
   * hidden instead of a later rule silently re-showing it as flex. */
  .capmap__row:not(.capmap__row--head) {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
  }

  .capmap__row--head {
    display: none;
  }

  .capmap__cell {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-1) var(--space-3);
  }

  .capmap__cell[data-label]::before {
    content: attr(data-label);
    flex: none;
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
    color: var(--color-text-faint);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  /* The capability cell (name/key/intended-behavior/tags) is the row's own
   * title — it never got a data-label, so no ::before renders for it, and
   * it stays a plain top-to-bottom stack rather than a label/value row. */
  .capmap__cell--capability {
    display: flex;
  }

  .capmap__criticality-select {
    max-width: 10rem;
  }

  .capmap__cell--provenance {
    justify-content: flex-start;
  }

  /* The clamp above is a fix for a 10rem grid column. A card is the full
   * viewport width, where the path fits on one or two lines unaided and
   * truncating it would remove information for no reason. */
  .capmap__cell--provenance :deep(.copyable-code__text) {
    display: inline;
    overflow: visible;
  }

  .capmap__cell--actor {
    align-items: flex-start;
  }

  .capmap__cell--actions {
    align-items: stretch;
  }
}
</style>
