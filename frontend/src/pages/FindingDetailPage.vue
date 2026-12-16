<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'

import { api, ApiError, type EvidenceItem, type Finding } from '../api'
import { retryLabelFor } from '../utils/apiError'
import { useCopyToClipboard } from '../composables/useCopyToClipboard'
import AppToast from '../components/AppToast.vue'
import BriefDownloadButton from '../components/BriefDownloadButton.vue'
import CopyableCode from '../components/CopyableCode.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import InlineNotice from '../components/InlineNotice.vue'
import KeyboardHint from '../components/KeyboardHint.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import SeverityBadge from '../components/SeverityBadge.vue'
import { briefFilenameStamp } from '../utils/brief'
import { buildFindingBrief } from '../utils/briefs'
import { dimensionLabel } from '../utils/dimensions'
import { filenameSlug } from '../utils/download'

// GET /findings/{id}'s response — see backend/internal/routes/findings.go's
// findingResponse (models.Finding flattened alongside an opaque `id`).
//
// Neither `retrievable` nor `call` reaches us through types.gen.ts, and
// neither should: both are stamped at the response boundary
// (internal/reports.EvidenceView) rather than carried on the finding's own
// wire format, which stays an exact mirror of the runner's schema.

/**
 * What the runner performed to capture one artifact, recorded at the point of
 * the call (runner/src/evidence/recorder.ts). The runner records it against
 * the artifact; the control plane joins it back onto the citation.
 *
 * `method` and `status` are absent for a screenshot — a rendered page has a
 * path and nothing else, and the navigation that produced it may have been
 * several interactions earlier.
 */
export interface RecordedCall {
  method?: string
  path: string
  status?: number
  authenticated?: boolean
}

export interface ServedEvidenceItem extends EvidenceItem {
  /**
   * Whether the control plane can actually produce the bytes. A runner cannot
   * know this: it is decided after the hand-off, when the bytes are stored or
   * fail to be. Optional because GET /findings/{id} answers it only when told
   * which run the reader came from.
   */
  retrievable?: boolean
  call?: RecordedCall
}

export interface IdentifiedFinding extends Finding {
  id: string
  evidence: [ServedEvidenceItem, ...ServedEvidenceItem[]]
}

// Typed against the generated union, so a kind that leaves the schema fails to
// compile here rather than rendering as an undefined label. `har` and `trace`
// left in #212 — nothing could produce them, and across 36 recorded runs
// nothing ever cited one. `email` left with them and came back once it had a
// producer (runner/src/tools/mail-capture.ts).
const EVIDENCE_LABEL: Record<EvidenceItem['kind'], string> = {
  screenshot: 'Screenshot',
  log: 'Log',
  api_response: 'API response',
  test_output: 'Test output',
  doc: 'Document',
  email: 'Email',
}

// Dimension names come from utils/dimensions.ts now — this page used to say
// "Reliability" where the report said "Reliability & error handling (D2)" and
// the findings table printed "reliability". One name per thing.

const route = useRoute()
const router = useRouter()

const findingId = computed(() => String(route.params.findingId ?? ''))

const status = ref<'loading' | 'error' | 'ready'>('loading')
const errorMessage = ref('')
// undefined once the failure is a not-found — see utils/apiError.ts.
const errorRetryLabel = ref<string | undefined>('Retry')
const finding = ref<IdentifiedFinding | null>(null)

const toastVisible = ref(false)
let toastTimer: ReturnType<typeof setTimeout> | undefined

function showCopiedToast() {
  toastVisible.value = true
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastVisible.value = false
  }, 2400)
}

// AC4 — a `back` query param carrying the findings list's exact filtered
// URL (set by FindingsListPage's row links) takes priority so dimension/
// severity/capability filters round-trip exactly. Falling back to a bare
// `run_id` (unfiltered list) or, failing that, browser history keeps the
// link usable for a finding opened without that context (e.g. a bookmark).
const backHref = computed(() => {
  const back = route.query.back
  return typeof back === 'string' && back.startsWith('/') && !back.startsWith('//') ? back : null
})

// Declared above load() on purpose: load() reads it, and `watch(..., {
// immediate: true })` below runs during setup, so a computed declared after
// that call would still be in its temporal dead zone when load() first runs.
const runIdFromQuery = computed(() => {
  const runId = route.query.run_id
  if (typeof runId === 'string' && runId) return runId
  const back = backHref.value
  const match = back?.match(/^\/runs\/([^/]+)\/findings/)
  return match?.[1] ?? null
})

async function load() {
  status.value = 'loading'
  errorMessage.value = ''
  finding.value = null
  try {
    // The run travels with the request because `retrievable` is a fact about
    // one run's stored artifacts and a finding belongs to none in particular
    // — see the note on opening an artifact, below. Without it the server
    // declines to answer rather than guessing, and the evidence list says
    // only what the runner reconciled.
    const runId = runIdFromQuery.value
    const query = runId ? `?run_id=${encodeURIComponent(runId)}` : ''
    finding.value = await api.get<IdentifiedFinding>(`/findings/${findingId.value}${query}`)
    status.value = 'ready'
  } catch (error) {
    errorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'This finding could not be loaded. Check your connection and try again.'
    errorRetryLabel.value = retryLabelFor(error)
    status.value = 'error'
  }
}

watch(findingId, load, { immediate: true })

function goBack() {
  if (backHref.value) {
    void router.push(backHref.value)
    return
  }
  if (runIdFromQuery.value) {
    void router.push({ name: 'findings-list', params: { runId: runIdFromQuery.value } })
    return
  }
  router.back()
}

const capabilityLink = computed(() => {
  if (!runIdFromQuery.value || !finding.value) return null
  return {
    name: 'findings-list',
    params: { runId: runIdFromQuery.value },
    query: { capability_id: finding.value.capability_key },
  }
})

// --- A second way out: back to the report ------------------------------------
//
// "Back to findings" was the only exit, and it is the wrong one about half
// the time. A reader who arrived from the report's capability table came to
// answer a question the report asked, and once they have the answer the
// place they want is the report — not the filtered list they passed through
// on the way. The `back` parameter already round-trips the list exactly; the
// run id gives us the report for free, so both are offered rather than one
// guessed.
const reportLink = computed(() =>
  runIdFromQuery.value ? `/runs/${encodeURIComponent(runIdFromQuery.value)}/report` : null,
)

// --- Prev / next through the list you arrived from ---------------------------
//
// Reviewing a run's findings is a sequence: read one, decide, move on. Today
// every hop costs a return trip to the list and a scroll to remember where
// you were. So the detail page carries the list's order with it.
//
// The order has to be *the order you arrived from*, not a global one — "next"
// inside `reliability, high severity` must stay inside it, or the control is
// worse than nothing. The `back` parameter already carries the list's exact
// filtered URL, so the filters are read straight back out of it and replayed
// against the same endpoint the list used.
interface SiblingFinding {
  id: string
  title: string
}

const siblings = ref<SiblingFinding[]>([])

/** The dimension/severity/capability filters the list was showing. */
const siblingFilters = computed<Record<string, string>>(() => {
  const back = backHref.value
  if (!back) return {}
  const queryStart = back.indexOf('?')
  if (queryStart === -1) return {}
  const params = new URLSearchParams(back.slice(queryStart + 1))
  const filters: Record<string, string> = {}
  for (const key of ['dimension', 'severity', 'capability_id']) {
    const value = params.get(key)
    if (value) filters[key] = value
  }
  return filters
})

async function loadSiblings() {
  siblings.value = []
  const runId = runIdFromQuery.value
  if (!runId) return
  try {
    const response = await api.get<{ findings: SiblingFinding[] }>(`/runs/${runId}/findings`, {
      query: siblingFilters.value,
    })
    siblings.value = response.findings ?? []
  } catch {
    // Best effort. Without the list this page still reads perfectly; it just
    // does not offer prev/next, which is better than offering a broken one.
  }
}

const siblingIndex = computed(() => siblings.value.findIndex((item) => item.id === findingId.value))

/** 1-based position, or null when this finding is not in the list we loaded —
 *  which happens on a bookmark, and must not render as "Finding 0 of 20". */
const position = computed(() => (siblingIndex.value >= 0 ? siblingIndex.value + 1 : null))

const prevSibling = computed(() =>
  siblingIndex.value > 0 ? (siblings.value[siblingIndex.value - 1] ?? null) : null,
)
const nextSibling = computed(() =>
  siblingIndex.value >= 0 && siblingIndex.value < siblings.value.length - 1
    ? (siblings.value[siblingIndex.value + 1] ?? null)
    : null,
)

/** Carries `back` and `run_id` forward so the tenth finding still knows the
 *  filtered list it belongs to and still offers the same two exits. */
function siblingTarget(sibling: SiblingFinding) {
  const query: Record<string, string> = {}
  if (backHref.value) query.back = backHref.value
  if (runIdFromQuery.value) query.run_id = runIdFromQuery.value
  return { name: 'finding-detail', params: { findingId: sibling.id }, query }
}

function goToSibling(sibling: SiblingFinding | null) {
  if (!sibling) return
  void router.push(siblingTarget(sibling))
}

// j/k and the arrow keys, the two vocabularies a reader might already have.
// Ignored while focus is in a text control or anything contenteditable, so
// typing "j" into a filter never navigates the page out from under it.
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
}

function onGlobalKeydown(event: KeyboardEvent) {
  if (event.metaKey || event.ctrlKey || event.altKey) return
  if (isTypingTarget(event.target)) return
  if (event.key === 'j' || event.key === 'ArrowRight') {
    if (!nextSibling.value) return
    event.preventDefault()
    goToSibling(nextSibling.value)
  } else if (event.key === 'k' || event.key === 'ArrowLeft') {
    if (!prevSibling.value) return
    event.preventDefault()
    goToSibling(prevSibling.value)
  }
}

// Keyed on the run and the filters rather than on findingId: moving between
// two findings in the same list must not re-fetch the list they are both in.
watch(
  () => `${runIdFromQuery.value ?? ''}|${JSON.stringify(siblingFilters.value)}`,
  () => void loadSiblings(),
  { immediate: true },
)

onMounted(() => document.addEventListener('keydown', onGlobalKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onGlobalKeydown))

const isUnconfirmed = computed(() => finding.value?.source === 'unconfirmed')
const hasReproductionSteps = computed(() => (finding.value?.reproduction_steps?.length ?? 0) > 0)

// Numbered on the way out, matching what is on screen, so a step pasted into a
// ticket still reads as step 3 of 5 rather than as a bare command whose place
// in the sequence the reader has to reconstruct.
const { copy: copyToClipboard, justCopied: copiedSteps } = useCopyToClipboard()

async function copyReproductionSteps() {
  const steps = finding.value?.reproduction_steps ?? []
  if (steps.length === 0) return
  if (await copyToClipboard(steps.map((step, index) => `${index + 1}. ${step}`).join('\n'))) {
    showCopiedToast()
  }
}

// --- What the run actually sent ----------------------------------------------
// The steps above are the model's own account of what it did. Nothing held a
// record that account could be read against, which is the same asymmetry
// docs/adr/0025 closed for `confidence` — a claim about the run, trusted
// because nothing compared it to the run.
//
// These are that record: the calls the runner issued itself, recorded at the
// tool boundary. Derived from the finding's cited evidence rather than from the
// run as a whole, so what is shown is the calls behind *this* finding — the
// citation is the join, and the control plane verified it (`captured`) before
// this page ever saw it.
//
// Deduplicated because a finding routinely cites the same exchange twice, and a
// list that repeats a call implies the run repeated it. Order is citation
// order, which is the closest thing to sequence available without asking the
// model to declare one — and asking would put the ordering back in
// model-authored text, which is the thing this exists to stop relying on.
const recordedCalls = computed<RecordedCall[]>(() => {
  const seen = new Set<string>()
  const out: RecordedCall[] = []
  for (const item of finding.value?.evidence ?? []) {
    if (!item.call) continue
    const key = JSON.stringify([item.call.method, item.call.path, item.call.status, item.call.authenticated])
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item.call)
  }
  return out
})

// Never prints a method or status the run did not record — an absent one is
// not a call to "" that returned 0.
//
// A method-less record is a page the browser had open, and it says so. Left as
// a bare path it sat in a list of requests looking like one with its verb
// missing, which is the reading a reader would reasonably reach for and the
// wrong one. "Page" occupies the same leading position as the method for that
// reason: the first token says what kind of interaction this was.
function recordedCallLabel(call: RecordedCall): string {
  const target = call.method === undefined ? `Page ${call.path}` : `${call.method} ${call.path}`
  return call.status === undefined ? target : `${target} → ${call.status}`
}

// The one part of the header set worth showing. Absent means the run did not
// record the auth mode, which is not the same as a call that carried no
// session — so nothing is said rather than "anonymous" being implied.
function authNote(call: RecordedCall): string {
  if (call.authenticated === undefined) return ''
  return call.authenticated ? 'signed in' : 'signed out'
}

const { copy: copyCalls, justCopied: copiedCalls } = useCopyToClipboard()

async function copyRecordedCalls() {
  const calls = recordedCalls.value
  if (calls.length === 0) return
  const lines = calls.map((call) => {
    const note = authNote(call)
    return note === '' ? recordedCallLabel(call) : `${recordedCallLabel(call)}  (${note})`
  })
  if (await copyCalls(lines.join('\n'))) {
    showCopiedToast()
  }
}

// --- Opening a cited artifact ------------------------------------------------
// Once the runner has reconciled a cited ref (`captured === true`), that ref is
// not a filename the model made up — it is the id of an artifact the runner
// recorded itself at the tool boundary, content-addressed and redacted
// (runner/src/evidence/recorder.ts). So it can be opened, and this is where a
// reader most wants to: the claim and its proof on one screen.
//
// It is opened through GET /runs/{runId}/evidence/{id} — the control plane's
// own store, tenant-scoped by the owning run — never by dereferencing `ref`.
// That distinction is the whole point of the note beside the ref above: the
// string is never treated as an address, only as a lookup key into bytes we
// stored.
//
// The run has to come from navigation. Findings are project-scoped and
// deduplicated across runs (db.Finding is keyed by fingerprint, and carries
// first_seen_at/last_seen_at rather than a run id), so there is no run on the
// finding to read and none may be guessed. Reached from a run's findings list,
// there is one; reached from a bookmark, there is not — and then the honest
// thing is to say the artifact has no address here, not to render a control
// that cannot work.
interface EvidenceArtifact {
  /** Text artifacts. Absent for a binary one — see `body_base64`. */
  body?: string
  /**
   * Binary artifacts, today a screenshot. Separate from `body` because Go's
   * JSON encoder replaces invalid UTF-8 with U+FFFD, so a PNG in a string
   * field would arrive corrupt and silently disagree with the digest beside
   * it (backend/internal/routes/evidence.go).
   */
  body_base64?: string
  content_type?: string
  sha256?: string
  size_bytes?: number
}

const openEvidenceIndex = ref<number | null>(null)
const openEvidence = ref<EvidenceArtifact | null>(null)
const openEvidenceError = ref('')

function closeEvidence() {
  openEvidenceIndex.value = null
  openEvidence.value = null
  openEvidenceError.value = ''
}

// Its own watcher rather than a line inside load(): this state is declared
// below load()'s only caller, so calling it from there reads it before it
// exists. Routing between two findings without remounting must not leave one
// finding's artifact open under the other's evidence list.
watch(findingId, closeEvidence)

// `captured` and `retrievable` answer different questions and can disagree.
// The runner writes `captured` at hand-off: the cited ref names an artifact
// its recorder holds. Storing those bytes happens afterwards, in the control
// plane, and is allowed to fail without failing the run — no bucket
// configured, a digest that does not match, an object store that errors. So
// "captured" alone was never a promise that anything could be opened, and
// offering the button on the strength of it produced a 404 for a reader the
// badge had just told the evidence existed.
//
// `retrievable === false` is not a defect in the finding. The claim was
// evidenced; the exhibit was lost on the way to the shelf. That is a
// materially different thing to tell a reader than "this cites evidence that
// was never captured", and the two must not collapse into one message.
function canOpenEvidence(item: ServedEvidenceItem): boolean {
  return item.captured === true && item.retrievable !== false && runIdFromQuery.value !== null
}

// Captured, addressable from here, and known not to be there. Distinct from
// `retrievable === undefined`, which only means nobody asked.
function isKnownMissing(item: ServedEvidenceItem): boolean {
  return item.captured === true && item.retrievable === false
}

async function toggleEvidence(index: number, item: EvidenceItem) {
  if (openEvidenceIndex.value === index) {
    closeEvidence()
    return
  }
  const runId = runIdFromQuery.value
  if (!runId) return

  closeEvidence()
  openEvidenceIndex.value = index
  try {
    const artifact = await api.get<EvidenceArtifact>(
      `/runs/${encodeURIComponent(runId)}/evidence/${encodeURIComponent(item.ref)}`,
    )
    // A second click, or a different finding, may have landed while this was
    // in flight. Dropping a late reply keeps the open panel and its bytes
    // from ever belonging to different items.
    if (openEvidenceIndex.value !== index) return
    openEvidence.value = artifact
  } catch (error) {
    if (openEvidenceIndex.value !== index) return
    openEvidenceError.value =
      error instanceof ApiError
        ? // 404 is a specific, actionable fact here, not a generic failure.
          // The same defect reported by several runs is one finding, and the
          // run this page was opened from need not be the run that captured
          // the artifact — saying "could not be loaded" would hide a
          // difference the reader can act on.
          error.status === 404
          ? 'This run stored no artifact under that id. The same finding can be reported by more than one run, and a different one captured this — open the finding from that run to read the bytes.'
          : error.message
        : 'This artifact could not be loaded. Check your connection and try again.'
  }
}

/**
 * A `data:` URL for an image artifact, or null when the open artifact is text.
 *
 * Built from `body_base64` — bytes the control plane served us — and never
 * from anything the model wrote. That distinction is the same one the note
 * beside `ref` exists for: a model-authored string is never treated as an
 * address, and this is not one. The CSP allows `data:` under `img-src`
 * (infra/production/frontend.tf), so no exception is being made for it.
 *
 * The content type is checked rather than assumed. The stored type came from
 * the target under test, so `image/` is required explicitly instead of
 * letting any base64 body become an `<img src>`.
 */
const openEvidenceImage = computed(() => {
  const artifact = openEvidence.value
  if (!artifact?.body_base64) return null
  const type = artifact.content_type ?? ''
  if (!type.startsWith('image/')) return null
  return `data:${type};base64,${artifact.body_base64}`
})

function formatBytes(size: number | undefined): string {
  if (typeof size !== 'number') return ''
  if (size < 1024) return `${size} B`
  return `${(size / 1024).toFixed(1)} KB`
}

// --- Screenshots, shown rather than named ------------------------------------
//
// A finding's evidence rendered as `evidence/screenshot-04.png` behind an
// "Open artifact" button, and a reader checking whether a bug is real had to
// click each one to find out what it showed. The whole value of a screenshot
// is being looked at, so the ones this finding cites are fetched and shown
// with the claim rather than beside a control that promises them.
//
// Only `kind === 'screenshot'` is fetched eagerly. That is the one kind we
// know is an image from the list metadata alone, and pulling a multi-megabyte
// HAR into the page on load to discover it is not one would be a poor trade.
// Everything else keeps the deliberate open-on-click it has today.
const inlineImages = ref<Record<string, string>>({})

async function loadInlineScreenshots() {
  inlineImages.value = {}
  const runId = runIdFromQuery.value
  const items = finding.value?.evidence ?? []
  if (!runId) return

  await Promise.allSettled(
    items
      .filter((item) => item.kind === 'screenshot' && canOpenEvidence(item))
      .map(async (item) => {
        const artifact = await api.get<EvidenceArtifact>(
          `/runs/${encodeURIComponent(runId)}/evidence/${encodeURIComponent(item.ref)}`,
        )
        const type = artifact.content_type ?? ''
        // Re-checked rather than trusted from `kind`: the kind is a
        // model-authored field, and an <img src> is not something to build
        // on a model's say-so. The bytes and their type both come from the
        // control plane.
        if (!artifact.body_base64 || !type.startsWith('image/')) return
        inlineImages.value = {
          ...inlineImages.value,
          [item.ref]: `data:${type};base64,${artifact.body_base64}`,
        }
      }),
  )
}

// Chained off the finding rather than called inside load(), so a finding that
// fails to load never leaves the previous finding's screenshots on screen.
watch(finding, () => void loadInlineScreenshots())
// --- markdown brief ---------------------------------------------------------
//
// One finding, in the form a reader hands to whoever is going to fix it: the
// same section shape the findings-list brief uses, so a finding reads
// identically whether it arrived on its own or inside a set.
function buildBrief() {
  const current = finding.value
  if (!current) return null
  return buildFindingBrief({
    finding: current,
    findingId: current.id,
    runId: runIdFromQuery.value || undefined,
    sourceUrl: typeof window === 'undefined' ? undefined : window.location.href,
  })
}

function briefFilename() {
  // Named after the finding, not the id: a directory of downloads where every
  // file is called `finding-a3f9c1.md` is a directory nobody can read.
  const current = finding.value
  return `finding-${filenameSlug(current?.title ?? '', 'untitled')}-${briefFilenameStamp()}`
}
</script>

<template>
  <section class="finding-detail">
    <!-- Two exits, not one. A reader who arrived from the report's capability
         table wants the report back; a reader who arrived from the fix list
         wants the list. Guessing which produced a wrong answer about half the
         time, so both are offered. -->
    <nav class="finding-detail__nav" aria-label="Return to">
      <button type="button" class="finding-detail__back" @click="goBack">
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path
            d="M10 2 4 8l6 6"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        Back to findings
      </button>
      <RouterLink v-if="reportLink" class="finding-detail__back" :to="reportLink">
        Back to the report
      </RouterLink>
    </nav>

    <!-- Prev / next through the list this page was opened from, with the
         position so a reader knows how much is left. Rendered only when we
         actually have that list: a bookmark has no sequence, and a dead
         "Finding 0 of 0" is worse than no control at all. -->
    <nav v-if="position !== null && siblings.length > 1" class="finding-detail__pager" aria-label="Findings">
      <button
        type="button"
        class="finding-detail__pager-step"
        :disabled="!prevSibling"
        @click="goToSibling(prevSibling)"
      >
        ← Previous
      </button>
      <span class="finding-detail__position" role="status">
        Finding {{ position }} of {{ siblings.length }}
      </span>
      <button
        type="button"
        class="finding-detail__pager-step"
        :disabled="!nextSibling"
        @click="goToSibling(nextSibling)"
      >
        Next →
      </button>
      <KeyboardHint :keys="['j', 'k']">to move</KeyboardHint>
    </nav>

    <div v-if="status === 'loading'" class="finding-detail__loading">
      <LoadingSkeleton variant="text" width="60%" />
      <LoadingSkeleton variant="card" />
      <LoadingSkeleton variant="card" />
    </div>

    <ErrorBanner
      v-else-if="status === 'error'"
      title="Finding failed to load"
      :description="errorMessage"
      :retry-label="errorRetryLabel"
      @retry="load"
    />

    <template v-else-if="finding">
      <header class="finding-detail__header">
        <div class="finding-detail__header-row">
          <h1 class="finding-detail__title">{{ finding.title }}</h1>
          <BriefDownloadButton :build="buildBrief" :filename="briefFilename" />
        </div>
        <div class="finding-detail__meta">
          <SeverityBadge :severity="finding.severity" />
          <span class="finding-detail__dimension">{{ dimensionLabel(finding.dimension) }}</span>
          <RouterLink v-if="capabilityLink" class="finding-detail__capability" :to="capabilityLink">
            <code>{{ finding.capability_key }}</code>
          </RouterLink>
          <code v-else class="finding-detail__capability finding-detail__capability--plain">{{
            finding.capability_key
          }}</code>
        </div>
      </header>

      <!-- FR-3.3 — an unreproducible observation is never presented as a bug;
           it gets its own visually distinct section with the disclosure
           front and center, before any of the usual bug scaffolding. -->
      <section
        v-if="isUnconfirmed"
        class="finding-detail__unconfirmed"
        aria-labelledby="finding-detail-unconfirmed-title"
      >
        <h2 id="finding-detail-unconfirmed-title" class="finding-detail__unconfirmed-title">
          Not classified as a bug
        </h2>
        <InlineNotice tone="neutral">
          FR-3.3 — this is a suspected issue that could not be reproduced. Unreproducible observations are
          excluded from scoring and are never counted as a bug; they're kept visible so a human can
          investigate further.
        </InlineNotice>
        <div class="finding-detail__field">
          <h3 class="finding-detail__field-label">What was observed</h3>
          <p class="finding-detail__text">{{ finding.observed_behavior }}</p>
        </div>
        <div class="finding-detail__field">
          <h3 class="finding-detail__field-label">Expected behavior</h3>
          <p class="finding-detail__text">{{ finding.expected_behavior }}</p>
        </div>
      </section>

      <template v-else>
        <div class="finding-detail__field">
          <h3 class="finding-detail__field-label">User impact</h3>
          <p class="finding-detail__text">{{ finding.user_impact }}</p>
        </div>

        <div class="finding-detail__grid">
          <div class="finding-detail__field">
            <h3 class="finding-detail__field-label">Expected behavior</h3>
            <p class="finding-detail__text">{{ finding.expected_behavior }}</p>
          </div>
          <div class="finding-detail__field">
            <h3 class="finding-detail__field-label">Observed behavior</h3>
            <p class="finding-detail__text">{{ finding.observed_behavior }}</p>
          </div>
        </div>

        <div class="finding-detail__field">
          <div class="finding-detail__field-head">
            <h3 class="finding-detail__field-label">Reproduction steps</h3>
            <!-- The steps are the one thing on this page a reader takes
                 elsewhere: they get pasted into a terminal, a ticket, or a
                 message to whoever owns the code. Until now the only copy
                 control on the screen sat beside the recommendation's file
                 path — a short string anyone would retype — while the
                 multi-line commands nobody would retype had none. Copies all
                 of them at once, numbered, because a step at a time is the
                 tedium the button exists to remove. -->
            <button
              v-if="hasReproductionSteps"
              type="button"
              class="finding-detail__copy-steps"
              @click="copyReproductionSteps"
            >
              {{ copiedSteps ? 'Copied' : 'Copy steps' }}
            </button>
          </div>
          <ol v-if="hasReproductionSteps" class="finding-detail__steps">
            <li v-for="(step, index) in finding.reproduction_steps" :key="index">{{ step }}</li>
          </ol>
          <p v-else class="finding-detail__text finding-detail__text--muted">
            No reproduction steps were recorded for this finding.
          </p>
        </div>

        <!-- The record the steps above can be checked against. Deliberately
             its own field rather than a decoration on the steps: they are two
             different kinds of statement, and merging them would let the
             stronger one lend its authority to the weaker. The steps are what
             the run says it did; these are what it was observed doing. -->
        <div v-if="recordedCalls.length > 0" class="finding-detail__field">
          <div class="finding-detail__field-head">
            <h3 class="finding-detail__field-label">What the run actually sent</h3>
            <button type="button" class="finding-detail__copy-steps" @click="copyRecordedCalls">
              {{ copiedCalls ? 'Copied' : 'Copy calls' }}
            </button>
          </div>
          <p class="finding-detail__text finding-detail__text--muted">
            Recorded by the platform as each call was made, not written by the run. The steps above are the
            run's own account; these are the calls behind the evidence this finding cites.
          </p>
          <ul class="finding-detail__calls">
            <li v-for="(call, index) in recordedCalls" :key="index" class="finding-detail__call">
              <code class="finding-detail__call-target">{{ recordedCallLabel(call) }}</code>
              <span v-if="authNote(call) !== ''" class="finding-detail__call-auth">{{ authNote(call) }}</span>
            </li>
          </ul>
        </div>
      </template>

      <!-- AC1 — evidence is schema-required (minItems 1) on every finding;
           an empty array reaching this page is a payload defect, so it
           surfaces as an ErrorBanner rather than a silent empty section. -->
      <div class="finding-detail__field">
        <h3 class="finding-detail__field-label">Evidence</h3>
        <ErrorBanner
          v-if="finding.evidence.length === 0"
          title="No evidence attached"
          description="This finding has no evidence items. Every finding is required to carry at least one — this is a data problem, not an empty result."
        />
        <ul v-else class="finding-detail__evidence">
          <li v-for="(item, index) in finding.evidence" :key="index" class="finding-detail__evidence-item">
            <div class="finding-detail__evidence-head">
              <span class="finding-detail__evidence-kind">{{ EVIDENCE_LABEL[item.kind] }}</span>
              <span
                v-if="item.captured === false"
                class="finding-detail__evidence-state finding-detail__evidence-state--missing"
                >Not captured</span
              >
              <!-- Captured by the run, but the control plane holds no bytes
                   under that id. Worded as what it is — a storage outcome,
                   not a defect in the finding — and given the same weight as
                   "Not captured" because the practical result for a reader
                   is identical: there is nothing here to read. -->
              <span
                v-else-if="isKnownMissing(item)"
                class="finding-detail__evidence-state finding-detail__evidence-state--missing"
                >Captured, not stored</span
              >
              <span
                v-else-if="item.captured === true"
                class="finding-detail__evidence-state finding-detail__evidence-state--captured"
                >Captured</span
              >
            </div>

            <!-- `ref` is a string the model wrote, and the model reads an
                 untrusted repository. It is never rendered as a resource this
                 page loads: an <img src> here would let a finding make an
                 operator's authenticated browser issue an outbound request to
                 an attacker-chosen URL on page load — a beacon carrying IP,
                 user-agent and timing. The production CSP does not stop it
                 (img-src permits https:), so this render is the control.
                 Shown as inert text; opening anything is the reader's
                 deliberate act, below. -->
            <code class="finding-detail__evidence-ref">{{ item.ref }}</code>

            <!-- The screenshot itself, beside the claim it supports, rather
                 than behind a button that promises it. The src is a data: URL
                 built from bytes the control plane served — never from `ref`,
                 for the reason given directly above. -->
            <img
              v-if="inlineImages[item.ref]"
              class="finding-detail__evidence-inline-image"
              :src="inlineImages[item.ref]"
              :alt="item.caption || 'Screenshot captured while testing this capability'"
            />

            <p v-if="item.captured === false" class="finding-detail__evidence-note">
              This finding cites evidence the run did not capture, so there is nothing to open. Treat the
              claim as unverified.
            </p>

            <!-- Deliberately not the sentence above. The run did capture this
                 — the tester saw the bytes and reasoned from them — and then
                 storage dropped them. "Treat the claim as unverified" would
                 be the wrong instruction: what is missing is our copy of the
                 exhibit, not the observation behind it. -->
            <p v-else-if="isKnownMissing(item)" class="finding-detail__evidence-note">
              The run captured this artifact, but it was not stored, so it cannot be opened. The finding
              itself was made against the real response; only the saved copy is missing.
            </p>

            <!-- The deliberate act the note above defers to. Nothing is
                 requested until the reader asks for it, and what is requested
                 is the artifact the control plane stored for this run — the
                 ref is a key into our own store here, never a URL this page
                 dereferences. -->
            <template v-if="canOpenEvidence(item)">
              <button
                type="button"
                class="finding-detail__evidence-toggle"
                :aria-expanded="openEvidenceIndex === index"
                :aria-controls="`finding-evidence-body-${index}`"
                @click="toggleEvidence(index, item)"
              >
                {{ openEvidenceIndex === index ? 'Hide artifact' : 'Open artifact' }}
              </button>
              <div
                v-if="openEvidenceIndex === index"
                :id="`finding-evidence-body-${index}`"
                class="finding-detail__evidence-detail"
              >
                <p v-if="openEvidenceError" class="finding-detail__evidence-note">
                  {{ openEvidenceError }}
                </p>
                <template v-else-if="openEvidence">
                  <!-- The digest sits next to the bytes because it was
                       computed by the control plane over exactly what is
                       rendered below (internal/runs/evidence.go recomputes it
                       rather than trusting the hand-off), so a reader can
                       check the artifact instead of taking our word for it. -->
                  <p v-if="openEvidence.sha256" class="finding-detail__evidence-digest">
                    sha256 <code>{{ openEvidence.sha256 }}</code>
                    <span v-if="openEvidence.size_bytes">· {{ formatBytes(openEvidence.size_bytes) }}</span>
                  </p>
                  <!-- A screenshot is the one artifact whose whole value is
                       being looked at, so it is rendered rather than described.
                       The source is a data: URL built from bytes the control
                       plane served, never from `ref` — see openEvidenceImage.
                       The alt text carries the caption because a screenshot
                       with no accessible description is evidence only for
                       readers who can see it. -->
                  <img
                    v-if="openEvidenceImage"
                    class="finding-detail__evidence-image"
                    :src="openEvidenceImage"
                    :alt="item.caption || 'Screenshot captured while testing this capability'"
                  />
                  <!-- Rendered as text, never as markup. These bytes came from
                       the target under test. -->
                  <pre v-else class="finding-detail__evidence-body" tabindex="0">{{ openEvidence.body }}</pre>
                </template>
                <p v-else class="finding-detail__text finding-detail__text--muted">Loading artifact…</p>
              </div>
            </template>

            <!-- Captured, but this page was reached without the run that
                 captured it. Saying so beats a dead button: there may well be
                 bytes to read, just no address here to ask for them. It no
                 longer claims the artifact *is* retrievable, because without
                 a run nobody has checked — that is precisely the state
                 `retrievable` is left unset for.
                 isKnownMissing is excluded explicitly: it is handled above,
                 and reaching this branch would blame the missing run for an
                 absence that has nothing to do with it. -->
            <p
              v-else-if="item.captured === true && !isKnownMissing(item)"
              class="finding-detail__text finding-detail__text--muted"
            >
              This artifact was captured, but this page was opened without a run, so there is no address to
              fetch it from. Open the finding from its run's findings list to read the bytes.
            </p>

            <p v-if="item.caption" class="finding-detail__text finding-detail__text--muted">
              {{ item.caption }}
            </p>
          </li>
        </ul>
      </div>

      <!-- Cause sits between the evidence and the recommendation because that
           is its logical place: it is what turns "this is what happened" into
           "this is what to change", and a reader deciding whether to trust the
           recommendation needs to know which of the two kinds of claim it
           rests on. A conjecture is labelled as one rather than dropped — an
           inference from observed behaviour is often right and always worth
           reading, and the failure this block exists to prevent is a
           conjecture that arrives looking like a fact. -->
      <div v-if="finding.cause" class="finding-detail__field">
        <h3 class="finding-detail__field-label">Cause</h3>
        <p class="finding-detail__text">{{ finding.cause.statement }}</p>
        <p
          v-if="finding.cause.basis === 'conjecture'"
          class="finding-detail__text finding-detail__text--muted"
        >
          Inferred from the behaviour above. Nobody opened the source to check it, so treat this as a starting
          point for the fix rather than a description of the code.
        </p>
        <p v-else class="finding-detail__text finding-detail__text--muted">
          Read from the source. The excerpt is among the evidence above, cited as
          <code>{{ finding.cause.evidence_ref }}</code
          >.
        </p>
      </div>

      <div class="finding-detail__field">
        <h3 class="finding-detail__field-label">Recommendation</h3>
        <p class="finding-detail__text">{{ finding.recommendation.summary }}</p>
        <div class="finding-detail__recommendation-location">
          <span class="finding-detail__field-sublabel">Location</span>
          <!-- AC2 — monospace, copyable, Toast on copy. -->
          <CopyableCode
            :value="finding.recommendation.location"
            label="recommendation location"
            @copied="showCopiedToast"
          />
        </div>
        <p
          v-if="finding.recommendation.target_behavior"
          class="finding-detail__text finding-detail__text--muted"
        >
          Target behavior: {{ finding.recommendation.target_behavior }}
        </p>
      </div>
    </template>

    <div class="finding-detail__toast-host" role="presentation">
      <AppToast
        v-if="toastVisible"
        tone="success"
        title="Location copied"
        description="The recommendation location is on your clipboard."
        @dismiss="toastVisible = false"
      />
    </div>
  </section>
</template>

<style scoped>
.finding-detail {
  max-width: 42rem;
  margin: 0 auto;
  padding: var(--space-8) var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}

.finding-detail__back {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-1) var(--space-2);
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-text-muted);
  cursor: pointer;
}

.finding-detail__back:hover {
  color: var(--color-accent);
}

.finding-detail__back:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.finding-detail__back {
  text-decoration: none;
}

.finding-detail__nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

/* Wraps rather than compresses: at 360px the three controls plus the hint do
   not fit on one line, and a "Next →" clipped to "Next" is exactly the class
   of narrow-viewport loss this page has been bitten by before. */
.finding-detail__pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: var(--border-hairline);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
}

.finding-detail__pager-step {
  padding: var(--space-1) var(--space-3);
  background: var(--color-surface);
  border: var(--border-hairline-strong);
  border-radius: var(--radius-full);
  font-size: var(--text-sm);
  color: var(--color-text);
  cursor: pointer;
}

.finding-detail__pager-step:hover:not(:disabled) {
  background: var(--color-surface-sunken);
  color: var(--color-accent);
}

.finding-detail__pager-step:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.finding-detail__pager-step:disabled {
  opacity: 0.4;
  cursor: default;
}

.finding-detail__position {
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
  color: var(--color-text-muted);
}

.finding-detail__loading {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.finding-detail__header {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

/* The title takes the space and the control keeps its own: `min-width: 0` on
 * the heading is what lets a long finding statement wrap instead of pushing
 * the button off the row. */
.finding-detail__header-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-4);
}

.finding-detail__header-row > .finding-detail__title {
  flex: 1 1 20rem;
  min-width: 0;
}

.finding-detail__title {
  font-size: var(--text-xl);
  font-weight: var(--weight-bold);
  color: var(--color-text);
  overflow-wrap: anywhere;
}

.finding-detail__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
}

.finding-detail__dimension {
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
}

.finding-detail__capability {
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: var(--text-xs);
  color: var(--color-accent);
  text-decoration: none;
}

.finding-detail__capability:hover {
  text-decoration: underline;
}

.finding-detail__capability--plain {
  color: var(--color-text-muted);
}

.finding-detail__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}

.finding-detail__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
  gap: var(--space-4);
}

.finding-detail__field-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}

/* Quiet by default and only as loud as it needs to be on hover: this is a
   convenience beside the content, not a call to action competing with it. */
.finding-detail__copy-steps {
  padding: var(--space-1) var(--space-2);
  background: none;
  border: var(--border-hairline);
  border-radius: var(--radius-md);
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  cursor: pointer;
}

.finding-detail__copy-steps:hover {
  color: var(--color-text);
  background: var(--color-surface-sunken);
}

.finding-detail__field-label {
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
}

.finding-detail__field-sublabel {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.finding-detail__text {
  font-size: var(--text-base);
  line-height: var(--leading-normal);
  color: var(--color-text);
  overflow-wrap: anywhere;
}

.finding-detail__text--muted {
  color: var(--color-text-muted);
  font-size: var(--text-sm);
}

.finding-detail__steps {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding-left: var(--space-5);
  font-size: var(--text-base);
  color: var(--color-text);
}

.finding-detail__steps li {
  overflow-wrap: anywhere;
}

/* Unnumbered, unlike the steps above. Citation order is the closest thing to
   sequence available, and numbering it would assert an order the run never
   recorded. */
.finding-detail__calls {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-2);
  list-style: none;
}

.finding-detail__call {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--space-2);
  min-width: 0;
}

.finding-detail__call-target {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--color-text);
  /* A long query string must wrap rather than push the page sideways. */
  overflow-wrap: anywhere;
}

.finding-detail__call-auth {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  white-space: nowrap;
}

.finding-detail__evidence {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  list-style: none;
}

.finding-detail__evidence-item {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  background: var(--color-surface);
  border: var(--border-hairline);
  border-radius: var(--radius-md);
  min-width: 0;
}

.finding-detail__evidence-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.finding-detail__evidence-kind {
  display: inline-flex;
  align-items: center;
  height: 1.25rem;
  padding: 0 var(--space-2);
  border-radius: var(--radius-full);
  background: var(--color-surface-sunken);
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
}

.finding-detail__evidence-ref {
  min-width: 0;
  overflow-wrap: anywhere;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--color-accent);
}

code.finding-detail__evidence-ref {
  color: var(--color-text);
}

.finding-detail__evidence-state {
  display: inline-flex;
  align-items: center;
  height: 1.25rem;
  padding: 0 var(--space-2);
  border-radius: var(--radius-full);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
}

.finding-detail__evidence-state--captured {
  background: var(--color-success-surface, var(--color-surface-sunken));
  color: var(--color-success, var(--color-text-muted));
}

.finding-detail__evidence-state--missing {
  background: var(--color-danger-surface, var(--color-surface-sunken));
  color: var(--color-danger, var(--color-text-muted));
}

.finding-detail__evidence-note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-danger, var(--color-text-muted));
}

.finding-detail__evidence-toggle {
  align-self: flex-start;
  padding: 0;
  background: none;
  border: 0;
  color: var(--color-accent);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  cursor: pointer;
}

.finding-detail__evidence-toggle:hover {
  text-decoration: underline;
}

.finding-detail__evidence-detail {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}

.finding-detail__evidence-digest {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.finding-detail__evidence-digest code {
  overflow-wrap: anywhere;
  font-family: var(--font-mono);
}

/* Scrolls itself rather than widening the page: a captured response body is
   arbitrary text from the target and has no width we control. */
/* A screenshot is 1280px wide and the column it lands in is not, so it scales
   to fit rather than forcing the page to scroll sideways. No max-height: a
   full-page capture is tall on purpose, and clipping it into a scroll box
   would repeat the mistake the report's own disclosure lists made — content
   present but invisible, with nothing saying so. The border matters because a
   screenshot of a white UI on a white surface has no edge, and the reader
   cannot tell where our page stops and the evidence begins. */
.finding-detail__evidence-image {
  display: block;
  width: 100%;
  height: auto;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
}

/* Capped rather than full-bleed: this one sits inside the evidence list
   alongside the ref and the notes, so an unbounded 2560px-tall screenshot
   would push everything else off the screen. Click-through to the full size
   is still the artifact toggle below it. */
.finding-detail__evidence-inline-image {
  display: block;
  width: 100%;
  max-height: 24rem;
  object-fit: contain;
  object-position: top left;
  margin: var(--space-2) 0;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
}

.finding-detail__evidence-body {
  max-height: 24rem;
  margin: 0;
  padding: var(--space-3);
  overflow: auto;
  background: var(--color-surface-sunken);
  border-radius: var(--radius-md);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.finding-detail__recommendation-location {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  align-items: flex-start;
}

.finding-detail__unconfirmed {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-5);
  border: 1px dashed var(--color-border-strong);
  border-radius: var(--radius-lg);
  background: var(--color-surface-sunken);
}

.finding-detail__unconfirmed-title {
  font-size: var(--text-lg);
  font-weight: var(--weight-bold);
  color: var(--color-text);
}

.finding-detail__toast-host {
  position: fixed;
  right: var(--space-4);
  bottom: var(--space-4);
  z-index: var(--z-toast);
  max-width: calc(100vw - var(--space-8));
}
</style>
