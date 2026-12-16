<script setup lang="ts">
/**
 * The report screen — the product's central artifact (PRD UX-2/UX-8): a
 * Product Score with Coverage % and the recall estimate inseparably
 * attached, plus everything needed to judge how much to trust it and drill
 * from it down to evidence.
 *
 * Drill chain (AC5): score (ScoreSurface) -> capability (the table below,
 * click a row) -> findings (FindingsListPage, filtered by capability_id) ->
 * evidence (FindingDetailPage) — each hop is one click at 1440px.
 *
 * Wire shape of GET /runs/{id}/report mirrors backend/internal/scoring's
 * Report/ScoreIntegrity/CapabilityReport/CoverageGap/DimensionRollup
 * structs (see backend/internal/scoring/types.go and its golden fixtures
 * under backend/internal/scoring/testdata). Hand-typed — see
 * docs/CONVENTIONS.md: generated types.gen.ts covers only the
 * runner-emitted schemas, not this REST resource.
 */
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api, ApiError, type Finding } from '../api'
import { retryLabelFor } from '../utils/apiError'
import { methodologySentence } from '../utils/briefs'
import AppBadge from '../components/AppBadge.vue'
import AppButton from '../components/AppButton.vue'
import AppCard from '../components/AppCard.vue'
import AppTable, { type TableColumn } from '../components/AppTable.vue'
import BriefDownloadButton from '../components/BriefDownloadButton.vue'
import EmptyState from '../components/EmptyState.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import EvidenceLightbox from '../components/EvidenceLightbox.vue'
import InlineNotice from '../components/InlineNotice.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import MetricInfo from '../components/MetricInfo.vue'
import ReportRail, { type RailSection } from '../components/ReportRail.vue'
import ScoreSurface, { type Grade, type ScoreInterval } from '../components/ScoreSurface.vue'
import ScoreWithheldNotice from '../components/ScoreWithheldNotice.vue'
import SelectField, { type SelectOption } from '../components/SelectField.vue'
import SeverityBadge from '../components/SeverityBadge.vue'
import TextField from '../components/TextField.vue'
import { briefFilenameStamp } from '../utils/brief'
import { buildRunBrief } from '../utils/briefs'
import { DIMENSION_ORDER, dimensionLabel } from '../utils/dimensions'
import { downloadTextFile, filenameSlug } from '../utils/download'
import { isValidRunMode, scoreIsWithheld } from '../utils/runMode'

type Dimension = Finding['dimension']
type Criticality = 'critical' | 'high' | 'medium' | 'low'
type CapabilityStatus = 'tested' | 'partial' | 'blocked' | 'unreached' | 'excluded'
type Provenance = 'auto' | 'user_added' | 'user_edited' | 'user_removed'
type BudgetStatus = 'unset' | 'ok' | 'degraded'

interface DimensionScoreDto {
  dimension: Dimension
  score: number
  // `not_applicable` is unscored like `blocked` and means the opposite thing:
  // the dimension cannot exist for this capability's surface, so nothing was
  // missed. A branch that treats the two alike turns "there is no screenshot
  // of an HTTP endpoint" into a coverage gap — see the Go side's
  // internal/scoring/applicability.go.
  confidence: 'tested' | 'partial' | 'inferred' | 'blocked' | 'not_applicable'
  effective_weight: number
  blocked_reason?: string
  rationale?: string
  finding_count: number
  // Optional, and left optional on purpose: an explicit 0 ("attempted, ran
  // nothing") and an absent field ("the runner never said") are different
  // facts, and the backend omits rather than defaults the second one.
  scenarios_run?: number
}

interface CapabilityReportDto {
  capability_key: string
  name: string
  criticality: Criticality
  status: CapabilityStatus
  score?: number
  grade?: Grade
  dimensions: DimensionScoreDto[]
}

interface CoverageGapDto {
  capability_key: string
  name: string
  criticality: Criticality
  status: 'blocked' | 'unreached' | 'excluded'
  reason: string
}

interface DimensionRollupDto {
  dimension: Dimension
  score: number
  grade: Grade
  sample_size: number
}

/** Mirrors backend/internal/scoring/types.go's DimensionWeight. Always all
 *  seven dimensions, in canonical D1-D7 order — which is what lets this page
 *  render a dimension the run never scored, since `dimension_rollups` omits
 *  those entirely. */
interface DimensionWeightDto {
  dimension: Dimension
  weight: number
}

interface CapabilityEditDto {
  capability_key: string
  provenance: Provenance
  actor: string
}

interface CapabilityEditCountsDto {
  added: number
  edited: number
  removed: number
  detail: CapabilityEditDto[]
}

interface BudgetOutcomeDto {
  max_usd: number
  spent_usd: number
  status: BudgetStatus
}

interface ScoreIntegrityDto {
  coverage_percent: number
  recall_estimate_percent: number
  recall_floor_percent: number
  low_confidence_map: boolean
  comprehension_misses: string[]
  coverage_gaps: CoverageGapDto[]
  capability_edits: CapabilityEditCountsDto
  skills_bundle_version: string
  scoring_strategy_id: string
  runner_version: string
  model_version: string
  // Mirrors backend/internal/scoring/types.go's ScoreIntegrity.RunMode
  // (models.RunMode, wire values "live"/"replay") — FR-6.6's disclosure of
  // whether this run actually dispatched a live model call or replayed a
  // recorded fixture. Typed as a plain string (not a 'live' | 'replay'
  // union), the same loose convention this DTO already uses for
  // scoring_strategy_id/skills_bundle_version, so an unexpected value from
  // a partial/malformed payload degrades through hasValidRunMode below
  // rather than failing to type-check.
  run_mode: string
  budget: BudgetOutcomeDto
  // What the run was actually configured to do. Optional on the wire: a run
  // completed before the runner began stamping it has no record, which is a
  // real state ("not recorded") and must not render as zeroes.
  effective_config?: EffectiveConfigDto
}

/** Mirrors backend/internal/scoring/types.go's EffectiveConfig. */
interface EffectiveConfigDto {
  scope_preset?: string
  max_budget_usd?: number
  max_turns?: number
  timebox_minutes?: number
  capabilities_mapped: number
  capabilities_selected: number
  capabilities_out_of_scope: number
  selected_criticality?: string
}

/** Mirrors backend/internal/scoring/methodology.go's Methodology and its
 *  nested types — FR-6.5. The backend's Methodology.MarshalJSON refuses to
 *  serialise a Report whose methodology does not account for all seven
 *  dimensions, so any payload that reaches this page carries a complete one;
 *  what this page must handle is the older payload that carries none at all,
 *  and it says so rather than rendering silence (see ReportResponse below). */
interface MethodologyDimensionDto {
  dimension: Dimension
  label: string
  weight_percent: number
  sample_size: number
}

interface MeasurementBasisDto {
  percent: number
  numerator: number
  denominator: number
  numerator_label: string
  denominator_label: string
}

interface FindingProvenanceDto {
  source: string
  basis: 'reproduced' | 'simulated' | 'analysis' | 'unconfirmed'
  count: number
  scored_into: boolean
}

interface LimitationDto {
  id: string
  title: string
  detail: string
}

interface MethodologyDto {
  dimensions_evaluated: MethodologyDimensionDto[]
  dimensions_not_evaluated: MethodologyDimensionDto[]
  // The third answer. A dimension that cannot exist for any capability in
  // scope is not one this run failed to deliver, and counting it as such told
  // a reader that 35% of an all-API product's grade went unmeasured when only
  // 10% ever could have been. Optional because a report generated before the
  // field existed has no key for it — and absent must mean "this report does
  // not distinguish", never "there were none".
  dimensions_not_applicable?: MethodologyDimensionDto[]
  unevaluated_weight_percent: number
  not_applicable_weight_percent?: number
  coverage: MeasurementBasisDto
  recall: MeasurementBasisDto
  finding_provenance: FindingProvenanceDto[]
  limitations: LimitationDto[]
}

interface ReportResponse {
  scoring_strategy: string
  // Nullable since ADR 0030: a run that scored no capability has no score,
  // and publishing the 0.0 zero value graded a product F for a run that never
  // reached it. `score_withheld_reason` says which case applies.
  product_score: number | null
  product_grade: Grade
  // PRD §6.3 — see ScoreSurface.vue's ScoreInterval. Optional on the wire
  // (omitted when no interval is owed), normalised to null at the call site.
  product_score_interval?: ScoreInterval
  score_withheld_reason?: string
  // Present only on a run that has been disowned as a measurement of the
  // product — the apparatus failed, not the target. The score is already
  // withheld by the backend when this is set, so the page needs this only to
  // say *why* it was withheld in the reader's terms rather than leaving them
  // to infer a measurement failure. See ADR 0047.
  voided?: { at: string; reason: string }
  coverage_percent: number
  recall_estimate_percent: number
  recall_floor_percent: number
  is_baseline: boolean
  capabilities: CapabilityReportDto[]
  coverage_gaps: CoverageGapDto[]
  dimension_rollups: DimensionRollupDto[]
  // Optional only for defensiveness against a partial payload; the backend
  // always sends all seven (scoring.Report.Weights).
  weights?: DimensionWeightDto[]
  weights_are_default?: boolean
  score_integrity: ScoreIntegrityDto
  // Optional only for defensiveness against a payload from an older backend;
  // every current Report carries it (see MethodologyDto above). The renderer
  // below states "not recorded" rather than rendering nothing when it is
  // absent — an old report that cannot disclose its limits must say that, not
  // look like a report that has none.
  methodology?: MethodologyDto
}

// Dimension labels and their canonical D1-D7 order now come from
// utils/dimensions.ts, shared with FindingDetailPage and FindingsListPage —
// this page used to say "Reliability & error handling (D2)" while the finding
// it drilled into said "Reliability" and the findings table printed the raw
// "reliability". One name per thing, code first: `D2 · Reliability & error
// handling`.

const GRADE_TONE: Record<Grade, 'pass' | 'warn' | 'fail'> = {
  A: 'pass',
  B: 'pass',
  C: 'warn',
  D: 'fail',
  F: 'fail',
}

const PROVENANCE_LABEL: Record<Provenance, string> = {
  auto: 'Auto',
  user_added: 'User added',
  user_edited: 'User edited',
  user_removed: 'User removed',
}

const BUDGET_LABEL: Record<BudgetStatus, string> = {
  unset: 'No ceiling configured',
  ok: 'Within budget',
  degraded: 'Budget degraded',
}

const BUDGET_TONE: Record<BudgetStatus, 'neutral' | 'pass' | 'warn'> = {
  unset: 'neutral',
  ok: 'pass',
  degraded: 'warn',
}

// score_integrity.run_mode (FR-6.6) — 'live' reads as a quiet, neutral
// badge (the expected case); 'replay' gets the design system's one sharp
// accent so a replayed report is distinguishable from a live one at a
// glance, not just readable on close inspection (see UI rules in
// docs/CONVENTIONS.md — "restrained neutral palette with one sharp
// accent"). An unrecognised/missing value (defensive only — the backend
// refuses to serialise a Report without a valid run_mode, see
// backend/internal/scoring/types.go ScoreIntegrity.MarshalJSON) falls back
// to an explicit "Unknown" neutral badge rather than a blank field.
const RUN_MODE_LABEL: Record<string, string> = { live: 'Live', replay: 'Replay' }
const RUN_MODE_TONE: Record<string, 'neutral' | 'accent'> = { live: 'neutral', replay: 'accent' }

// Status widened from 7rem because it can now carry a second line. The status
// badge says Tested or Partial; it does not say how much was done to earn
// either word, and after #174 — where a run that exercised nothing reported
// every dimension as tested — that is the question a reader arrives with.
// 8rem, not more: at --text-xs "12 scenarios" fits on one line and the
// "· inferred" suffix wraps under it, and every rem taken here comes out of
// the capability name beside it.
const CAPABILITY_COLUMNS: TableColumn[] = [
  { key: 'name', label: 'Capability' },
  { key: 'criticality', label: 'Criticality', width: '8rem' },
  { key: 'status', label: 'Status', width: '8rem' },
  { key: 'score', label: 'Score', width: '8rem', align: 'right' },
]

/**
 * How much a capability was actually exercised, from its dimension results.
 *
 * Two facts, both absent from the Status badge:
 *
 *  - `scenarios` — the total the runner reported across this capability's
 *    non-blocked dimensions. `null`, never 0, when no dimension reported one:
 *    "the runner did not say" and "the runner said zero" are different, and
 *    printing "0 scenarios" for the first invents a claim.
 *  - `inferred` — whether any dimension counted at reduced weight because
 *    nothing was captured to support it. This is what distinguishes a
 *    Partial that was partly blocked from a Partial that was reasoned.
 */
function capabilityDepth(row: CapabilityReportDto): { scenarios: number | null; inferred: boolean } {
  let scenarios: number | null = null
  let inferred = false
  for (const dimension of row.dimensions) {
    if (dimension.confidence === 'blocked' || dimension.confidence === 'not_applicable') continue
    if (dimension.confidence === 'inferred') inferred = true
    if (typeof dimension.scenarios_run === 'number') {
      scenarios = (scenarios ?? 0) + dimension.scenarios_run
    }
  }
  return { scenarios, inferred }
}

/**
 * The line under a capability's status badge — empty when there is nothing
 * row-specific to say.
 *
 * "Scenarios not reported" is a fact about the run, not about the row, and a
 * run that reports no counts reports none for every capability. Printing it on
 * each row turns a table of ten capabilities into ten copies of one sentence:
 * taller, no more informative, and it buries the rows that *do* carry a count
 * among the ones that do not. The sentence is stated once beneath the section
 * heading instead (`scenarioCountsUnreported`).
 */
function capabilityDepthLabel(row: CapabilityReportDto): string {
  const { scenarios, inferred } = capabilityDepth(row)
  const ran = scenarios === null ? '' : `${scenarios} ${scenarios === 1 ? 'scenario' : 'scenarios'}`
  if (!inferred) return ran
  return ran === '' ? 'Inferred' : `${ran} · inferred`
}

const SORT_OPTIONS: SelectOption[] = [
  { value: 'key', label: 'Capability key' },
  { value: 'criticality', label: 'Criticality' },
  { value: 'score', label: 'Score, high to low' },
]

const CRITICALITY_RANK: Record<Criticality, number> = { critical: 0, high: 1, medium: 2, low: 3 }

function capitalize(value: string): string {
  return value.length ? value.charAt(0).toUpperCase() + value.slice(1) : value
}

const route = useRoute()
const router = useRouter()

const runId = computed(() => String(route.params.runId ?? ''))

const status = ref<'loading' | 'error' | 'withheld' | 'ready'>('loading')
const errorMessage = ref('')
// undefined once the failure is a not-found — see utils/apiError.ts.
const errorRetryLabel = ref<string | undefined>('Retry')
const report = ref<ReportResponse | null>(null)

// A withheld assessment is a distinct state from a failed request, and
// collapsing the two was actively dishonest: a completed production run that
// mapped 67 capabilities and exercised none of them rendered as a red "Report
// failed to load" above a Retry button that could not ever succeed, with an
// internal string ("reports: BuildReport: ... : conflict") as its
// explanation. The run worked. The platform declined to score it, which is
// the behaviour this product exists to have — so it has to read as a
// decision, not a fault.
const withheldCapabilitiesMapped = ref<number | null>(null)
const withheldBlockedCode = ref<string | null>(null)
const withheldBlockedDetail = ref<string | null>(null)

interface WithheldDetails {
  reason?: unknown
  capabilities_mapped?: unknown
  blocked_reason_code?: unknown
  blocked_reason_detail?: unknown
}

function withheldReason(error: unknown): WithheldDetails | null {
  if (!(error instanceof ApiError) || error.code !== 'conflict') return null
  const details = error.details
  if (typeof details !== 'object' || details === null) return null
  const candidate = details as WithheldDetails
  return candidate.reason === 'no_tested_capability' ? candidate : null
}

// Why nothing was scored, in the reader's language. "No score" alone leaves
// two very different runs looking identical: one where our own production
// policy forbade testing (the operator can act on that — retarget at a
// non-production URL) and one where the testing phase crashed (we can). The
// codes come from the runner's blocked_reason prefix; an unrecognised one
// falls through to the operator-authored detail, and then to nothing rather
// than to a guess.
const WITHHELD_EXPLANATION: Record<string, string> = {
  production_policy:
    'This run targeted a production environment. The platform only performs non-destructive readiness and recall inspection against production, so no capability was exercised and there is nothing to score. Point the project at a non-production deployment to get a graded run.',
  budget:
    'The run budget was exhausted before any capability could be exercised, so there is nothing to score. Raising the run budget will let testing proceed.',
  testing_phase_failed:
    'The testing phase failed before it could exercise any capability, so there is nothing to score. This is a platform fault, not a result about your product.',
}

const withheldExplanation = computed(() => {
  const code = withheldBlockedCode.value
  if (code !== null && WITHHELD_EXPLANATION[code]) return WITHHELD_EXPLANATION[code]
  return withheldBlockedDetail.value
})

// --- Top finding (criterion: finding detail reachable in exactly one click
// from the score surface) ---------------------------------------------------
// GET /runs/{id}/findings is already severity-ordered (FindingsListPage's
// own doc comment — "severity-ordered (prioritized fix list, UX-7)"), so
// its first entry is the single most urgent finding for this run. This is
// a second, direct affordance alongside ScoreSurface's "Fix list" button
// (which still opens the full list — that hop is unchanged) — not a
// replacement for it, since "browse every finding" and "jump straight to
// the worst one" are different, both legitimate, actions.
interface IdentifiedFindingLite extends Finding {
  id: string
}
const topFinding = ref<IdentifiedFindingLite | null>(null)

// --- Captured evidence ------------------------------------------------------
// The artifacts the runner recorded at the tool boundary during this run
// (GET /runs/{id}/evidence — backend/internal/routes/evidence.go). This is
// the one place a reader can open the actual bytes a finding rests on, so
// the states are kept distinct: "captured nothing" and "we could not tell
// you what was captured" are different facts and must not render alike.
interface EvidenceListItem {
  evidence_id: string
  kind: string
  content_type: string
  captured_at: string
  caption?: string
  sha256?: string
  size_bytes?: number
}

const evidence = ref<EvidenceListItem[]>([])
const evidenceStatus = ref<'loading' | 'error' | 'ready'>('loading')
const openEvidenceId = ref<string | null>(null)
const openEvidenceBody = ref<string | null>(null)
/** A data: URL when the open artifact is an image, null when it is text. */
const openEvidenceImage = ref<string | null>(null)
const openEvidenceError = ref('')

const EVIDENCE_KIND_LABEL: Record<string, string> = {
  screenshot: 'Screenshot',
  api_response: 'API response',
  har: 'HTTP transcript',
  log: 'Log',
  test_output: 'Test output',
  doc: 'Document',
  trace: 'Trace',
  email: 'Email',
}

function evidenceKindLabel(kind: string): string {
  return EVIDENCE_KIND_LABEL[kind] ?? kind
}

function isImage(item: EvidenceListItem): boolean {
  return (item.content_type ?? '').startsWith('image/')
}

/**
 * What this run captured, counted by kind — the line that turns a list of
 * rows into a fact about the run. It is rendered above the list *and* used
 * to phrase the empty state, so "3 screenshots, 11 API responses" and "no
 * artifacts of any kind" come out of the same computation and cannot drift.
 */
const evidenceKindCounts = computed<{ kind: string; label: string; count: number }[]>(() => {
  const counts = new Map<string, number>()
  for (const item of evidence.value) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1)
  return [...counts.entries()]
    .map(([kind, count]) => ({ kind, label: evidenceKindLabel(kind), count }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind))
})

const imageEvidence = computed(() => evidence.value.filter(isImage))
const nonImageEvidence = computed(() => evidence.value.filter((item) => !isImage(item)))

// --- Screenshot thumbnails ---------------------------------------------------
//
// There is no thumbnail endpoint; the artifact store holds one copy of each
// screenshot at full size. So a strip of thumbnails costs one full fetch per
// screenshot, which is fine for the handful a run captures and would not be
// for a hundred. Hence the cap — and hence it is *disclosed* rather than
// silently applied, because a strip that quietly shows the first twelve of
// forty is the same class of lie as a report that omits the dimensions it
// did not measure.
const THUMBNAIL_LIMIT = 12

/** evidence_id -> data: URL. Also backs the lightbox, so opening a thumbnail
 *  that has already loaded costs nothing. */
const artifactImages = ref<Record<string, string>>({})
const thumbnailsLoading = ref(false)

const thumbnailItems = computed(() => imageEvidence.value.slice(0, THUMBNAIL_LIMIT))
const unthumbnailedCount = computed(() => Math.max(0, imageEvidence.value.length - THUMBNAIL_LIMIT))

/**
 * Fetches the bytes for one artifact and caches the data: URL.
 *
 * Same rule as everywhere else on this page: the URL is built from bytes the
 * control plane served and the content type it stored, never from a
 * model-authored string. The content type is re-checked here rather than
 * trusted from the list response, so a mislabelled row cannot turn an
 * arbitrary body into an <img src>.
 */
async function fetchArtifactImage(evidenceId: string): Promise<string | null> {
  const cached = artifactImages.value[evidenceId]
  if (cached) return cached
  const response = await api.get<{ body_base64?: string; content_type?: string }>(
    `/runs/${runId.value}/evidence/${encodeURIComponent(evidenceId)}`,
  )
  const type = response.content_type ?? ''
  if (!response.body_base64 || !type.startsWith('image/')) return null
  const url = `data:${type};base64,${response.body_base64}`
  artifactImages.value = { ...artifactImages.value, [evidenceId]: url }
  return url
}

async function loadThumbnails() {
  const items = thumbnailItems.value
  if (items.length === 0) return
  thumbnailsLoading.value = true
  // One failed screenshot must not take the strip down with it: each settles
  // on its own and a missing one simply renders as its caption.
  await Promise.allSettled(items.map((item) => fetchArtifactImage(item.evidence_id)))
  thumbnailsLoading.value = false
}

// --- Lightbox ----------------------------------------------------------------
const lightboxOpen = ref(false)
const lightboxIndex = ref(0)
const lightboxError = ref('')

const lightboxSrc = computed(() => {
  const item = imageEvidence.value[lightboxIndex.value]
  return item ? (artifactImages.value[item.evidence_id] ?? null) : null
})

async function ensureLightboxImage() {
  const item = imageEvidence.value[lightboxIndex.value]
  if (!item) return
  lightboxError.value = ''
  if (artifactImages.value[item.evidence_id]) return
  try {
    const url = await fetchArtifactImage(item.evidence_id)
    if (url === null) {
      lightboxError.value = 'This artifact is not an image, so there is nothing to display here.'
    }
  } catch (error) {
    lightboxError.value =
      error instanceof ApiError
        ? error.message
        : 'This screenshot could not be loaded. Check your connection and try again.'
  }
}

function openLightbox(index: number) {
  lightboxIndex.value = index
  lightboxOpen.value = true
  void ensureLightboxImage()
}

function setLightboxIndex(index: number) {
  lightboxIndex.value = index
  void ensureLightboxImage()
}

async function loadEvidence() {
  evidenceStatus.value = 'loading'
  evidence.value = []
  openEvidenceId.value = null
  lightboxOpen.value = false
  artifactImages.value = {}
  try {
    const response = await api.get<{ evidence: EvidenceListItem[] }>(`/runs/${runId.value}/evidence`)
    // A body without a well-formed list is a response we cannot read, which
    // is the same fact as a failed request: we do not know what this run
    // captured. Rendering it as "captured nothing" would state something
    // about the run on the strength of our own inability to parse a reply.
    if (!Array.isArray(response.evidence)) {
      evidenceStatus.value = 'error'
      return
    }
    evidence.value = response.evidence
    evidenceStatus.value = 'ready'
    // Best-effort and deliberately not awaited: the evidence list is
    // readable the moment it arrives, and the strip fills in behind it.
    void loadThumbnails()
  } catch {
    evidenceStatus.value = 'error'
  }
}

// Bodies are fetched one at a time, on open. The list endpoint deliberately
// carries metadata only, so a run with many artifacts does not ship every
// captured response just to render a row of captions.
async function toggleEvidence(evidenceId: string) {
  if (openEvidenceId.value === evidenceId) {
    openEvidenceId.value = null
    return
  }
  openEvidenceId.value = evidenceId
  openEvidenceBody.value = null
  openEvidenceImage.value = null
  openEvidenceError.value = ''
  try {
    const response = await api.get<{
      body?: string
      // Binary artifacts arrive base64-encoded under their own key: a PNG in
      // a JSON string field would come back with its invalid UTF-8 replaced
      // and no longer match the digest shown beside it. See
      // backend/internal/routes/evidence.go.
      body_base64?: string
      content_type?: string
    }>(`/runs/${runId.value}/evidence/${encodeURIComponent(evidenceId)}`)
    if (openEvidenceId.value !== evidenceId) return
    // A screenshot is rendered, not transcribed. The data: URL is built from
    // bytes the control plane served and the content type it stored — never
    // from a model-authored string, which is never treated as an address
    // anywhere in this app.
    if (response.body_base64 && (response.content_type ?? '').startsWith('image/')) {
      openEvidenceImage.value = `data:${response.content_type ?? ''};base64,${response.body_base64}`
    } else {
      openEvidenceBody.value = response.body ?? ''
    }
  } catch (error) {
    if (openEvidenceId.value !== evidenceId) return
    openEvidenceError.value =
      error instanceof ApiError
        ? error.message
        : 'This artifact could not be loaded. Check your connection and try again.'
  }
}

function formatBytes(size: number | undefined): string {
  if (typeof size !== 'number') return ''
  if (size < 1024) return `${size} B`
  return `${(size / 1024).toFixed(1)} KB`
}

async function loadTopFinding() {
  topFinding.value = null
  try {
    const response = await api.get<{ findings: IdentifiedFindingLite[] }>(`/runs/${runId.value}/findings`)
    topFinding.value = response.findings[0] ?? null
  } catch {
    // Best-effort — the score surface and its "Fix list" button still work
    // with no top-finding link if this fails.
  }
}

async function load() {
  status.value = 'loading'
  errorMessage.value = ''
  try {
    report.value = await api.get<ReportResponse>(`/runs/${runId.value}/report`)
    status.value = 'ready'
    void loadTopFinding()
    void loadEvidence()
  } catch (error) {
    const withheld = withheldReason(error)
    if (withheld) {
      const mapped = withheld.capabilities_mapped
      withheldCapabilitiesMapped.value = typeof mapped === 'number' ? mapped : null
      withheldBlockedCode.value =
        typeof withheld.blocked_reason_code === 'string' ? withheld.blocked_reason_code : null
      withheldBlockedDetail.value =
        typeof withheld.blocked_reason_detail === 'string' ? withheld.blocked_reason_detail : null
      status.value = 'withheld'
      return
    }
    errorMessage.value =
      error instanceof ApiError
        ? error.message
        : 'This report could not be loaded. Check your connection and try again.'
    errorRetryLabel.value = retryLabelFor(error)
    status.value = 'error'
  }
}

watch(runId, load, { immediate: true })

function openFindings() {
  void router.push({ name: 'findings-list', params: { runId: runId.value } })
}

function openTopFinding() {
  if (!topFinding.value) return
  void router.push({
    name: 'finding-detail',
    params: { findingId: topFinding.value.id },
    query: { run_id: runId.value },
  })
}

/**
 * This run's findings, filtered to one capability.
 *
 * Shared by the activatable table row and by the capability-name link inside
 * it, so the two can never point at different places.
 */
function capabilityFindingsTarget(capability: CapabilityReportDto) {
  return {
    name: 'findings-list',
    params: { runId: runId.value },
    query: { capability_id: capability.capability_key },
  }
}

function openCapabilityFindings(capability: CapabilityReportDto) {
  void router.push(capabilityFindingsTarget(capability))
}

// UX-3 — a D1/D2 dimension rollup card is a drill-down entry point too,
// same shape as the capability table's row -> findings hop above: click a
// dimension, land on this run's findings pre-filtered to it via
// FindingsListPage's existing ?dimension= query (FindingsListPage.vue's
// `dimension` computed reads route.query.dimension directly, so no change
// was needed there).
function openDimensionFindings(rollup: DimensionRollupDto) {
  void router.push({
    name: 'findings-list',
    params: { runId: runId.value },
    query: { dimension: rollup.dimension },
  })
}

// --- Fix list count (ScoreSurface's optional findingsCount) ---------------
// Summed from every non-blocked, non-excluded capability's per-dimension
// finding_count — the same findings the severity-ordered fix list (this
// run's GET /runs/{id}/findings) shows, never counting a blocked/excluded
// capability's findings toward it (CONVENTIONS.md invariant 6).
const scoredFindingsCount = computed<number | undefined>(() => {
  if (!report.value) return undefined
  return (report.value.capabilities ?? [])
    .filter((c) => c.status === 'tested' || c.status === 'partial')
    .reduce((sum, c) => sum + (c.dimensions ?? []).reduce((dsum, d) => dsum + (d.finding_count ?? 0), 0), 0)
})

// --- Dimension breakdown (all seven — PRD §6.5) -----------------------------
//
// This section used to render only the dimensions that had a rollup, and
// then filtered even those down to functional and reliability. Both halves
// of that were wrong in the same direction.
//
// `dimension_rollups` omits any dimension no capability scored, so a run
// that measured nothing on security produced a page with no security on it.
// Absence rendered as completeness: a report showing "Functional A,
// Reliability A" reads as an assessment that looked at the product and
// found it good, when in fact those two dimensions carry 40% of the
// weighting profile and the other 60% — usability, documentation, visual,
// performance and *security* — was never examined. Nothing on the page said
// so. For a product being sold an assessment, silently omitting the security
// row is the single most misleading thing this page could do.
//
// `weights` is always all seven in canonical order, so joining the two gives
// every dimension a row: the ones with samples show their grade, the ones
// without say "Not measured" and carry the weight they would have had. The
// weight is the point — it turns "we didn't look at this" into "we didn't
// look at 15% of what this score claims to measure".
interface DimensionBreakdownRow {
  dimension: Dimension
  label: string
  weight: number | null
  rollup: DimensionRollupDto | null
}

const dimensionBreakdown = computed<DimensionBreakdownRow[]>(() => {
  const rollups = new Map((report.value?.dimension_rollups ?? []).map((r) => [r.dimension, r]))
  const weights = report.value?.weights
  const ordered: { dimension: Dimension; weight: number | null }[] =
    weights && weights.length > 0
      ? weights.map((w) => ({ dimension: w.dimension, weight: w.weight }))
      : DIMENSION_ORDER.map((dimension) => ({ dimension, weight: null }))

  return ordered.map(({ dimension, weight }) => ({
    dimension,
    label: dimensionLabel(dimension),
    weight,
    rollup: rollups.get(dimension) ?? null,
  }))
})

const measuredDimensionCount = computed(
  () => dimensionBreakdown.value.filter((row) => row.rollup !== null).length,
)

/** The share of the weighting profile that no capability actually scored —
 *  the honest headline for this section. */
const unmeasuredWeightPercent = computed(() => {
  const rows = dimensionBreakdown.value.filter((row) => row.rollup === null && row.weight !== null)
  if (rows.length === 0) return null
  return Math.round(rows.reduce((sum, row) => sum + (row.weight ?? 0), 0) * 100)
})

// --- Drillable capability table --------------------------------------------
// Blocked and excluded capabilities never appear here or in any count on
// this table — they're reported once, under "Coverage gaps" below
// (CONVENTIONS.md invariant 6, AC4).
const passingCapabilities = computed(() =>
  (report.value?.capabilities ?? []).filter((c) => c.status === 'tested' || c.status === 'partial'),
)

// Said once under the heading rather than once per row — see
// capabilityDepthLabel. True only when there are scored capabilities and not
// one of them carries a count, which is the case where the absence is a fact
// about the run rather than about any particular capability.
const scenarioCountsUnreported = computed(
  () =>
    passingCapabilities.value.length > 0 &&
    passingCapabilities.value.every((c) => capabilityDepth(c).scenarios === null),
)

const capabilitySearch = ref('')
const sortBy = ref<'key' | 'criticality' | 'score'>('key')

const filteredCapabilities = computed(() => {
  const query = capabilitySearch.value.trim().toLowerCase()
  const base = query
    ? passingCapabilities.value.filter(
        (c) => c.name.toLowerCase().includes(query) || c.capability_key.toLowerCase().includes(query),
      )
    : passingCapabilities.value

  const sorted = [...base]
  if (sortBy.value === 'criticality') {
    sorted.sort((a, b) => CRITICALITY_RANK[a.criticality] - CRITICALITY_RANK[b.criticality])
  } else if (sortBy.value === 'score') {
    sorted.sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
  }
  // 'key' keeps the backend's deterministic capability_key order as-is.
  return sorted
})

function clearCapabilityFilter() {
  capabilitySearch.value = ''
}

// --- Coverage gaps (blocked + excluded, named with reasons — AC3/AC4) ------
const coverageGaps = computed(() => report.value?.coverage_gaps ?? [])

/**
 * True when this run mapped no capabilities at all — comprehension found
 * nothing, or never ran because a prerequisite (repository intake, target
 * provisioning) failed first.
 *
 * Every "no findings here" line on this page is an assertion about a
 * measurement, and is only honest once a measurement happened. With an
 * empty map the same sentences read as a clean bill of health for a run
 * that assessed nothing: "No coverage gaps — every mapped capability
 * scored" is literally true of the empty set and completely misleading, and
 * it sat directly under a 0/F headline in production. Where this is true,
 * each section says nothing was measured instead of saying nothing was
 * wrong.
 */
const nothingWasMeasured = computed(() => (report.value?.capabilities ?? []).length === 0)

// ScoreSurface's blockedCount is specifically "blocked" (CONVENTIONS.md
// invariant 6 — blocked excluded from the score, reported as a coverage
// gap). A soft user removal ("excluded") is a different, deliberate thing —
// retained and visible with its own reason (see the Coverage gaps list
// below, which already renders both with distinct badges) — and must never
// inflate the same count blocked-only cares about.
const blockedCapabilityCount = computed(
  () => coverageGaps.value.filter((gap) => gap.status === 'blocked').length,
)

// Counted and badged separately from blocked, not added to it. An unreached
// capability is one D4 scored from the repository and nothing else measured,
// so it arrives carrying a score and a grade — everything a blocked capability
// deliberately lacks. Rolling the two into one number would put the whole
// point of the status back out of sight: the reader would see "73 blocked" and
// never learn that all 73 also show a documentation grade.
const unreachedCapabilityCount = computed(
  () => coverageGaps.value.filter((gap) => gap.status === 'unreached').length,
)

// Every capability this run mapped, scored or not. The Capabilities header
// used to read "8 of 8" — `filteredCapabilities.length` of
// `passingCapabilities.length`, both of which count only tested/partial
// capabilities. On a project with 48 mapped capabilities of which 8 scored,
// that header silently redefined the denominator and told the reader the run
// had covered everything. Both numbers were correct; the sentence they formed
// was not.
const mappedCapabilityCount = computed(() => passingCapabilities.value.length + coverageGaps.value.length)

// --- Why coverage is low (audit #5) ----------------------------------------
//
// Coverage gaps are listed individually, each with the reason the agent
// recorded — 40 rows of specific, accurate, unactionable prose. Read one at a
// time they look like forty separate problems. They are not: on a real run,
// 21 of them said some variant of "no credentials supplied", 9 said the API
// lives on an origin this run could not reach, and 8 said the capability
// needs a mutating request the non-destructive policy refuses. Three settings
// changes would have lifted that run from 17% coverage to most of the
// product, and the page never said so.
//
// The reasons are free text, so grouping them is a keyword heuristic and is
// labelled as one. It is built to fail safely: a reason that matches nothing
// lands in "Other" and is still counted, so the group totals always sum to
// the number of gaps and no capability is quietly dropped from the tally.
type GapCauseId =
  | 'excluded'
  | 'credentials'
  | 'api_origin'
  | 'mutation'
  | 'environment'
  | 'budget'
  | 'scope'
  | 'no_result'
  | 'timebox'
  | 'identity_origin'
  | 'account_tier'
  | 'provider_config'
  | 'mobile_surface'
  | 'documented_only'
  | 'rate_limited'
  | 'identity_not_sent'
  | 'other'

/**
 * Whose problem a gap is.
 *
 * The classifier below already knew this — half its remediations open with
 * "Nothing on your side" — but only in prose, so the reader had to read
 * fourteen paragraphs to work out that fourteen of the gaps were our
 * sandbox and not their product. A self-test run put 14 runner limitations
 * and 30 restatements of our own non-destructive policy in the same list as
 * the capabilities a reader could actually unblock, under a heading that
 * asks why THEIR coverage is low.
 *
 * `platform` is ours: a probe we have not built, a clock we set, a policy we
 * chose. Nothing the reader does changes it. `target` is theirs: a
 * credential, an origin, an integration, a build. `user` is a deliberate
 * scoping decision and needs no remedy at all.
 */
type GapOwner = 'platform' | 'target' | 'user'

interface GapCause {
  id: GapCauseId
  title: string
  /** What the reader would change to unblock this group. */
  remediation: string
  /** Whose problem this is — see GapOwner. Never inferred from the remediation text. */
  owner: GapOwner
  match: (reason: string) => boolean
}

// Order is remediation order, not frequency: the causes are evaluated in
// sequence and a gap is counted once, under the first that matches. A gap
// commonly has more than one cause ("no session, and writes are refused"),
// and the template says so rather than implying the categories are disjoint.
const GAP_CAUSES: readonly GapCause[] = [
  {
    id: 'budget',
    owner: 'target',
    title: 'The run reached its budget',
    remediation:
      'Raise the project’s budget ceiling, or narrow the scope preset so the run spends it on fewer capabilities.',
    match: (r) => /^budget:/.test(r),
  },
  // The classifier used to be taught only the reasons a *target* produces,
  // and none of the ones the platform emits about itself — so on a real run
  // "Other · 19" was the largest group and the answer to "why is coverage
  // low" was "we do not know". These four are the platform's own strings,
  // and they are ordered ahead of the target-side causes below because each
  // is more specific than the pattern that was swallowing it.
  {
    id: 'no_result',
    owner: 'platform',
    title: 'The run never reported a result',
    remediation:
      'Nothing on your side. The capability was mapped and reached the testing phase, and the run finished without submitting a score for it — that is a platform fault, and re-running is the only remedy available today.',
    // `not_covered:` and `not_assessed:` are the platform's own machine-emitted
    // prefixes (runner/src/phases/testing.ts and runner/src/env/blocked.ts) for
    // "this capability reached testing and no dimension_result came back". They
    // are matched here as prefixes, not as prose, because the prefix is the
    // authoritative signal and the sentence after it is not.
    //
    // Without them, production run c91603a4 filed 33 of its 35 gaps under
    // "No authenticated session or credentials" — the reason reads "the session
    // ended without producing a dimension_result", and `credentials` below
    // matches the bare word `session`. That is the runner's own testing
    // session, not an authenticated one, and the report was telling a customer
    // to go and configure credentials that would not have changed anything.
    match: (r) =>
      /^(not_(covered|assessed)|assessment_dispatch_failed):/.test(r) ||
      /no dimension results?|no result (was )?submitted|did not (report|submit)|without producing a dimension_result/i.test(
        r,
      ),
  },
  // Two more of the platform's own prefixes, added for the same reason as the
  // four above and after the same failure: each was landing in `other`, whose
  // remediation reads "these did not fall into a common pattern" about gaps
  // that are the most patterned thing a run produces.
  //
  // `timebox:` is emitted by both phases (runner/src/phases/testing.ts and
  // .../assessment.ts) when a clock ran out before a capability was reached.
  // Nothing here matched it: its sentence says "before a dimension_result was
  // produced", which is not one of `no_result`'s prose forms, and it names no
  // session, origin or method for the keyword buckets to catch.
  {
    id: 'timebox',
    owner: 'platform',
    title: 'The run ran out of time before reaching these',
    remediation:
      'Nothing on your side, and nothing about your product: a phase hit its own clock before it got this far. The reason beside each one names which phase and how long it had. Re-running is the remedy available today — the timebox itself is ours to raise.',
    match: (r) => /^timebox:/.test(r),
  },
  // Ahead of `api_origin` and `credentials`, each of which this reason reads
  // like a candidate for — it is about an origin, and it is about an identity.
  // It is neither of their remedies, and the string says so itself: "This is a
  // limit of the platform, not an observation about the product." Unmatched it
  // reached `other`, where the example-app run filed all 22 of them.
  {
    id: 'identity_origin',
    owner: 'platform',
    title: 'The product’s identity cannot leave its own origin',
    remediation:
      'Nothing on your side. This product proves a caller with a key its own client holds in origin storage, so only code running on that origin can sign a request. These capabilities are reached somewhere else, where the platform can send a request but cannot prove the identity — so it reports no verdict rather than a failure. An endpoint here may well be correct.',
    match: (r) => /^identity_out_of_reach:/.test(r),
  },
  // Both are backend/internal/runs/turned_away.go's prefixes for a run the
  // target refused rather than answered, and both sit here for the same reason
  // `identity_origin` does: each is more specific than a bucket below that
  // would otherwise swallow it. `rate_limited` matches nothing at all and fell
  // to Other; `identity_not_sent` says "no session attached" and fell to
  // `credentials`, which is close enough to be misleading — the run may hold a
  // perfectly good credential and simply have called without it, and telling
  // that reader to go and configure one wastes their afternoon.
  {
    id: 'rate_limited',
    // Theirs, and there is a real lever: a rate limit that a single sequential
    // caller trips is one a test account can be exempted from. The backoff is
    // ours to get right too, which is why the remediation names both.
    owner: 'target',
    title: 'Throttled by the target’s rate limiter',
    remediation:
      'The target answered 429 and the run backed off. Raise the limit for the test account, or give the run a key that is exempt from it, and these become measurable. Nothing here is a defect in your product — a working rate limiter is the reason they are listed.',
    match: (r) => /^rate_limited:/.test(r),
  },
  {
    id: 'identity_not_sent',
    owner: 'target',
    title: 'Called without a session, and correctly refused',
    remediation:
      'The run issued these calls with no session attached and the target turned them away, which is the right answer to an anonymous caller. If the project has no test-account credentials, adding them makes these testable; if it does, the run failed to use them and that half is ours.',
    match: (r) => /^identity_not_sent:/.test(r),
  },
  {
    id: 'account_tier',
    owner: 'target',
    title: 'The test account’s plan does not include this',
    remediation:
      'Upgrade the test account to a plan that includes these capabilities, or supply a second account that already has them. A capability gated behind a paid tier is untestable, not absent.',
    match: (r) => /\btier\b|\bplan\b|subscription|entitlement|upgrade required|paid feature|premium/i.test(r),
  },
  {
    id: 'provider_config',
    owner: 'target',
    title: 'A third-party integration is not configured on the target',
    remediation:
      'Configure the integration in the test environment with sandbox/test-mode credentials — never live ones — so the run can exercise it end to end.',
    match: (r) =>
      /(stripe|webhook|provider|smtp|integration|sandbox)[^.]{0,40}(not (configured|enabled|set)|missing)|(keys?|secrets?)[^.]{0,20}(are |is )?not configured/i.test(
        r,
      ),
  },
  {
    id: 'scope',
    owner: 'user',
    title: 'Outside the selected scope preset',
    remediation: 'Run again with a broader scope preset to include these.',
    match: (r) => /scope preset/i.test(r),
  },
  // Before `environment`, because its remediation ("installing the browser in
  // the runner image covers the browser-dependent ones") is advice this reader
  // cannot act on and that would not help if they could. Left unmatched these
  // fell to `other` — "these did not fall into a common pattern" — which is the
  // opposite of true: every mobile capability on every run lands here, and it
  // is the most uniform pattern the section has.
  {
    id: 'mobile_surface',
    owner: 'target',
    title: 'This run could not reach a mobile app',
    // The remediation no longer says "nothing on your side", and the change is
    // load-bearing. When this bucket was written the platform could not build,
    // install or drive an app at all, so every reason string meant the same
    // thing and a next step would have been a waste of the reader's time.
    // #245 changed that: the run now tries, and the reason after the prefix is
    // the specific step that failed — a build error, an app that never reached
    // an interactive screen, a missing host prerequisite. Telling a reader
    // there is nothing to do when their app failed to build would be this
    // section rendering an actionable defect as a platform limitation, which
    // is the same error one level down from the one this bucket exists to fix.
    //
    // So it points at the reason rather than restating it: the reason strings
    // are written for a reader by the runner, and each already names what
    // failed and whose it is.
    remediation:
      'These capabilities were mapped from your app, and the run tried to build it, install it on a device and drive it. The reason beside each one says which of those steps did not complete — a build failure is yours to fix, a missing runner prerequisite is ours. Either way they are excluded from the score rather than counted as passing.',
    // `mobile_unavailable:` is the platform's prefix for ADR 0040's rule (an
    // app never reached on a device blocks its mobile capabilities). Matched as
    // a prefix, for the same reason `browser_unavailable:` and `not_covered:`
    // are — the prefix is the authoritative signal, the sentence after it is
    // not.
    match: (r) => /^mobile_unavailable:/.test(r),
  },
  // Before credentials: a surface with nowhere to run is not unblocked by
  // supplying a login. Two scheduler capabilities were landing under
  // "credentials" purely because their reason also mentioned a mailbox.
  {
    id: 'environment',
    owner: 'platform',
    title: 'No runnable environment for this surface',
    remediation:
      'These need a shell, a browser, or a scheduler the runner could not launch. Installing the browser in the runner image covers the browser-dependent ones.',
    // `browser_unavailable:` is the platform's prefix for ADR 0027's rule (a
    // browser that never rendered blocks its web capabilities). Matched as a
    // prefix for the same reason as `not_covered:` above — left to prose it
    // reached `credentials` whenever its sentence mentioned a sign-in.
    match: (r) =>
      /^browser_unavailable:/.test(r) ||
      /no shell|no browser|no runnable environment|not reachable over http|scheduler/i.test(r),
  },
  {
    id: 'api_origin',
    owner: 'target',
    title: 'The API is on an origin this run could not reach',
    remediation:
      'Point the project at a base URL that serves the API, or configure the API origin separately. Right now these paths return the SPA shell instead of the API, so nothing about them can be observed.',
    match: (r) => /api origin|api-origin|spa shell|cloudfront|unreachable from the target base url/i.test(r),
  },
  {
    id: 'credentials',
    owner: 'target',
    title: 'No authenticated session or credentials',
    remediation:
      'Add project credentials for a test account (and a test mailbox for email-delivered sign-in) so the run can reach signed-in surfaces.',
    match: (r) =>
      /session|credential|bearer|authenticated|sign-in|signed-in|mailbox|authenticator|api key|no account data/i.test(
        r,
      ),
  },
  {
    id: 'mutation',
    // Theirs, not ours, and the distinction took a while to see. The refusal
    // is ours to make, but what triggers it is the target's own policy — #314
    // gated the browser on it — so pointing the project at a non-production
    // deployment genuinely clears these. A platform limitation is one nothing
    // the reader does can change.
    owner: 'target',
    title: 'Blocked by the non-destructive policy',
    remediation:
      'These need a write (POST/PUT/DELETE) to exercise. Point the project at a non-production deployment and allow writes so they can be tested against data it is safe to change.',
    match: (r) => /\b(post|put|delete|patch)\b|write|destructive|mutat|payment initiation/i.test(r),
  },
  {
    // Only ever matches scoring's own unreachedReasonFor fallback, which is
    // emitted when no reaching dimension left a blocked_reason to quote. An
    // unreached capability that DOES carry one — mobile_unavailable,
    // identity_out_of_reach, a missing toolchain — matches its real cause
    // above and is grouped with the blocked capabilities that share it, which
    // is what makes the grouped totals answer "why is coverage low".
    id: 'documented_only',
    owner: 'platform',
    title: 'Only the documentation was assessed',
    remediation:
      'Nothing in this run exercised these capabilities — their documentation was read from the repository and that is all. The run reached no surface they live on; the reasons below say which.',
    match: (r) => /only this capability's documentation was assessed/i.test(r),
  },
  {
    id: 'other',
    // Unattributed, filed as ours. "We do not know whose this is" resolved
    // towards the reader would be this page telling someone to go and fix
    // something we could not name; resolved towards us it under-claims, stays
    // visible, and creates pressure to classify it — the same safe direction
    // scoring/applicability.go takes for an unclassified pair.
    owner: 'platform',
    title: 'Other',
    remediation: 'Read the individual reasons below — these did not fall into a common pattern.',
    match: () => true,
  },
]

interface GapCauseGroup {
  id: GapCauseId
  title: string
  remediation: string
  owner: GapOwner
  count: number
  capabilityKeys: string[]
}

const EXCLUDED_CAUSE = {
  id: 'excluded' as const,
  title: 'Removed from scoring by a user',
  remediation:
    'These were soft-removed deliberately. Restore them on the capability map to score them again.',
  owner: 'user' as const,
}

/**
 * The one cause a gap is filed under — shared by the grouped summary and by
 * the per-row "what would unblock this" line beneath each individual gap, so
 * the two can never disagree about which bucket a capability is in.
 *
 * A soft removal is a deliberate user decision, not something to fix, and is
 * classified before any keyword matching gets a look at the reason text.
 */
function causeFor(gap: CoverageGapDto): {
  id: GapCauseId
  title: string
  remediation: string
  owner: GapOwner
} {
  if (gap.status === 'excluded') return EXCLUDED_CAUSE
  return GAP_CAUSES.find((c) => c.match(gap.reason)) ?? GAP_CAUSES[GAP_CAUSES.length - 1]!
}

/**
 * How each gap status is named to a reader.
 *
 * Deliberately a total map rather than a ternary: the previous two-branch
 * expression printed "Excluded" for anything that was not "blocked", so the
 * day a third status arrived it labelled capabilities the platform could not
 * reach as ones the customer had removed — a wrong statement about the reader
 * rather than about the run.
 *
 * "Not reached" rather than "Unreached" because it sits inline in a sentence
 * about a capability, and because the passive names the run as the thing that
 * fell short, which is the true attribution.
 */
const GAP_STATUS_LABEL: Record<CoverageGapDto['status'], string> = {
  blocked: 'Blocked',
  unreached: 'Not reached',
  excluded: 'Excluded',
}

// --- Internal phrasing, translated ------------------------------------------
//
// `no dimension results submitted` appeared 18 times on a real report. It is
// the runner's own bookkeeping — it means the testing phase produced no
// score for this capability — and it reads, to the person paying for the
// assessment, as a fragment of a stack trace. Worse, it says nothing about
// *why*, so eighteen rows each told the reader nothing, eighteen times.
//
// The raw reason is never thrown away: it is still rendered underneath, for
// whoever wants the string the platform actually recorded. What changes is
// which of the two leads.
// One line each, deliberately. A first draft of this replaced 18 identical
// useless strings with 18 identical *long* ones — three lines apiece, plus a
// repeated remediation that restated them — and made the section taller and
// no more informative. The explanation belongs in the grouped causes above,
// where it is stated once; down here each row only needs to say what happened
// to that capability.
const BLOCKER_SENTENCE: readonly { match: RegExp; sentence: string }[] = [
  {
    match: /no dimension results?( were)?( submitted)?/i,
    sentence: 'The run reached this capability and finished without recording a score for it.',
  },
  {
    match: /^budget:/i,
    sentence: 'The run spent its budget before reaching this capability.',
  },
  // The two machine prefixes the classifier above now files under "the run
  // never reported a result". They said, verbatim on a real report, `not_covered:
  // the session ended without producing a dimension_result for capability
  // "api:auth:logout" dimension "functional".` — the runner's bookkeeping,
  // printed 35 times at a customer.
  {
    match: /^not_covered:/i,
    sentence: 'The testing session ended before this capability produced a score.',
  },
  {
    match: /^not_assessed:/i,
    sentence: 'The testing phase produced no result for this capability at all.',
  },
]

/** A human sentence for an internal reason string, or null to show it as-is. */
function humanBlocker(reason: string): string | null {
  return BLOCKER_SENTENCE.find((entry) => entry.match.test(reason))?.sentence ?? null
}

const gapCauseGroups = computed<GapCauseGroup[]>(() => {
  const buckets = new Map<GapCauseId, GapCauseGroup>()

  for (const gap of coverageGaps.value) {
    const cause = causeFor(gap)

    const existing = buckets.get(cause.id)
    if (existing) {
      existing.count += 1
      existing.capabilityKeys.push(gap.capability_key)
    } else {
      buckets.set(cause.id, {
        id: cause.id,
        title: cause.title,
        remediation: cause.remediation,
        owner: cause.owner,
        count: 1,
        capabilityKeys: [gap.capability_key],
      })
    }
  }

  // Largest group first — the reader's cheapest win is usually the biggest
  // bucket, and there is no useful ordering among ties beyond determinism.
  return [...buckets.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
})

/** How many capabilities would come into reach if every blocking cause were
 *  resolved — i.e. everything except the ones a user removed on purpose. */
const recoverableGapCount = computed(() =>
  gapCauseGroups.value.filter((g) => g.id !== 'excluded').reduce((sum, g) => sum + g.count, 0),
)

// Split by owner, because "why is coverage low" has two answers and only one
// of them is a question for the reader. Ours first: a reader who scrolls a
// list of things to fix should meet our shortfalls before theirs, not have to
// find them among theirs.
const platformGapGroups = computed(() => gapCauseGroups.value.filter((g) => g.owner === 'platform'))
const readerGapGroups = computed(() => gapCauseGroups.value.filter((g) => g.owner !== 'platform'))
const platformGapCount = computed(() => platformGapGroups.value.reduce((sum, g) => sum + g.count, 0))

// --- The blocked list, collapsed --------------------------------------------
//
// The gap list is the single largest thing on this page: on a phone its 19
// rows accounted for roughly 2,300 of the report's 5,900 vertical pixels —
// about a third of the whole document, sitting between the reader and the
// capability table. Each row is worth reading, but not all nineteen are worth
// reading *before* anything else on the page.
//
// Five is the cut, and the control says exactly how many are behind it, so
// the collapse never hides an unknown quantity. The grouped causes above the
// list already carry the full totals, so nothing is lost by folding the
// individual rows.
const GAP_PREVIEW_COUNT = 5
const gapsExpanded = ref(false)

interface CoverageGapRow extends CoverageGapDto {
  /** The reason as a sentence a reader can act on, when we have one. */
  humanReason: string | null
  /**
   * The name of the cause group this gap was filed under — not the
   * remediation itself.
   *
   * Carrying the full remediation on every row was the first thing tried and
   * it was worse than what it replaced: on a run where 19 of 20 gaps share
   * one cause, it printed the same paragraph 19 times directly beneath the
   * grouped section that had already said it once. The row points at its
   * cause; the cause states the fix, in one place.
   */
  causeTitle: string
}

const coverageGapRows = computed<CoverageGapRow[]>(() =>
  coverageGaps.value.map((gap) => ({
    ...gap,
    humanReason: humanBlocker(gap.reason),
    causeTitle: causeFor(gap).title,
  })),
)

const visibleCoverageGaps = computed(() =>
  gapsExpanded.value ? coverageGapRows.value : coverageGapRows.value.slice(0, GAP_PREVIEW_COUNT),
)

const hiddenGapCount = computed(() => Math.max(0, coverageGapRows.value.length - GAP_PREVIEW_COUNT))

// --- Score Integrity (FR-6.6, AC3) ------------------------------------------
// Backend-guaranteed non-pointer required field in a real Report, but this
// computed still defaults every leaf so a partial/malformed payload (a bad
// fixture, a future API change) degrades the Score Integrity block instead
// of throwing — the same defensive posture as dimensionRollups/coverageGaps
// above. The template reads only through this, never `report.score_integrity`
// directly.
const integrity = computed<ScoreIntegrityDto>(
  () =>
    report.value?.score_integrity ?? {
      coverage_percent: 0,
      recall_estimate_percent: 0,
      recall_floor_percent: 80,
      low_confidence_map: false,
      comprehension_misses: [],
      coverage_gaps: [],
      capability_edits: { added: 0, edited: 0, removed: 0, detail: [] },
      skills_bundle_version: '',
      scoring_strategy_id: '',
      runner_version: '',
      model_version: '',
      run_mode: '',
      budget: { max_usd: 0, spent_usd: 0, status: 'unset' },
    },
)

// Both counts are shown only when the list itself is rendered. The empty and
// "not assessed" branches of each section replace the list with a sentence
// that already carries the number ("No coverage gaps", "no capability map"),
// and a "0" pill beside it would read as a second, contradictory claim.
const showMissCount = computed(
  () => !nothingWasMeasured.value && integrity.value.comprehension_misses.length > 0,
)
const showGapCount = computed(() => !nothingWasMeasured.value && coverageGaps.value.length > 0)

// score-integrity-run-mode (FR-6.6) — the same "never shown without" guard
// this page already applies to coverage/recall (see AC1 in
// ReportPage.spec.ts): a Report whose disclosed run mode is missing or
// outside live/replay hides the score surface itself rather than showing a
// score nobody can tell was live or replayed. This same flag also gates
// every OTHER score-bearing element on the page — the dimension rollup
// score+grade and the per-capability score+grade cell — so a run with no
// disclosed run mode never shows a score anywhere on this screen, not just
// in the ScoreSurface header. The rest of the page (Score integrity block
// included) still renders off whatever fields are present.
const hasValidRunMode = computed(() => isValidRunMode(integrity.value.run_mode))
// Every score-bearing element on this screen gates on this, not on
// hasValidRunMode alone: an unrecognised run mode and a score the backend
// withheld are two routes to the same rule — render no number and no grade.
const showsProductScore = computed(
  () => !scoreIsWithheld(integrity.value.run_mode, report.value?.product_score),
)
const scoreWithheldReason = computed(() =>
  report.value?.score_withheld_reason !== undefined && report.value.score_withheld_reason !== ''
    ? report.value.score_withheld_reason
    : undefined,
)

// A voided run is not a run that failed to measure something — it is a run
// whose measurement was withdrawn. Same withheld score, different fact about
// why, and the reader needs the second one to know whether to look at the
// product or at us.
const voided = computed(() => report.value?.voided)
// The calendar date off the RFC3339 timestamp, not a locale format. Whether a
// void happened today or three months ago changes how a reader weighs it, and
// the first ten characters answer that without this page acquiring a date
// library or a timezone opinion it has nowhere else.
const scoreWithheldTitle = computed(() =>
  voided.value ? `Run voided${voided.value.at ? ` on ${voided.value.at.slice(0, 10)}` : ''}` : undefined,
)

// --- Scope (FR-8.1) ---------------------------------------------------------
// A Quick pass over the critical capabilities and a full assessment produce
// the same shape of report. Without this row a reader has no way to tell them
// apart, and assuming the second about the first overstates the coverage by
// however many capabilities the preset left out.
const scopeSummary = computed(() => {
  const config = integrity.value.effective_config
  if (!config) return null

  const preset = config.scope_preset ?? 'unspecified'
  if (config.capabilities_out_of_scope === 0) {
    return `${preset} — all ${config.capabilities_mapped} mapped capability/capabilities were in scope.`
  }
  return (
    `${preset} — ${config.capabilities_selected} of ${config.capabilities_mapped} mapped ` +
    `capability/capabilities were tested` +
    (config.selected_criticality ? ` (criticality "${config.selected_criticality}")` : '') +
    `; ${config.capabilities_out_of_scope} were out of scope and are reported as blocked.`
  )
})

// The ceilings this run enforced, not the ones the project holds now — a
// project edited after the run must not rewrite what the run says it did.
const enforcedCeilings = computed(() => {
  const config = integrity.value.effective_config
  if (!config) return null
  const parts: string[] = []
  if (config.max_turns) parts.push(`${config.max_turns} turns`)
  if (config.timebox_minutes) parts.push(`${config.timebox_minutes} min timebox`)
  return parts.length > 0 ? parts.join(' · ') : null
})

// --- The rail ---------------------------------------------------------------
//
// A table of contents that is also the summary. The report runs to about
// 2,950px at desktop width and 5,900px on a phone, so every number a reader
// wants to hold in their head while reading the middle of it — how many
// findings, how many blocked, how much evidence — is several screens above
// where they are looking. The rail carries those numbers with the reader
// instead of making the reader go back for them.
//
// Counts are strings so a section can say "2 of 7" as readily as "19", and
// `null` where a section genuinely has no count — never a 0 standing in for
// "not applicable".
const railSections = computed<RailSection[]>(() => {
  if (!report.value) return []

  const sections: RailSection[] = [
    {
      id: 'report-score',
      label: 'Score',
      count:
        showsProductScore.value && report.value.product_score !== null
          ? `${Math.round(report.value.product_score)} · ${report.value.product_grade}`
          : 'Withheld',
      tone: showsProductScore.value ? 'neutral' : 'warn',
    },
  ]

  if (topFinding.value) {
    sections.push({
      id: 'report-top-finding',
      label: 'Findings',
      count: scoredFindingsCount.value !== undefined ? String(scoredFindingsCount.value) : null,
    })
  }

  sections.push(
    // No count. Coverage is this section's only single number, and rendered
    // here it reads as "Integrity 33%" — a grade of our own honesty rather
    // than a measure of how much of the product was reached. Coverage is
    // already on the score surface, inseparable from the score, which is
    // where it belongs.
    { id: 'report-integrity', label: 'Integrity', count: null },
    {
      id: 'report-evidence-title',
      label: 'Evidence',
      // Loading and failure are not zero. A rail that says "0" while the
      // request is still in flight tells the reader the run captured
      // nothing, which is the exact false statement the section below is
      // written to avoid.
      count:
        evidenceStatus.value === 'ready'
          ? String(evidence.value.length)
          : evidenceStatus.value === 'loading'
            ? '…'
            : '—',
      // An evidence-free run is the one case where the count itself is the
      // finding: it means nothing below rests on an artifact anyone can open.
      tone: evidenceStatus.value === 'ready' && evidence.value.length === 0 ? 'warn' : 'neutral',
    },
    {
      id: 'report-coverage-gaps-title',
      // Counts every gap — blocked, unreached and excluded — so it cannot be
      // labelled with one of them. It read "Blocked" while summing all three,
      // and disagreed with the score surface's own blocked chip on the same
      // screen by exactly the number of the other two.
      label: 'Coverage gaps',
      count: nothingWasMeasured.value ? null : String(coverageGaps.value.length),
      tone: coverageGaps.value.length > 0 ? 'warn' : 'neutral',
    },
    {
      id: 'report-dimensions',
      label: 'Dimensions',
      count: nothingWasMeasured.value
        ? null
        : `${measuredDimensionCount.value} of ${dimensionBreakdown.value.length}`,
      tone: measuredDimensionCount.value < dimensionBreakdown.value.length ? 'warn' : 'neutral',
    },
    {
      id: 'report-capabilities',
      label: 'Capabilities',
      count: `${passingCapabilities.value.length} of ${mappedCapabilityCount.value}`,
    },
    {
      id: 'report-methodology',
      label: 'Limits',
      // The count is the number of stated limitations, and it is never null:
      // a rail entry with no count beside every other entry carrying one
      // reads as "nothing here", which is the reading this whole section
      // exists to prevent.
      count: String(methodology.value?.limitations.length ?? 0),
      tone: 'warn',
    },
  )

  return sections
})

// --- Methodology & limitations (FR-6.5) -------------------------------------
//
// Rendered from the backend's computed block, never re-derived here. The page
// used to hold every ingredient of this section — dimension rollups, coverage,
// recall, run mode, the interval — and state none of them as a claim about
// what the run did NOT do. A reader seeing two dimensions scored and five
// silently absent reads a whole-product assessment, which is R11 exactly.
const methodology = computed<MethodologyDto | null>(() => report.value?.methodology ?? null)

const PROVENANCE_BASIS_LABEL: Record<FindingProvenanceDto['basis'], string> = {
  reproduced: 'Reproduced — observed against the running target',
  simulated: 'Simulated — a model’s hypothesis about a user’s reaction',
  analysis: 'Analysis — derived from inspecting the artifact',
  unconfirmed: 'Unconfirmed — reported separately, never scored',
}

// The five (or however many) this run did not evaluate, as one sentence a
// reader can quote. Named individually below as well; this is the line that
// makes the count impossible to skim past.
const unevaluatedDimensionSentence = computed(() => {
  const block = methodology.value
  if (!block) return ''
  // Shared with the exported brief rather than duplicated, so what someone
  // pastes into a ticket cannot say something different from the screen they
  // copied it off.
  return methodologySentence(block)
})

// --- JSON export (AC6) ------------------------------------------------------
const exportStatus = ref<'idle' | 'exporting' | 'error'>('idle')
const exportErrorMessage = ref('')

async function exportReportJson() {
  exportStatus.value = 'exporting'
  exportErrorMessage.value = ''
  try {
    const data = await api.get<unknown>(`/runs/${runId.value}/report.json`)
    downloadTextFile('report.json', JSON.stringify(data, null, 2), 'application/json')
    exportStatus.value = 'idle'
  } catch (error) {
    exportErrorMessage.value =
      error instanceof ApiError ? error.message : 'The report export could not be downloaded.'
    exportStatus.value = 'error'
  }
}

// --- markdown brief ---------------------------------------------------------
//
// Alongside report.json, not instead of it. The two answer different
// questions: report.json is the machine-readable record, and the brief is what
// somebody pastes into a ticket or a channel when they want a colleague to
// read the run rather than parse it. Built from `report.value` — the payload
// already on screen — so the brief and the page can never disagree, and no
// second fetch can fail after the reader has pressed the button.
function buildBrief() {
  const current = report.value
  if (!current) return null
  return buildRunBrief({
    runId: runId.value,
    report: current,
    sourceUrl: typeof window === 'undefined' ? undefined : window.location.href,
  })
}

function briefFilename() {
  return `run-brief-${filenameSlug(runId.value, 'run')}-${briefFilenameStamp()}`
}
</script>

<template>
  <section class="report">
    <header class="report__header">
      <div>
        <h1 class="report__title">Report</h1>
        <p class="report__subtitle">
          Run <code>{{ runId }}</code>
        </p>
      </div>
      <!-- Brief first: it is the one most readers want, and report.json is the
           specialist's export. Both stay visible — the machine-readable record
           is not something to bury behind a menu. -->
      <div v-if="status === 'ready'" class="report__header-actions">
        <BriefDownloadButton :build="buildBrief" :filename="briefFilename" />
        <AppButton
          variant="secondary"
          :loading="exportStatus === 'exporting'"
          :disabled="exportStatus === 'exporting'"
          @click="exportReportJson"
        >
          Export report.json
        </AppButton>
      </div>
    </header>

    <InlineNotice v-if="exportStatus === 'error'" tone="danger">
      {{ exportErrorMessage }}
    </InlineNotice>

    <div v-if="status === 'loading'" class="report__loading">
      <LoadingSkeleton variant="card" />
      <LoadingSkeleton variant="card" />
      <LoadingSkeleton variant="row" />
    </div>

    <!-- A withheld assessment: the run finished, and the platform declined to
         score it. Deliberately not an ErrorBanner — there is nothing to retry,
         and offering a Retry button here tells the operator that the software
         failed when what actually happened is that it refused to invent a
         number it had no evidence for. -->
    <section v-else-if="status === 'withheld'" class="report__withheld" role="status">
      <h2 class="report__withheld-title">No score for this run</h2>
      <p class="report__withheld-body">
        This run completed, but none of its capabilities could be exercised, so there is no evidence to score.
        A score is withheld rather than estimated — an untested capability is not a passing one.
      </p>
      <p v-if="withheldExplanation" class="report__withheld-reason">{{ withheldExplanation }}</p>
      <p v-if="withheldCapabilitiesMapped !== null" class="report__withheld-body">
        {{ withheldCapabilitiesMapped }} capability/capabilities were mapped from the repository and none were
        tested. The run's activity log records why each one was blocked.
      </p>
      <!-- FR-6.5 on the run that most needs it. There is no report payload
           here — GET /runs/{id}/report returned 409 — so this block states
           only what the 409's own details establish, and says the rest was
           not computed rather than filling it with zeroes. A withheld run
           silently omitting its methodology is the same defect as a scored
           one omitting it, and worse: the reader has even less to go on. -->
      <div class="report__methodology report__withheld-methodology">
        <h3 id="report-withheld-methodology-title" class="report__integrity-subtitle">
          Methodology &amp; limitations
        </h3>
        <ul class="report__methodology-limitations">
          <li class="report__methodology-limitation">
            <span class="report__methodology-limitation-title">
              None of the seven dimensions was evaluated
            </span>
            <p class="report__methodology-limitation-detail">
              D1 · Functional correctness, D2 · Reliability &amp; error handling, D3 · Usability, D4 ·
              Documentation, D5 · Visual quality, D6 · Performance and D7 · Security were all unmeasured. This
              report describes what the run could not reach, not the product.
            </p>
          </li>
          <li class="report__methodology-limitation">
            <span class="report__methodology-limitation-title">
              Coverage is 0 of {{ withheldCapabilitiesMapped ?? 'the' }} mapped capabilities
            </span>
            <p class="report__methodology-limitation-detail">
              Coverage divides capabilities with an observed result by capabilities in scope, including ones
              the run could not reach. The numerator here is zero.
            </p>
          </li>
          <li class="report__methodology-limitation">
            <span class="report__methodology-limitation-title"> No recall estimate was computed </span>
            <p class="report__methodology-limitation-detail">
              Recall divides entry points found by independent enumeration that the map also contained by
              every entry point that enumeration found. Nothing was scored here, so the map's completeness is
              unmeasured rather than good.
            </p>
          </li>
        </ul>
      </div>

      <RouterLink class="report__withheld-link" :to="`/runs/${runId}`"> Back to the run </RouterLink>
    </section>

    <ErrorBanner
      v-else-if="status === 'error'"
      title="Report failed to load"
      :description="errorMessage"
      :retry-label="errorRetryLabel"
      @retry="load"
    />

    <!-- Rail + content. The rail is a sibling of the report body rather
         than a child of it, so it can be sticky against the page while the
         body scrolls. It renders only once there is a report to summarise:
         a rail of placeholder counts over a loading skeleton would be
         asserting numbers nobody has yet. -->
    <div v-else-if="report" class="report__layout">
      <ReportRail :sections="railSections" aria-label="Report sections" />

      <div class="report__main">
        <!-- The anchor is unconditional even though the score surface inside
             it is not: a rail entry that reads "Withheld" still has to be
             able to scroll somewhere, and the place it should scroll to is
             where the score would have been. -->
        <div id="report-score" class="report__score-anchor">
          <!-- Announced at the score, not only in the evidence section three
               screens down (issue #174). A Live run that stored no artifact
               produced every number below it by reasoning alone, and the
               reader who only ever sees the headline is precisely the reader
               who most needs to know that. Live only: an empty artifact list
               is expected for a replayed run, and the Replay badge in Score
               integrity already says so. Gated on `ready` so a request that
               merely failed never reads as a run that captured nothing. -->
          <InlineNotice
            v-if="
              evidenceStatus === 'ready' &&
              evidence.length === 0 &&
              RUN_MODE_LABEL[integrity.run_mode] === 'Live'
            "
            tone="warn"
            class="report__score-unevidenced"
          >
            Nothing was recorded from your product during this run — no screenshot, no API response, nothing
            to open. The scores below rest on reasoning you cannot check here, and count at reduced weight
            because of it. An empty artifact list is not expected on a Live run; it is being tracked as a
            platform defect, not reported as a result about your product.
          </InlineNotice>

          <ScoreSurface
            v-if="showsProductScore && report.product_score !== null"
            :score="report.product_score"
            :grade="report.product_grade"
            :score_interval="report.product_score_interval ?? null"
            :coverage_pct="report.coverage_percent"
            :recall_estimate="report.recall_estimate_percent / 100"
            :recall-floor="report.recall_floor_percent / 100"
            :strategy_id="report.scoring_strategy"
            :is_baseline="report.is_baseline"
            :blocked-count="blockedCapabilityCount"
            :unreached-count="unreachedCapabilityCount"
            :findings-count="scoredFindingsCount"
            :added-count="integrity.capability_edits.added"
            :edited-count="integrity.capability_edits.edited"
            :removed-count="integrity.capability_edits.removed"
            @fix-list="openFindings"
          />

          <!-- The score surface's own labels — Product score, Coverage,
               Recall, baseline, strategy — carry no explanation anywhere in
               the product. Rather than reach into ScoreSurface (which is
               shared with the dashboard), the decoder for its four headline
               terms sits directly beneath it, keyboard-reachable. -->
          <div v-if="showsProductScore" class="report__score-glossary">
            <span class="report__score-glossary-label">What these mean</span>
            <MetricInfo metric="product_score" />
            <MetricInfo metric="coverage" />
            <MetricInfo metric="recall" />
            <MetricInfo v-if="report.is_baseline" metric="baseline" />
            <MetricInfo metric="scoring_strategy" />
          </div>
        </div>

        <!-- One click from the score surface straight to its single most
             urgent finding (GET /runs/{id}/findings is severity-ordered — see
             topFinding above) — distinct from ScoreSurface's "Fix list"
             button, which opens the full list. Rendered directly under the
             score surface so it reads as part of the same score-bearing
             block, not a separate screen. -->
        <AppCard
          v-if="showsProductScore && topFinding"
          id="report-top-finding"
          interactive
          class="report__top-finding"
          aria-label="Open the most urgent finding for this run"
          @click="openTopFinding"
        >
          <div class="report__top-finding-row">
            <span class="report__top-finding-label">Top finding</span>
            <SeverityBadge :severity="topFinding.severity" />
            <span class="report__top-finding-title">{{ topFinding.title }}</span>
            <span class="report__top-finding-cta">View finding →</span>
          </div>
        </AppCard>

        <!-- Score Integrity block (FR-6.6, AC3): everything needed to judge
             how much to trust the score above, gathered in one place. -->
        <AppCard id="report-integrity" class="report__integrity" aria-label="Score integrity">
          <template #header>
            <h2 class="report__section-title">Score integrity</h2>
          </template>

          <!-- score-integrity-run-mode (FR-6.6, AC1): the Score Integrity
               block is the one place on this screen that keeps rendering,
               stating in plain language WHY the score above (and every
               dimension/capability score below) has been withheld, rather
               than the page just going quiet where a score used to be. -->
          <ScoreWithheldNotice
            v-if="!showsProductScore"
            :reason="scoreWithheldReason"
            :title="scoreWithheldTitle"
            class="report__integrity-withheld"
          />

          <dl class="report__integrity-facts">
            <!-- Run mode (score-integrity-run-mode, FR-6.6): the same row
                 treatment (report__integrity-fact) as the neighbouring facts
                 below, but the value is a token-coloured AppBadge rather than
                 plain text — Budget already does this for its own value —
                 so a replayed report is distinguishable from a live one at a
                 glance, not just on close reading. -->
            <div class="report__integrity-fact">
              <dt>Run mode <MetricInfo metric="run_mode" /></dt>
              <dd>
                <AppBadge :tone="RUN_MODE_TONE[integrity.run_mode] ?? 'neutral'" hide-dot>
                  {{ RUN_MODE_LABEL[integrity.run_mode] ?? 'Unknown' }}
                </AppBadge>
              </dd>
            </div>
            <div class="report__integrity-fact">
              <dt>Skills bundle <MetricInfo metric="skills_bundle" /></dt>
              <dd>
                <code>{{ integrity.skills_bundle_version || 'unknown' }}</code>
              </dd>
            </div>
            <div class="report__integrity-fact">
              <dt>Scoring strategy <MetricInfo metric="scoring_strategy" /></dt>
              <dd>
                <code>{{ integrity.scoring_strategy_id }}</code>
              </dd>
            </div>
            <!-- Scope (FR-8.1). Absent entirely for a run recorded before the
                 runner stamped it: "not recorded" is a fact, and inventing
                 "0 of 0 capabilities" for it would be a false one. -->
            <div v-if="scopeSummary" class="report__integrity-fact">
              <dt>Scope <MetricInfo metric="scope" /></dt>
              <dd>
                {{ scopeSummary }}
                <span v-if="enforcedCeilings" class="report__integrity-budget-amounts">
                  {{ enforcedCeilings }}
                </span>
              </dd>
            </div>
            <div class="report__integrity-fact">
              <dt>Budget <MetricInfo metric="budget" /></dt>
              <dd>
                <AppBadge :tone="BUDGET_TONE[integrity.budget.status]" hide-dot>
                  {{ BUDGET_LABEL[integrity.budget.status] }}
                </AppBadge>
                <span v-if="integrity.budget.status !== 'unset'" class="report__integrity-budget-amounts">
                  ${{ integrity.budget.spent_usd.toFixed(2) }} / ${{ integrity.budget.max_usd.toFixed(2) }}
                </span>
              </dd>
            </div>
          </dl>

          <div class="report__integrity-section">
            <!-- The count belongs in the heading because .report__misses-list
                 below caps at 16rem and scrolls: a real run enumerated 18
                 misses into a box that shows 6, and on a platform with overlay
                 scrollbars nothing on screen said the other 12 existed. FR-1.8
                 (below) requires these be "named individually, never aggregated
                 away into a bare count" — the list still names every one, and
                 the count is what tells a reader how far the list goes. -->
            <h3 id="report-comprehension-misses-title" class="report__integrity-subtitle">
              Comprehension misses
              <MetricInfo metric="comprehension_misses" />
              <span v-if="showMissCount" class="report__integrity-count">{{
                integrity.comprehension_misses.length
              }}</span>
            </h3>
            <!-- FR-1.8 — independent enumeration's misses are named
                 individually, never aggregated away into a bare count. -->
            <p v-if="nothingWasMeasured" class="report__gaps-empty">
              Not assessed — this run produced no capability map, so there was nothing for independent
              enumeration to check the map against.
            </p>
            <p v-else-if="integrity.comprehension_misses.length === 0" class="report__gaps-empty">
              No comprehension misses — independent enumeration found nothing the map missed.
            </p>
            <ul
              v-else
              class="report__misses-list"
              aria-labelledby="report-comprehension-misses-title"
              tabindex="0"
            >
              <li
                v-for="(miss, index) in integrity.comprehension_misses"
                :key="`${index}-${miss}`"
                class="report__misses-row"
              >
                {{ miss }}
              </li>
            </ul>
          </div>

          <div class="report__integrity-section">
            <h3 class="report__integrity-subtitle">
              Capability edits <MetricInfo metric="capability_edits" />
            </h3>
            <div class="report__edit-counts">
              <AppBadge tone="neutral">Added {{ integrity.capability_edits.added }}</AppBadge>
              <AppBadge tone="neutral">Edited {{ integrity.capability_edits.edited }}</AppBadge>
              <AppBadge tone="neutral">Removed {{ integrity.capability_edits.removed }}</AppBadge>
            </div>
            <ul
              v-if="(integrity.capability_edits.detail ?? []).length > 0"
              class="report__edit-detail"
              tabindex="0"
            >
              <li
                v-for="edit in integrity.capability_edits.detail"
                :key="edit.capability_key"
                class="report__edit-detail-row"
              >
                <code>{{ edit.capability_key }}</code>
                <AppBadge tone="neutral">{{ PROVENANCE_LABEL[edit.provenance] }}</AppBadge>
                <span class="report__edit-detail-actor">{{ edit.actor }}</span>
              </li>
            </ul>
          </div>

          <!-- Captured evidence. This belongs in Score integrity rather than
               beside the findings because it answers the same question the
               rest of this block does: how much of what you are reading was
               observed, and can you check it yourself. Each row opens the
               actual bytes the runner recorded from the target, with the
               digest the control plane computed over them. -->
          <div class="report__integrity-section">
            <h3 id="report-evidence-title" class="report__integrity-subtitle">
              Captured evidence <MetricInfo metric="captured_evidence" />
              <span
                v-if="evidenceStatus === 'ready' && evidence.length > 0"
                class="report__integrity-count"
                >{{ evidence.length }}</span
              >
            </h3>
            <p v-if="evidenceStatus === 'loading'" class="report__gaps-empty">Loading captured evidence…</p>
            <!-- Deliberately not "no evidence captured": we do not know that.
                 Claiming a run captured nothing when the request simply failed
                 would be exactly the kind of unearned statement this block
                 exists to prevent. -->
            <p v-else-if="evidenceStatus === 'error'" class="report__gaps-empty">
              Captured evidence could not be loaded, so this run's artifacts are not listed here. This is a
              display failure, not a statement about what the run captured.
            </p>
            <!-- The empty state used to offer two causes — "no target was
                 provisioned, or the run predates evidence capture" — and on
                 the run that prompted this rewrite both were false: a target
                 was provisioned, 31 capabilities were scored against it, and
                 the run was hours old. It also promised findings that cited
                 evidence, on a run with no findings at all. Guessing a cause
                 and getting it wrong is worse than naming none, so this now
                 states only what is known, and says what the absence means
                 for the score above — which is the part a reader needs. -->
            <div v-else-if="evidence.length === 0" class="report__evidence-empty">
              <p class="report__evidence-empty-title">This run stored no artifacts of any kind.</p>
              <p class="report__gaps-empty">
                Nothing was recorded from your product while it was being tested — no screenshot, no API
                response, nothing to open. Every score on this page therefore rests on reasoning you cannot
                check here.
                <template v-if="RUN_MODE_LABEL[integrity.run_mode] === 'Live'">
                  This was a Live run, so an empty artifact list is not expected and is being tracked as a
                  platform defect rather than as a result about your product.
                </template>
              </p>
            </div>
            <template v-else>
              <!-- Counts by kind before the list. "14 artifacts" says nothing
                   about whether anyone looked at the product; "3 screenshots,
                   11 API responses" says what kind of looking happened. -->
              <p class="report__evidence-summary">
                <span v-for="(entry, index) in evidenceKindCounts" :key="entry.kind">
                  <template v-if="index > 0"> · </template>{{ entry.count }}
                  {{ entry.count === 1 ? entry.label.toLowerCase() : `${entry.label.toLowerCase()}s` }}
                </span>
              </p>

              <!-- The screenshot strip. Screenshots are the one artifact whose
                   entire value is being looked at, and reviewing a run's
                   screenshots is a sweep rather than a series of lookups — so
                   they come out of the accordion and into a strip that can be
                   swept, with the lightbox for a closer look. -->
              <template v-if="imageEvidence.length > 0">
                <ul class="report__thumbs" aria-label="Screenshots captured during this run">
                  <li v-for="(item, index) in thumbnailItems" :key="item.evidence_id">
                    <button
                      type="button"
                      class="report__thumb"
                      :aria-label="`Enlarge ${item.caption || 'screenshot'} (${index + 1} of ${imageEvidence.length})`"
                      @click="openLightbox(index)"
                    >
                      <img
                        v-if="artifactImages[item.evidence_id]"
                        class="report__thumb-image"
                        :src="artifactImages[item.evidence_id]"
                        :alt="item.caption || 'Screenshot captured during this run'"
                      />
                      <span v-else class="report__thumb-placeholder">
                        {{ thumbnailsLoading ? 'Loading…' : 'No preview' }}
                      </span>
                    </button>
                  </li>
                </ul>
                <!-- Disclosed, never silent. A strip that quietly shows the
                     first twelve of forty is the same class of omission this
                     page exists to stop making. -->
                <p v-if="unthumbnailedCount > 0" class="report__gaps-empty">
                  Showing the first {{ THUMBNAIL_LIMIT }} of {{ imageEvidence.length }} screenshots as
                  previews. The remaining {{ unthumbnailedCount }} are listed below and open individually.
                </p>
              </template>

              <ul class="report__evidence-list" aria-labelledby="report-evidence-title">
                <li
                  v-for="item in imageEvidence.length > 0 ? nonImageEvidence : evidence"
                  :key="item.evidence_id"
                  class="report__evidence-item"
                >
                  <button
                    type="button"
                    class="report__evidence-head"
                    :aria-expanded="openEvidenceId === item.evidence_id"
                    :aria-controls="`evidence-body-${item.evidence_id}`"
                    @click="toggleEvidence(item.evidence_id)"
                  >
                    <span class="report__evidence-caption">{{ item.caption || item.evidence_id }}</span>
                    <span class="report__evidence-meta">
                      <!-- The kind, as a name rather than a wire value: a
                           reader can tell a log from an API response before
                           spending a click on it. -->
                      <AppBadge tone="neutral" hide-dot>{{ evidenceKindLabel(item.kind) }}</AppBadge>
                      <span v-if="item.size_bytes">{{ formatBytes(item.size_bytes) }}</span>
                    </span>
                  </button>
                  <div
                    v-if="openEvidenceId === item.evidence_id"
                    :id="`evidence-body-${item.evidence_id}`"
                    class="report__evidence-detail"
                  >
                    <!-- The digest is shown next to the bytes on purpose: it
                         was computed by the control plane over exactly what
                         is rendered below, so a reader can verify the
                         artifact rather than take our word for it. -->
                    <p v-if="item.sha256" class="report__evidence-digest">
                      sha256 <code>{{ item.sha256 }}</code>
                    </p>
                    <p v-if="openEvidenceError" class="report__gaps-empty">{{ openEvidenceError }}</p>
                    <!-- A screenshot is shown, not described. Alt text falls
                         back to the caption the capture recorded, so the
                         artifact is still identified for a reader who cannot
                         see it. -->
                    <img
                      v-else-if="openEvidenceImage"
                      class="report__evidence-image"
                      :src="openEvidenceImage"
                      :alt="item.caption || 'Screenshot captured during this run'"
                    />
                    <p v-else-if="openEvidenceBody === null" class="report__gaps-empty">Loading artifact…</p>
                    <pre v-else class="report__evidence-body" tabindex="0">{{ openEvidenceBody }}</pre>
                  </div>
                </li>
              </ul>
            </template>
          </div>

          <div class="report__integrity-section">
            <!-- Same reason as Comprehension misses above: .report__gaps-list
                 caps at 16rem, and a run with 10 blocked capabilities showed
                 3 of them. The summary strip's "10 blocked" pill is the only
                 other place that number appears, and it is a screen away by
                 the time this list is on screen. -->
            <!-- Grouped before listed. Forty individually-accurate reasons read
                 as forty separate problems; grouped, they are usually three
                 settings changes. -->
            <template v-if="!nothingWasMeasured && gapCauseGroups.length > 0">
              <h3 id="report-gap-causes-title" class="report__integrity-subtitle">Why coverage is low</h3>
              <p class="report__gap-causes-intro">
                {{ recoverableGapCount }} of {{ mappedCapabilityCount }} mapped capabilities could not be
                scored. Grouped by what would unblock them — a capability can be blocked by more than one
                thing and is counted once, under the first that applies. Grouping is inferred from the reason
                text; the exact reason for every capability is listed below.
              </p>

              <!-- Ours before theirs. Every group in this list opens with some
                   version of "nothing on your side", and until they were
                   separated a reader had to read all of them to learn that —
                   under a heading asking why THEIR coverage is low. -->
              <template v-if="platformGapGroups.length > 0">
                <p class="report__gap-causes-owner">
                  {{ platformGapCount }} of these are ours, not yours. Nothing you change to your product
                  affects them.
                </p>
                <ul class="report__gap-causes" aria-labelledby="report-gap-causes-title">
                  <li v-for="group in platformGapGroups" :key="group.id" class="report__gap-cause">
                    <div class="report__gap-cause-head">
                      <span class="report__gap-cause-title">{{ group.title }}</span>
                      <AppBadge tone="neutral" hide-dot>{{ group.count }}</AppBadge>
                    </div>
                    <p class="report__gap-cause-remediation">{{ group.remediation }}</p>
                  </li>
                </ul>
              </template>

              <template v-if="readerGapGroups.length > 0">
                <p class="report__gap-causes-owner">
                  The rest are reachable from your side — a credential, an environment, a scoping decision.
                </p>
                <ul class="report__gap-causes" aria-labelledby="report-gap-causes-title">
                  <li v-for="group in readerGapGroups" :key="group.id" class="report__gap-cause">
                    <div class="report__gap-cause-head">
                      <span class="report__gap-cause-title">{{ group.title }}</span>
                      <AppBadge tone="neutral" hide-dot>{{ group.count }}</AppBadge>
                    </div>
                    <p class="report__gap-cause-remediation">{{ group.remediation }}</p>
                  </li>
                </ul>
              </template>
            </template>

            <h3 id="report-coverage-gaps-title" class="report__integrity-subtitle">
              Coverage gaps
              <MetricInfo metric="coverage_gaps" />
              <span v-if="showGapCount" class="report__integrity-count">{{ coverageGaps.length }}</span>
            </h3>
            <!-- Blocked and soft-removed capabilities appear here — nowhere
                 else on this page — with their reasons named individually
                 (AC3/AC4). -->
            <p v-if="nothingWasMeasured" class="report__gaps-empty">
              Not assessed — this run mapped no capabilities, so nothing was scored and nothing could be
              reported as a gap.
            </p>
            <p v-else-if="coverageGaps.length === 0" class="report__gaps-empty">
              No coverage gaps — every mapped capability scored.
            </p>
            <template v-else>
              <!-- Folded to five. This list was the single largest thing on
                   the page — about 2,300 of a phone report's 5,900 vertical
                   pixels, sitting between the reader and the capability
                   table. The grouped causes above already carry the full
                   totals, so nothing is lost by folding the rows, and the
                   control names the exact number behind it so the collapse
                   never hides an unknown quantity. -->
              <ul class="report__gaps-list" aria-labelledby="report-coverage-gaps-title">
                <li v-for="gap in visibleCoverageGaps" :key="gap.capability_key" class="report__gaps-row">
                  <div class="report__gaps-row-head">
                    <code>{{ gap.capability_key }}</code>
                    <!-- Three-way, not a blocked/else-Excluded pair. "Excluded"
                         is this product's word for a capability a human chose to
                         remove; printing it over one the platform simply never
                         reached tells the customer they made a decision they did
                         not make. -->
                    <AppBadge :tone="gap.status === 'excluded' ? 'neutral' : 'blocked'" hide-dot>
                      {{ GAP_STATUS_LABEL[gap.status] }}
                    </AppBadge>
                  </div>
                  <!-- The human sentence leads where we have one; the string
                       the platform actually recorded is kept underneath for
                       whoever wants it, rather than replaced. -->
                  <p v-if="gap.humanReason" class="report__gaps-reason">{{ gap.humanReason }}</p>
                  <p v-else class="report__gaps-reason">{{ gap.reason }}</p>
                  <p v-if="gap.humanReason" class="report__gaps-raw">
                    Recorded reason: <code>{{ gap.reason }}</code>
                  </p>
                  <!-- Which group above states the fix for this one. Not the
                       fix itself: repeated on every row it is noise, and the
                       grouped section is directly above this list. -->
                  <p class="report__gaps-cause">
                    <span class="report__gaps-cause-label">Cause</span>
                    {{ gap.causeTitle }}
                  </p>
                </li>
              </ul>
              <button
                v-if="hiddenGapCount > 0"
                type="button"
                class="report__gaps-toggle"
                :aria-expanded="gapsExpanded"
                @click="gapsExpanded = !gapsExpanded"
              >
                {{ gapsExpanded ? `Show fewer` : `Show all ${coverageGaps.length}` }}
              </button>
            </template>
          </div>
        </AppCard>

        <!-- All seven dimensions (PRD §6.5) — including the ones this run never
             measured, which are the ones a reader most needs pointed out. -->
        <section id="report-dimensions" class="report__dimensions" aria-label="Dimension breakdown">
          <h2 class="report__section-title">
            Dimension breakdown <MetricInfo metric="not_measured" label="Not measured" />
          </h2>
          <div v-if="nothingWasMeasured" class="report__dimensions-empty">
            Not assessed — this run mapped no capabilities, so no dimension had anything to score.
          </div>
          <template v-else>
            <p
              v-if="unmeasuredWeightPercent !== null && unmeasuredWeightPercent > 0"
              class="report__dimensions-summary"
            >
              This run measured {{ measuredDimensionCount }} of {{ dimensionBreakdown.length }} dimensions.
              The {{ dimensionBreakdown.length - measuredDimensionCount }} it did not measure carry
              {{ unmeasuredWeightPercent }}% of the weighting this score is defined against, and are shown
              below as <strong>Not measured</strong> rather than omitted.
            </p>
            <div class="report__dimensions-grid">
              <!-- UX-3: interactive -> a real <button>, drilling to this run's
                   findings pre-filtered to this dimension (openDimensionFindings).
                   A dimension with no rollup has no findings to drill to, so it
                   renders as a plain card and is not presented as clickable. -->
              <AppCard
                v-for="row in dimensionBreakdown"
                :key="row.dimension"
                :interactive="row.rollup !== null"
                class="report__dimension-card"
                :class="{ 'report__dimension-card--unmeasured': row.rollup === null }"
                :aria-label="row.rollup !== null ? `Open findings filtered to ${row.label}` : undefined"
                @click="row.rollup !== null ? openDimensionFindings(row.rollup) : undefined"
              >
                <div class="report__dimension-head">
                  <span class="report__dimension-label">{{ row.label }}</span>
                  <!-- score-integrity-run-mode (AC1): a dimension rollup's grade
                       is a score-bearing element same as ScoreSurface's grade
                       badge — withheld together with the numeral below. -->
                  <AppBadge
                    v-if="row.rollup !== null && hasValidRunMode"
                    :tone="GRADE_TONE[row.rollup.grade]"
                    hide-dot
                    >{{ row.rollup.grade }}</AppBadge
                  >
                  <AppBadge v-else-if="row.rollup === null" tone="neutral" hide-dot>—</AppBadge>
                </div>
                <template v-if="row.rollup !== null">
                  <div v-if="hasValidRunMode" class="report__dimension-score">
                    {{ Math.round(row.rollup.score) }}
                  </div>
                  <div v-else class="report__dimension-score report__dimension-score--withheld">Withheld</div>
                  <div class="report__dimension-sample">
                    {{ row.rollup.sample_size }}
                    {{ row.rollup.sample_size === 1 ? 'capability' : 'capabilities' }} scored
                  </div>
                </template>
                <template v-else>
                  <div class="report__dimension-score report__dimension-score--unmeasured">Not measured</div>
                  <div class="report__dimension-sample">
                    No capability was scored on this dimension<template v-if="row.weight !== null">
                      — {{ Math.round(row.weight * 100) }}% of the weighting</template
                    >
                  </div>
                </template>
              </AppCard>
            </div>
          </template>
        </section>

        <!-- Drillable capability table (AC5): score -> capability -> click
             through to this run's findings, filtered to that capability. -->
        <section id="report-capabilities" class="report__capabilities" aria-label="Capabilities">
          <div class="report__capabilities-header">
            <h2 class="report__section-title">
              Capabilities <MetricInfo metric="capability_status" />
              <MetricInfo metric="scenarios_run" label="scenario counts" />
            </h2>
            <!-- Two different questions, kept apart: how much of the product
                 this run scored, and how much of that the current filter is
                 showing. Collapsing them into one "8 of 8" is what let a run
                 that scored 8 of 48 capabilities read as complete. -->
            <span class="report__capabilities-count">
              <template v-if="capabilitySearch.trim()">
                Showing {{ filteredCapabilities.length }} of {{ passingCapabilities.length }} scored
              </template>
              <template v-else>
                {{ passingCapabilities.length }} of {{ mappedCapabilityCount }} mapped capabilities
                scored<template v-if="coverageGaps.length > 0">
                  · {{ coverageGaps.length }} not scored</template
                >
              </template>
            </span>
          </div>

          <!-- Once, not once per row. How deeply each capability was exercised
               is the question #174 leaves a reader with, and when the answer is
               "the run never said" it is the same answer for every row — so
               repeating it down the Status column would cost ten lines to say
               one thing. -->
          <p v-if="scenarioCountsUnreported" class="report__capabilities-note">
            This run reported no scenario counts, so how deeply each capability below was exercised is
            unknown. Treat that as unknown, not as zero.
          </p>

          <div v-if="passingCapabilities.length > 0" class="report__capabilities-controls">
            <TextField
              v-model="capabilitySearch"
              label="Filter capabilities"
              hide-label
              type="search"
              placeholder="Filter by name or key"
            />
            <SelectField v-model="sortBy" label="Sort by" hide-label :options="SORT_OPTIONS" />
          </div>

          <EmptyState
            v-if="nothingWasMeasured"
            title="This run assessed nothing"
            description="No capability map was produced, so no capability was tested and no score describes this product. Re-run the project once the run reaches comprehension."
          />
          <EmptyState
            v-else-if="passingCapabilities.length === 0"
            title="No scored capabilities yet"
            description="This run hasn't produced a tested or partially-tested capability. Check Coverage gaps above for what's blocking it."
          />
          <EmptyState
            v-else-if="filteredCapabilities.length === 0"
            title="No capabilities match this filter"
            description="Clear the filter to see all capabilities for this run again."
          >
            <template #action>
              <button type="button" class="report__clear-filter" @click="clearCapabilityFilter">
                Clear filter
              </button>
            </template>
          </EmptyState>
          <AppTable
            v-else
            ariaLabel="Capabilities"
            :columns="CAPABILITY_COLUMNS"
            :rows="filteredCapabilities"
            :row-key="(row: CapabilityReportDto) => row.capability_key"
            stack-below="sm"
            @activate="(row: CapabilityReportDto) => openCapabilityFindings(row)"
          >
            <template #cell-name="{ row }">
              <div class="report__capability-name-cell">
                <!-- A real link, not only an activatable row. The row hop has
                     always worked with a mouse and with Enter, but it could
                     not be middle-clicked, copied, or opened in a new tab —
                     and a capability's filtered findings list is exactly the
                     kind of URL a reader wants to send to someone else. -->
                <!-- Only a link when there is a run to link into. Resolving
                     a named route with an empty `runId` throws at render
                     time, not on click, so a report opened without one would
                     take the whole table down with it. -->
                <RouterLink
                  v-if="runId"
                  class="report__capability-name"
                  :to="capabilityFindingsTarget(row as CapabilityReportDto)"
                  @click.stop
                >
                  {{ (row as CapabilityReportDto).name }}
                </RouterLink>
                <span v-else class="report__capability-name">{{ (row as CapabilityReportDto).name }}</span>
                <code class="report__capability-key">{{ (row as CapabilityReportDto).capability_key }}</code>
              </div>
            </template>
            <template #cell-criticality="{ row }">
              {{ capitalize((row as CapabilityReportDto).criticality) }}
            </template>
            <template #cell-status="{ row }">
              <div class="report__capability-status-cell">
                <AppBadge :tone="(row as CapabilityReportDto).status === 'tested' ? 'pass' : 'warn'" hide-dot>
                  {{ capitalize((row as CapabilityReportDto).status) }}
                </AppBadge>
                <!-- The badge's evidence, on the line under the badge. Not a
                     second badge and not a second column: this explains the
                     word above it, and the adjacency is the point. Absent
                     entirely when there is nothing row-specific to say. -->
                <span
                  v-if="capabilityDepthLabel(row as CapabilityReportDto)"
                  class="report__capability-depth"
                >
                  {{ capabilityDepthLabel(row as CapabilityReportDto) }}
                </span>
              </div>
            </template>
            <template #cell-score="{ row }">
              <!-- score-integrity-run-mode (AC1): a per-capability score+grade
                   is the same score-bearing element ScoreSurface withholds —
                   falls back to the same "—" a null score already renders,
                   rather than a distinct string, since either way this cell
                   is disclosing "no score here." -->
              <span v-if="hasValidRunMode && (row as CapabilityReportDto).score != null">
                {{ Math.round((row as CapabilityReportDto).score!) }} ·
                {{ (row as CapabilityReportDto).grade }}
              </span>
              <span v-else>—</span>
            </template>
          </AppTable>
        </section>

        <!-- Methodology & limitations (FR-6.5). Last, per FR-6.1's report
             order, and deliberately not collapsible: a <details> here would
             let the one section that says what the report cannot support
             default to closed, which is indistinguishable from not shipping
             it. Everything below is rendered from the backend's computed
             block so this page and report.json make the same claim. -->
        <section
          id="report-methodology"
          class="report__methodology"
          aria-labelledby="report-methodology-title"
        >
          <h2 id="report-methodology-title" class="report__section-title">Methodology &amp; limitations</h2>

          <template v-if="methodology">
            <p class="report__methodology-lede">{{ unevaluatedDimensionSentence }}</p>

            <div class="report__methodology-block">
              <h3 class="report__integrity-subtitle">What this run evaluated</h3>
              <dl class="report__methodology-dimensions">
                <div
                  v-for="row in methodology.dimensions_evaluated"
                  :key="row.dimension"
                  class="report__methodology-dimension"
                >
                  <dt>{{ row.label }}</dt>
                  <dd>
                    {{ row.sample_size }}
                    {{ row.sample_size === 1 ? 'capability' : 'capabilities' }} scored ·
                    {{ row.weight_percent }}% of the weighting
                  </dd>
                </div>
                <div
                  v-for="row in methodology.dimensions_not_evaluated"
                  :key="row.dimension"
                  class="report__methodology-dimension report__methodology-dimension--unevaluated"
                >
                  <dt>{{ row.label }}</dt>
                  <dd>Not evaluated · {{ row.weight_percent }}% of the weighting</dd>
                </div>
                <!-- Its own row style, not the unevaluated one. Rendering these
                     identically is what made a correct report look like it had
                     a hole in it. -->
                <div
                  v-for="row in methodology.dimensions_not_applicable ?? []"
                  :key="row.dimension"
                  class="report__methodology-dimension report__methodology-dimension--inapplicable"
                >
                  <dt>{{ row.label }}</dt>
                  <dd>
                    Does not exist for this product · {{ row.weight_percent }}% of the weighting, which no run
                    can earn here
                  </dd>
                </div>
              </dl>
            </div>

            <!-- Coverage and recall side by side with their arithmetic shown.
                 Two percentages that look alike and divide by different sets
                 is precisely the confusion §6.4.1 warns about, so each states
                 its own numerator and denominator in words. -->
            <div class="report__methodology-block">
              <h3 class="report__integrity-subtitle">How coverage and recall were computed</h3>
              <div class="report__methodology-bases">
                <div class="report__methodology-basis">
                  <span class="report__methodology-basis-label">Coverage</span>
                  <span class="report__methodology-basis-value">{{ methodology.coverage.percent }}%</span>
                  <span class="report__methodology-basis-math">
                    {{ methodology.coverage.numerator }} ÷ {{ methodology.coverage.denominator }}
                  </span>
                  <p class="report__methodology-basis-prose">
                    Numerator: {{ methodology.coverage.numerator_label }}.<br />
                    Denominator: {{ methodology.coverage.denominator_label }}.
                  </p>
                </div>
                <div class="report__methodology-basis">
                  <span class="report__methodology-basis-label">Recall estimate</span>
                  <span class="report__methodology-basis-value">{{ methodology.recall.percent }}%</span>
                  <span class="report__methodology-basis-math">
                    {{ methodology.recall.numerator }} ÷ {{ methodology.recall.denominator }}
                  </span>
                  <p class="report__methodology-basis-prose">
                    Numerator: {{ methodology.recall.numerator_label }}.<br />
                    Denominator: {{ methodology.recall.denominator_label }}.
                  </p>
                </div>
              </div>
            </div>

            <div class="report__methodology-block">
              <h3 class="report__integrity-subtitle">What stands behind the findings</h3>
              <p v-if="methodology.finding_provenance.length === 0" class="report__gaps-empty">
                This run produced no findings, so there is nothing here to attribute.
              </p>
              <ul v-else class="report__methodology-provenance">
                <li
                  v-for="row in methodology.finding_provenance"
                  :key="row.source"
                  class="report__methodology-provenance-row"
                >
                  <AppBadge :tone="row.basis === 'reproduced' ? 'pass' : 'warn'" hide-dot>
                    {{ row.count }}
                  </AppBadge>
                  <span>{{ PROVENANCE_BASIS_LABEL[row.basis] ?? row.basis }}</span>
                  <code>{{ row.source }}</code>
                </li>
              </ul>
            </div>

            <div class="report__methodology-block">
              <h3 class="report__integrity-subtitle">Limitations</h3>
              <ul class="report__methodology-limitations">
                <li
                  v-for="limitation in methodology.limitations"
                  :key="limitation.id"
                  class="report__methodology-limitation"
                >
                  <span class="report__methodology-limitation-title">{{ limitation.title }}</span>
                  <p class="report__methodology-limitation-detail">{{ limitation.detail }}</p>
                </li>
              </ul>
            </div>
          </template>

          <!-- No methodology block on the payload: an older report, from
               before the platform computed one. Saying so is the honest
               render — a blank section would read as a report with no limits
               to declare. -->
          <p v-else class="report__gaps-empty">
            This run predates the Methodology &amp; limitations block, so the platform cannot state what it
            did not measure or how coverage and recall were computed for it. Re-run the project to get a
            report that discloses its own limits.
          </p>
        </section>
      </div>
    </div>

    <!-- Outside the layout: a lightbox is a page-level surface, and AppModal
         teleports it to <body> anyway. Mounted unconditionally so its focus
         restore has somewhere to return to. -->
    <EvidenceLightbox
      :open="lightboxOpen"
      :items="imageEvidence"
      :index="lightboxIndex"
      :src="lightboxSrc"
      :error-message="lightboxError"
      @close="lightboxOpen = false"
      @update:index="setLightboxIndex"
    />
  </section>
</template>

<style scoped>
/* Wider than the old 64rem because the rail now takes a column of its own —
   the reading measure of the report body itself is unchanged. */
.report {
  max-width: 76rem;
  margin: 0 auto;
  padding: var(--space-8) var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}

.report__layout {
  display: grid;
  grid-template-columns: 12rem minmax(0, 1fr);
  gap: var(--space-8);
  align-items: start;
}

.report__main {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  /* `minmax(0, 1fr)` above plus this: without both, a wide <pre> of captured
     bytes blows the grid track out and the whole page scrolls sideways. */
  min-width: 0;
}

/* The rail becomes a horizontal strip above the body below this width (see
   ReportRail.vue's matching rule and the note there on why it is `lg` and not
   the shell's own `md` collapse point), so the grid folds to a single column.
   1024px = --breakpoint-lg; see tokens.css on the literal. */
@media (max-width: 1024px) {
  .report__layout {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-4);
  }
}

.report__score-anchor {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  /* The rail scrolls a section to the top of the viewport; on mobile the
     rail itself is pinned there, so without this the heading it scrolled to
     lands underneath it. */
  scroll-margin-top: var(--space-12);
}

.report__score-unevidenced {
  margin-bottom: var(--space-3);
}

.report__score-glossary {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-text-faint);
}

.report__score-glossary-label {
  margin-right: var(--space-1);
}

/* `flex-wrap: wrap` is what .dashboard__header and .capmap__header already
   do; this header was the one that did not, and it showed. "Export
   report.json" will not shrink below its label, so with nowrap the flex row
   stayed wider than the viewport and the button was cut off by the shell's
   clipping — its right edge sat at 394px inside a 390px iPhone and at 394px
   inside a 375px one, i.e. 19px of it simply gone, with no horizontal scroll
   to reach it (documentElement.scrollWidth stayed at the viewport width).
   The only way to export a report from a phone was unreachable. */
.report__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-4);
}

/* Wraps rather than shrinking: both controls carry words, and a narrow header
 * that squeezed them would truncate "Export report.json" into something that
 * no longer names the file it produces. */
.report__header-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--space-3);
}

.report__title {
  font-size: var(--text-xl);
  font-weight: var(--weight-bold);
  color: var(--color-text);
}

.report__subtitle {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.report__subtitle code {
  font-family: var(--font-mono);
}

.report__loading {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

/* Neutral, not danger: this is a considered outcome, and colouring it red
 * would make an honest refusal look like a malfunction. */
.report__withheld {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-5);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface-sunken);
}

.report__withheld-title {
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.report__withheld-body {
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text-muted);
  max-width: 62ch;
}

/* The one line on this screen that says what the operator can actually do
 * about it — full-strength text, not the muted body colour. */
.report__withheld-reason {
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text);
  max-width: 62ch;
  padding-left: var(--space-3);
  border-left: 2px solid var(--color-border-strong, var(--color-border));
}

.report__withheld-link {
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-accent);
}

/* A page section heading was one pixel from the subsection heading below
 * it and shared its weight and colour, so the hierarchy existed in the
 * markup and nowhere on screen. --text-md (16px) puts real distance
 * between a section and both the 13px body text and the subsections
 * under it, without reaching for the 20px display size this dense a
 * layout would not carry. */
.report__section-title {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-md);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

/* Every rail target. The rail scrolls a section to the top of the viewport,
   and on mobile the rail itself is pinned there — without this the heading
   it just scrolled to lands underneath the strip that scrolled to it. The
   anchors are also focused programmatically (see ReportRail's jumpTo), so
   they must not draw a focus ring: focus here is a reading position, not an
   interaction. */
#report-score,
#report-top-finding,
#report-integrity,
#report-dimensions,
#report-capabilities,
#report-evidence-title,
#report-coverage-gaps-title {
  scroll-margin-top: var(--space-12);
}

#report-score:focus,
#report-top-finding:focus,
#report-integrity:focus,
#report-dimensions:focus,
#report-capabilities:focus,
#report-evidence-title:focus,
#report-coverage-gaps-title:focus {
  outline: none;
}

/* --- Top finding ----------------------------------------------------------- */

.report__top-finding-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
}

.report__top-finding-label {
  flex: none;
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  color: var(--color-text-faint);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.report__top-finding-title {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-text);
  overflow-wrap: anywhere;
}

.report__top-finding-cta {
  flex: none;
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-accent);
}

/* --- Score Integrity ----------------------------------------------------- */

.report__integrity-withheld {
  margin-bottom: var(--space-4);
}

.report__integrity-facts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-5);
  margin: 0 0 var(--space-4);
}

.report__integrity-fact {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.report__integrity-fact dt {
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  color: var(--color-text-faint);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.report__integrity-fact dd {
  margin: 0;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  color: var(--color-text);
}

.report__integrity-fact code {
  font-family: var(--font-mono);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}

.report__integrity-budget-amounts {
  font-variant-numeric: tabular-nums;
  color: var(--color-text-muted);
  font-size: var(--text-xs);
}

.report__integrity-section {
  padding-top: var(--space-4);
  border-top: var(--border-hairline);
  margin-top: var(--space-4);
}

.report__integrity-section:first-of-type {
  margin-top: 0;
}

/* Subordinate to .report__section-title above by treatment, not only by one
 * pixel of size — the two used to differ by 13px vs 14px at the same weight
 * and colour, which is a hierarchy a reader cannot see. This is the same
 * uppercase/letter-spaced/muted treatment FindingDetailPage.vue already gives
 * its field labels, so the app has one way of saying "this names the block
 * beneath it" rather than two that nearly match. */
.report__integrity-subtitle {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
  margin-bottom: var(--space-2);
}

/* Deliberately quieter than the heading it sits beside: it is a scale cue
   for the list below, not a metric competing with the summary strip's own
   Coverage/Recall figures. */
.report__integrity-count {
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  color: var(--color-text-muted);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-full);
  padding: 0 var(--space-2);
  line-height: 1.25rem;
}

.report__edit-counts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}

.report__edit-detail {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  max-height: 12rem;
  overflow-y: auto;
  list-style: none;
}

.report__edit-detail-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) 0;
  font-size: var(--text-sm);
}

.report__edit-detail-row code {
  font-family: var(--font-mono);
  color: var(--color-text-muted);
}

.report__edit-detail-actor {
  color: var(--color-text-muted);
  font-size: var(--text-xs);
}

.report__gaps-empty {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

/* --- Methodology & limitations (FR-6.5) ---------------------------------
 * Deliberately plain: no card, no accent, no collapse. This section is a
 * disclosure, and styling it as a callout would let a reader classify it as
 * decoration and skip it. It reads as part of the report body because it is.
 */
.report__methodology {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  scroll-margin-top: var(--space-8);
}

.report__methodology-lede {
  font-size: var(--text-sm);
  color: var(--color-text);
  line-height: var(--leading-normal);
  max-width: 68ch;
}

.report__methodology-block {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.report__methodology-dimensions {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
}

.report__methodology-dimension {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: baseline;
  font-size: var(--text-sm);
  padding: var(--space-1) 0;
  border-bottom: 1px solid var(--color-border-subtle, var(--color-border));
}

.report__methodology-dimension dt {
  flex: 1 1 16rem;
  color: var(--color-text);
}

.report__methodology-dimension dd {
  margin: 0;
  color: var(--color-text-muted);
  font-variant-numeric: tabular-nums;
}

/* Set apart by a dashed edge rather than by low contrast — an unevaluated
   dimension is carrying real weight in the score, and dimming it to the point
   of being skippable is the opposite of what this row is for. */
.report__methodology-dimension--inapplicable {
  color: var(--color-text-subtle, var(--color-text-muted));
}

.report__methodology-dimension--unevaluated {
  border-bottom-style: dashed;
}

.report__methodology-bases {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr));
  gap: var(--space-4);
}

.report__methodology-basis {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.report__methodology-basis-label {
  font-size: var(--text-xs);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
}

.report__methodology-basis-value {
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
  font-variant-numeric: tabular-nums;
  color: var(--color-text);
}

.report__methodology-basis-math {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
  color: var(--color-text-muted);
}

.report__methodology-basis-prose {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  line-height: var(--leading-normal);
  max-width: 52ch;
}

.report__methodology-provenance,
.report__methodology-limitations {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  list-style: none;
  margin: 0;
  padding: 0;
}

.report__methodology-provenance-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  color: var(--color-text);
}

.report__methodology-limitation {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding-left: var(--space-3);
  border-left: 2px solid var(--color-border);
}

.report__methodology-limitation-title {
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.report__methodology-limitation-detail {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  line-height: var(--leading-normal);
  max-width: 68ch;
}

.report__withheld-methodology {
  margin-top: var(--space-2);
}

/* No max-height. These two lists exist to disclose what the run did not
 * cover, and capping them at 16rem meant a run with 18 comprehension misses
 * showed 6 and one with 10 coverage gaps showed 3 — the surface whose entire
 * job is naming what was missed, itself under-reporting by two thirds. The
 * counts added to each heading say how many there are; removing the box is
 * what makes them all reachable without a scroll gesture nothing advertises.
 * Same reasoning as AppTable.vue's scroll container, which this matches. */
.report__gaps-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  list-style: none;
}

/* --- Why coverage is low --------------------------------------------------
 * Deliberately not inside the 16rem-capped scroller the individual gap list
 * uses: this block is short by construction (at most one row per cause) and
 * is the part a reader is meant to act on, so it is never the thing that
 * scrolls out of sight. */
.report__gap-causes-intro {
  margin: 0 0 var(--space-3);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text-muted);
  max-width: 72ch;
}

/* The line that separates whose problem the group below is. Weighted rather
 * than coloured: it is a structural claim about the list, not a severity. */
.report__gap-causes-owner {
  margin: 0 0 var(--space-2);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  line-height: var(--leading-normal);
  color: var(--color-text);
  max-width: 72ch;
}

.report__gap-causes {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  list-style: none;
  margin: 0 0 var(--space-5);
  padding: 0;
}

.report__gap-cause {
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
}

.report__gap-cause-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: var(--space-1);
}

.report__gap-cause-title {
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-text);
}

.report__gap-cause-remediation {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text-muted);
}

/* A stacked block rather than a single wrapped line: each gap now carries a
   reason and a remediation, and running them together on one row made the
   key, the badge, the sentence and the fix indistinguishable from each
   other at a glance. */
.report__gaps-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-md);
}

.report__gaps-row-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.report__gaps-row code {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
}

.report__gaps-reason {
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  min-width: 0;
  overflow-wrap: anywhere;
}

/* The string the platform recorded, kept but demoted — it is there for
   whoever wants it and should not compete with the sentence above it. */
.report__gaps-raw {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-text-faint);
  overflow-wrap: anywhere;
}

/* One line, inline — a row's cause is a pointer to the grouped section
   above, not a second explanation competing with it. */
.report__gaps-cause {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.report__gaps-cause-label {
  flex: none;
  font-size: var(--text-2xs);
  font-weight: var(--weight-semibold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-faint);
}

.report__gaps-toggle {
  align-self: flex-start;
  margin-top: var(--space-2);
  padding: var(--space-1) var(--space-3);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-full);
  background: var(--color-surface);
  font-size: var(--text-sm);
  color: var(--color-text);
  cursor: pointer;
}

.report__gaps-toggle:hover {
  background: var(--color-surface-sunken);
}

.report__gaps-toggle:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

/* --- Captured evidence: kinds, thumbnails, empty state -------------------- */

.report__evidence-summary {
  margin: 0 0 var(--space-3);
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  font-variant-numeric: tabular-nums;
}

.report__evidence-empty {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-4);
  border: 1px dashed var(--color-warn);
  border-radius: var(--radius-md);
  background: var(--color-warn-wash);
}

.report__evidence-empty-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-warn-text);
}

/* auto-fill rather than a fixed count: the strip should hold as many
   previews as the column can fit, and stay a strip at 360px rather than
   becoming one thumbnail per row. */
.report__thumbs {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(7.5rem, 1fr));
  gap: var(--space-2);
  margin: 0 0 var(--space-3);
  padding: 0;
  list-style: none;
}

.report__thumb {
  display: block;
  width: 100%;
  aspect-ratio: 4 / 3;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  cursor: pointer;
}

.report__thumb:hover {
  border-color: var(--color-accent);
}

.report__thumb:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

.report__thumb-image {
  width: 100%;
  height: 100%;
  /* `cover` on a thumbnail crops the top-left of a screenshot, which is
     usually chrome; `contain` keeps the whole frame recognisable, which is
     the only reason to render it small in the first place. */
  object-fit: contain;
  display: block;
}

.report__thumb-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  font-size: var(--text-xs);
  color: var(--color-text-faint);
}

.report__evidence-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  list-style: none;
}

.report__evidence-item {
  background: var(--color-surface-sunken);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.report__evidence-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  width: 100%;
  padding: var(--space-2) var(--space-3);
  background: none;
  border: 0;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.report__evidence-caption {
  min-width: 0;
  overflow-wrap: anywhere;
}

.report__evidence-meta {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--color-text-muted);
  font-size: var(--text-sm);
}

.report__evidence-detail {
  padding: 0 var(--space-3) var(--space-3);
}

.report__evidence-digest {
  color: var(--color-text-muted);
  font-size: var(--text-sm);
  margin-bottom: var(--space-2);
  overflow-wrap: anywhere;
}

.report__evidence-digest code {
  font-family: var(--font-mono);
}

/* The artifact is rendered as preformatted text, never as markup: these
   bytes came from the product under test, and this page is not the place to
   let a tested product decide how our own console renders. */
/* Scales to the column rather than scrolling it sideways, and carries a border
   because a screenshot of a light UI on a light surface has no edge of its
   own. Deliberately no max-height — a full-page capture is tall on purpose,
   and boxing it would hide most of the artifact a reader opened it to see. */
.report__evidence-image {
  display: block;
  width: 100%;
  height: auto;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
}

.report__evidence-body {
  max-height: 24rem;
  overflow: auto;
  padding: var(--space-3);
  background: var(--color-surface);
  border-radius: var(--radius-md);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.report__misses-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  list-style: none;
}

.report__misses-row {
  padding: var(--space-2) var(--space-3);
  background: var(--color-surface-sunken);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  color: var(--color-text);
  overflow-wrap: anywhere;
}

/* --- Dimension breakdown --------------------------------------------------- */

.report__dimensions {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.report__dimensions-empty {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.report__dimensions-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
  gap: var(--space-4);
}

.report__dimension-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}

.report__dimension-label {
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-text-muted);
}

.report__dimension-score {
  font-size: var(--text-xl);
  font-weight: var(--weight-bold);
  color: var(--color-text);
  font-variant-numeric: tabular-nums;
}

.report__dimension-score--withheld {
  font-size: var(--text-base);
  font-weight: var(--weight-medium);
  color: var(--color-text-faint);
}

.report__dimension-sample {
  font-size: var(--text-xs);
  color: var(--color-text-faint);
}

.report__dimensions-summary {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  line-height: var(--leading-normal);
  max-width: 68ch;
}

/* An unmeasured dimension is deliberately still a full card in the same
 * grid, not a footnote or a dimmed-to-invisible row: it is carrying real
 * weight in the score above it, and the reader's job is to notice that.
 * It is set apart by a dashed edge rather than by low contrast, so it reads
 * as "this slot is empty" instead of "this is less important". */
.report__dimension-card--unmeasured {
  border-style: dashed;
  background: var(--color-surface-sunken);
}

.report__dimension-score--unmeasured {
  font-size: var(--text-base);
  font-weight: var(--weight-medium);
  color: var(--color-warn-text);
}

/* --- Capability table -------------------------------------------------- */

.report__capabilities {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.report__capabilities-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.report__capabilities-count {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  font-variant-numeric: tabular-nums;
}

.report__capabilities-controls {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.report__capabilities-controls > * {
  flex: 1 1 14rem;
  min-width: 0;
}

.report__capability-name-cell {
  display: flex;
  flex-direction: column;
  gap: 0;
  min-width: 0;
}

/* Underlined only on hover/focus: the whole row is already activatable, so
   48 permanently-underlined names would read as 48 competing calls to
   action rather than as a table. */
.report__capability-name {
  color: var(--color-text);
  font-weight: var(--weight-medium);
  text-decoration: none;
}

.report__capability-name:hover,
.report__capability-name:focus-visible {
  color: var(--color-accent);
  text-decoration: underline;
}

.report__capability-key {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  overflow-wrap: anywhere;
}

.report__capabilities-note {
  margin: 0 0 var(--space-3);
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  max-width: 60ch;
}

.report__capability-status-cell {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-1);
  min-width: 0;
}

.report__capability-depth {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  /* The label can reach "12 scenarios · inferred" in a 10rem column. Wrapping
     is correct here — truncating would hide the half that says the score was
     reasoned rather than observed. */
  overflow-wrap: anywhere;
}

.report__clear-filter {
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

.report__clear-filter:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.report__clear-filter:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}
</style>
