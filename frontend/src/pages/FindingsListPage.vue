<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter, type LocationQueryRaw } from 'vue-router'

import { api, ApiError, type Finding } from '../api'
import { retryLabelFor } from '../utils/apiError'
import AppTable, { type TableColumn } from '../components/AppTable.vue'
import BriefDownloadButton from '../components/BriefDownloadButton.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import InlineNotice from '../components/InlineNotice.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import SelectField, { type SelectOption } from '../components/SelectField.vue'
import SeverityBadge from '../components/SeverityBadge.vue'
import TextField from '../components/TextField.vue'
import { briefFilenameStamp } from '../utils/brief'
import { buildFindingsBrief } from '../utils/briefs'
import { dimensionName } from '../utils/dimensions'
import { filenameSlug } from '../utils/download'

// GET /runs/{id}/findings' response shape — see
// backend/internal/routes/findings.go's findingsListResponse. Findings
// arrive pre-partitioned (FR-3.3): `findings` is never a source:
// "unconfirmed" observation, and `unconfirmed_findings` is never counted as
// a scored/scoreable finding — this page renders them as two visually
// distinct sections rather than merging them.
export interface IdentifiedFinding extends Finding {
  id: string
}

interface FindingsListResponse {
  findings: IdentifiedFinding[]
  unconfirmed_findings: { count: number; findings: IdentifiedFinding[] }
}

const route = useRoute()
const router = useRouter()

const runId = computed(() => String(route.params.runId ?? ''))

const capabilityId = computed(() => String(route.query.capability_id ?? ''))
const capabilityDraft = ref(capabilityId.value)

// D1 (functional) and D2 (reliability) are the only dimensions this run
// scores (PRD phasing) — D3-D7 can never produce a row, so leaving them
// selectable would let "Security" read as "no security problems found"
// rather than "not run". They stay listed (so the full §6 taxonomy is
// visible) but disabled, with the hint below explaining why.
const DIMENSION_OPTIONS: SelectOption[] = [
  { value: 'functional', label: 'Functional' },
  { value: 'reliability', label: 'Reliability' },
  { value: 'usability', label: 'Usability (not scored in this release)', disabled: true },
  { value: 'documentation', label: 'Documentation (not scored in this release)', disabled: true },
  { value: 'visual', label: 'Visual (not scored in this release)', disabled: true },
  { value: 'performance', label: 'Performance (not scored in this release)', disabled: true },
  { value: 'security', label: 'Security (not scored in this release)', disabled: true },
]

const SEVERITY_OPTIONS: SelectOption[] = [
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
]

/**
 * Reads one filter out of the URL, keeping only a value its control can
 * actually display.
 *
 * `?severity=bogus` used to flow straight through. The API accepted it, the
 * page answered 200 with an empty list, and the Severity select rendered
 * **blank** — "bogus" matches no option, so the control had nothing to show.
 * The result: a typo was indistinguishable from a genuine empty set, and the
 * one control that could have explained the emptiness was the one control
 * displaying nothing at all.
 *
 * Values that *are* options stay, including the disabled D3-D7 dimensions —
 * those are real dimensions with real labels, and a select can display one
 * perfectly well even when it cannot be newly chosen.
 */
function filterFromQuery(raw: unknown, options: SelectOption[]): string {
  const value = String(raw ?? '')
  return options.some((option) => option.value === value) ? value : ''
}

const dimension = computed(() => filterFromQuery(route.query.dimension, DIMENSION_OPTIONS))
const severity = computed(() => filterFromQuery(route.query.severity, SEVERITY_OPTIONS))

/** The filter values the URL named and this page threw away, for the notice. */
const ignoredFilters = computed(() => {
  const ignored: string[] = []
  if (route.query.dimension !== undefined && dimension.value === '') ignored.push('dimension')
  if (route.query.severity !== undefined && severity.value === '') ignored.push('severity')
  return ignored
})

// The three fixed tracks sum to 25rem (400px) before the statement column
// gets a single pixel, so on a phone this table was wider than its container
// and hid the right-hand end of every row: 90px of it at 360px, 60px at
// 390px. Nothing advertised the loss — macOS and iOS hide overlay scrollbars
// until something is already scrolling — so the Capability column simply was
// not there, and the severity beside it was cut mid-badge. Hence stack-below
// on the table: below 480px each row becomes a card and all four values fit.
const columns: TableColumn[] = [
  // 2.5rem, not less: the checkbox itself is 1rem and the rest is the hit
  // area, which has to stay comfortably past the 24px WCAG 2.2 pointer-target
  // minimum on a phone where the row is also a link.
  { key: 'select', label: 'Select', width: '2.5rem' },
  // The statement is the row. Clipped to one line it read "Promo code
  // silently ignored on che…" in every row, so the one column a reader opens
  // this table for was the only one they could not finish reading.
  { key: 'title', label: 'Finding', wrap: true },
  { key: 'severity', label: 'Severity', width: '7rem' },
  { key: 'dimension', label: 'Dimension', width: '8rem' },
  { key: 'capability_key', label: 'Capability', width: '10rem' },
]

const status = ref<'loading' | 'error' | 'ready'>('loading')
const errorMessage = ref('')
// undefined once the failure is a not-found — see utils/apiError.ts.
const errorRetryLabel = ref<string | undefined>('Retry')
const findings = ref<IdentifiedFinding[]>([])
const unconfirmed = ref<IdentifiedFinding[]>([])

const hasActiveFilters = computed(() => !!(dimension.value || severity.value || capabilityId.value))

// --- selection ------------------------------------------------------------
//
// Selection exists to answer one question: "these four, not the other
// forty-three." It is deliberately *not* persisted in the URL. A filter is a
// description of a set and survives being shared; a hand-picked selection is a
// working state, and a link that silently carried someone else's ticks would
// produce a brief whose scope line is a lie.
//
// It is keyed by finding id rather than by index, so that a reload which
// reorders the list cannot transfer a tick from one finding to another.
const selectedIds = ref<Set<string>>(new Set())

const selectedFindings = computed(() => findings.value.filter((row) => selectedIds.value.has(row.id)))
const selectionCount = computed(() => selectedFindings.value.length)
const allVisibleSelected = computed(
  () => findings.value.length > 0 && selectionCount.value === findings.value.length,
)

function isSelected(id: string): boolean {
  return selectedIds.value.has(id)
}

function toggleSelection(id: string, checked: boolean) {
  // A new Set rather than a mutation: Vue's reactivity does not track Set
  // membership changes, so mutating in place would tick the box and leave
  // every count on the page reading the old number.
  const next = new Set(selectedIds.value)
  if (checked) next.add(id)
  else next.delete(id)
  selectedIds.value = next
}

function selectAllVisible() {
  selectedIds.value = new Set(findings.value.map((row) => row.id))
}

function clearSelection() {
  selectedIds.value = new Set()
}

// --- brief ----------------------------------------------------------------

/** The filter state in the words the controls use, for the brief's scope
 *  line. A brief of a filtered list has to say what the filter was. */
const activeFilterLabels = computed(() => {
  const labels: string[] = []
  if (dimension.value) labels.push(`dimension: ${dimensionName(dimension.value)}`)
  if (severity.value) labels.push(`severity: ${severity.value}`)
  if (capabilityId.value) labels.push(`capability: ${capabilityId.value}`)
  return labels
})

/**
 * What the download covers: the ticked rows when there are any, otherwise
 * everything the current filters left on screen.
 *
 * `totalCount` is the filtered list's length rather than the run's true total,
 * because this page never learns the latter — the API returns only what the
 * filters matched. The brief says "N of M findings" with M being what this
 * screen can actually vouch for, and names the filters alongside it so the
 * reader can see that M is itself a subset.
 */
function buildBrief() {
  const selecting = selectionCount.value > 0
  return buildFindingsBrief({
    runId: runId.value,
    findings: selecting ? selectedFindings.value : findings.value,
    totalCount: findings.value.length,
    filters: activeFilterLabels.value,
    selectionCount: selecting ? selectionCount.value : undefined,
    unconfirmed: selecting ? [] : unconfirmed.value,
    sourceUrl: typeof window === 'undefined' ? undefined : window.location.href,
  })
}

function briefFilename() {
  const scope = selectionCount.value > 0 ? `selection-${selectionCount.value}` : 'all'
  return `findings-${filenameSlug(runId.value, 'run')}-${scope}-${briefFilenameStamp()}`
}

function replaceQuery(patch: Record<string, string | undefined>) {
  const next = Object.fromEntries(
    Object.entries({ ...route.query, ...patch }).filter(([, value]) => Boolean(value)),
  ) as LocationQueryRaw
  void router.replace({ query: next })
}

/**
 * Everything a control does goes through here rather than `replaceQuery`, so
 * that touching any filter retires the "we ignored part of your link" notice —
 * once the reader has driven the controls themselves, what the original URL
 * asked for is no longer what they are looking at.
 */
function updateQuery(patch: Record<string, string | undefined>) {
  ignoredFilterNames.value = []
  replaceQuery(patch)
}

// The names are snapshotted because the notice has to outlive the query
// parameter it is about: correcting the URL is what makes `ignoredFilters`
// empty again.
const ignoredFilterNames = ref<string[]>([])
const ignoredFilterNotice = computed(() => {
  const names = ignoredFilterNames.value
  if (names.length === 0) return ''
  const list = names.length === 1 ? names[0] : names.join(' and ')
  return `The link you followed asked for a ${list} this page does not offer, so it was ignored. Everything below is unfiltered by ${list}.`
})

// A URL naming a filter no control can show is corrected rather than obeyed:
// leaving it would keep the address bar asserting a filter that is not being
// applied, and a copied link would carry the typo onward to the next person.
watch(
  ignoredFilters,
  (ignored) => {
    if (ignored.length === 0) return
    ignoredFilterNames.value = ignored
    replaceQuery(Object.fromEntries(ignored.map((name) => [name, undefined])))
  },
  { immediate: true },
)

function clearFilters() {
  capabilityDraft.value = ''
  updateQuery({ dimension: undefined, severity: undefined, capability_id: undefined })
}

async function load() {
  status.value = 'loading'
  errorMessage.value = ''
  try {
    const response = await api.get<FindingsListResponse>(`/runs/${runId.value}/findings`, {
      query: {
        dimension: dimension.value || undefined,
        severity: severity.value || undefined,
        capability_id: capabilityId.value || undefined,
      },
    })
    findings.value = response.findings
    unconfirmed.value = response.unconfirmed_findings.findings
    // Pruned to what is on screen, not cleared. Keeping a tick for a finding
    // the new filters excluded would let the brief contain a row the reader
    // cannot see, which breaks the one promise the scope line makes; clearing
    // outright would throw away a selection on an unrelated retry.
    const visible = new Set(response.findings.map((row) => row.id))
    selectedIds.value = new Set([...selectedIds.value].filter((id) => visible.has(id)))
    status.value = 'ready'
  } catch (error) {
    errorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'The findings could not be loaded. Check your connection and try again.'
    errorRetryLabel.value = retryLabelFor(error)
    status.value = 'error'
  }
}

watch([runId, dimension, severity, capabilityId], load, { immediate: true })
watch(capabilityId, (next) => {
  capabilityDraft.value = next
})

function detailTarget(finding: IdentifiedFinding) {
  return {
    name: 'finding-detail',
    params: { findingId: finding.id },
    // Carries the list's exact filtered URL so the detail page's back link
    // (AC4) restores dimension/severity/capability filters exactly, rather
    // than guessing them back from finding.capability_key alone.
    query: { back: route.fullPath, run_id: runId.value },
  }
}
</script>

<template>
  <section class="findings-list">
    <header class="findings-list__header">
      <h1 class="findings-list__title">Findings</h1>
      <p class="findings-list__subtitle">Run {{ runId }}</p>
    </header>

    <!-- Said out loud rather than absorbed silently. An empty list is a real
         answer here, so a reader who cannot tell a typo from "nothing matched"
         has no way to know which one they are looking at. -->
    <InlineNotice v-if="ignoredFilterNotice" tone="danger">{{ ignoredFilterNotice }}</InlineNotice>

    <form
      class="findings-list__filters"
      aria-label="Filter findings"
      @submit.prevent="updateQuery({ capability_id: capabilityDraft || undefined })"
    >
      <SelectField
        label="Dimension"
        placeholder="All dimensions"
        hint="D3-D7 (usability, documentation, visual, performance, security) are not scored in this release."
        :model-value="dimension"
        :options="DIMENSION_OPTIONS"
        @update:model-value="(value: string) => updateQuery({ dimension: value || undefined })"
      />
      <SelectField
        label="Severity"
        placeholder="All severities"
        :model-value="severity"
        :options="SEVERITY_OPTIONS"
        @update:model-value="(value: string) => updateQuery({ severity: value || undefined })"
      />
      <TextField
        v-model="capabilityDraft"
        label="Capability"
        placeholder="e.g. api:/checkout:apply-promo"
        @blur="updateQuery({ capability_id: capabilityDraft || undefined })"
      />
    </form>

    <div v-if="status === 'loading'" class="findings-list__loading" aria-hidden="false">
      <LoadingSkeleton variant="row" />
      <LoadingSkeleton variant="row" />
      <LoadingSkeleton variant="row" />
    </div>

    <ErrorBanner
      v-else-if="status === 'error'"
      title="Findings failed to load"
      :description="errorMessage"
      :retry-label="errorRetryLabel"
      @retry="load"
    />

    <template v-else>
      <EmptyState
        v-if="findings.length === 0 && unconfirmed.length === 0 && hasActiveFilters"
        title="No findings match these filters"
        description="Clear the dimension, severity or capability filter to see every finding for this run again."
      >
        <template #action>
          <button type="button" class="findings-list__clear" @click="clearFilters">Clear filters</button>
        </template>
      </EmptyState>

      <EmptyState
        v-else-if="findings.length === 0 && unconfirmed.length === 0"
        title="No findings yet"
        description="This run hasn't reported any findings. Findings appear here once a capability has been tested."
      />

      <!-- Above the table, not below it: the count is the thing that tells a
           reader what the download button is about to do, so it has to be
           readable before they reach for it. -->
      <div v-if="findings.length > 0" class="findings-list__toolbar">
        <p class="findings-list__selection" role="status" aria-live="polite">
          {{
            selectionCount > 0
              ? `${selectionCount} of ${findings.length} selected`
              : `${findings.length} ${findings.length === 1 ? 'finding' : 'findings'}`
          }}
        </p>
        <div class="findings-list__toolbar-actions">
          <button
            v-if="!allVisibleSelected"
            type="button"
            class="findings-list__link-button"
            @click="selectAllVisible"
          >
            Select all
          </button>
          <button
            v-if="selectionCount > 0"
            type="button"
            class="findings-list__link-button"
            @click="clearSelection"
          >
            Clear selection
          </button>
          <BriefDownloadButton
            :build="buildBrief"
            :filename="briefFilename"
            :label="selectionCount > 0 ? `Download brief (${selectionCount})` : 'Download brief'"
          />
        </div>
      </div>

      <AppTable
        v-if="findings.length > 0"
        ariaLabel="Scored findings"
        :columns="columns"
        :rows="findings"
        :row-key="(row: IdentifiedFinding) => row.id"
        stack-below="sm"
        @activate="(row: IdentifiedFinding) => router.push(detailTarget(row))"
      >
        <!-- `.stop` on the click, not just the change: the row is activatable,
             and without it ticking a box would also navigate to the finding the
             reader was trying to select. -->
        <template #cell-select="{ row }">
          <input
            type="checkbox"
            class="findings-list__checkbox"
            :checked="isSelected((row as IdentifiedFinding).id)"
            :aria-label="`Select finding: ${(row as IdentifiedFinding).title}`"
            @click.stop
            @change="
              (event: Event) =>
                toggleSelection((row as IdentifiedFinding).id, (event.target as HTMLInputElement).checked)
            "
          />
        </template>
        <template #cell-title="{ row }">
          <RouterLink class="findings-list__row-link" :to="detailTarget(row as IdentifiedFinding)">
            {{ (row as IdentifiedFinding).title }}
          </RouterLink>
        </template>
        <template #cell-severity="{ row }">
          <SeverityBadge :severity="(row as IdentifiedFinding).severity" />
        </template>
        <!-- The name, not the wire value. This cell printed a bare
             "reliability" while the report beside it said "Reliability &
             error handling" and the finding it opened said "Reliability" —
             three names for one dimension across three screens of the same
             drill-down. -->
        <template #cell-dimension="{ row }">
          {{ dimensionName((row as IdentifiedFinding).dimension) }}
        </template>
        <template #cell-capability_key="{ row }">
          <code class="findings-list__key">{{ (row as IdentifiedFinding).capability_key }}</code>
        </template>
      </AppTable>

      <section
        v-if="unconfirmed.length > 0"
        class="findings-list__unconfirmed"
        aria-labelledby="findings-list-unconfirmed-title"
      >
        <h2 id="findings-list-unconfirmed-title" class="findings-list__unconfirmed-title">
          Not classified as bugs ({{ unconfirmed.length }})
        </h2>
        <InlineNotice tone="neutral">
          FR-3.3 — these are suspected issues that could not be reproduced. They're excluded from scoring and
          are not counted as bugs, but are kept visible so a human can investigate further.
        </InlineNotice>
        <ul class="findings-list__unconfirmed-rows">
          <li v-for="finding in unconfirmed" :key="finding.id" class="findings-list__unconfirmed-row">
            <RouterLink class="findings-list__row-link" :to="detailTarget(finding)">{{
              finding.title
            }}</RouterLink>
            <SeverityBadge :severity="finding.severity" />
          </li>
        </ul>
      </section>
    </template>
  </section>
</template>

<style scoped>
.findings-list {
  max-width: 60rem;
  margin: 0 auto;
  padding: var(--space-8) var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}

.findings-list__header {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.findings-list__title {
  font-size: var(--text-xl);
  font-weight: var(--weight-bold);
  color: var(--color-text);
}

.findings-list__subtitle {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.findings-list__filters {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-4);
}

.findings-list__filters > * {
  flex: 1 1 12rem;
  min-width: 0;
}

.findings-list__loading {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.findings-list__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.findings-list__selection {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  font-variant-numeric: tabular-nums;
}

.findings-list__toolbar-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
}

.findings-list__link-button {
  background: none;
  border: none;
  padding: 0;
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-accent);
  cursor: pointer;
  text-decoration: underline;
}

.findings-list__link-button:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
  border-radius: var(--radius-sm);
}

/* The box is 1rem; the padding is what carries the hit area past the WCAG 2.2
 * 24px pointer-target minimum, which matters more here than usual because the
 * row behind it is itself activatable. */
.findings-list__checkbox {
  width: 1rem;
  height: 1rem;
  margin: 0;
  padding: var(--space-2);
  accent-color: var(--color-accent);
  cursor: pointer;
}

.findings-list__checkbox:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.findings-list__row-link {
  color: var(--color-text);
  font-weight: var(--weight-medium);
  text-decoration: none;
}

.findings-list__row-link:hover {
  color: var(--color-accent);
  text-decoration: underline;
}

.findings-list__key {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  overflow-wrap: anywhere;
}

.findings-list__clear {
  height: var(--space-8);
  padding: 0 var(--space-4);
  background: var(--color-surface);
  border: var(--border-hairline-strong);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
  cursor: pointer;
}

.findings-list__clear:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.findings-list__clear:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.findings-list__unconfirmed {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px dashed var(--color-border-strong);
  border-radius: var(--radius-lg);
  background: var(--color-surface-sunken);
}

.findings-list__unconfirmed-title {
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.findings-list__unconfirmed-rows {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  list-style: none;
}

.findings-list__unconfirmed-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-3);
  background: var(--color-surface);
  border: var(--border-hairline);
  border-radius: var(--radius-md);
}
</style>
