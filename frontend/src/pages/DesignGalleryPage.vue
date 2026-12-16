<script setup lang="ts">
// /_design — the living style guide. Every primitive renders here in its
// default, hover, focus, disabled and error states side by side (interactive
// states are reproduced statically via each primitive's `forceState` prop —
// see AppButton.vue's comment — so they're all visible on one page without a
// script driving pointer/keyboard events). This route is public (no auth)
// and hidden from the sidebar nav; it exists purely as documentation and a
// regression fixture. Screens compose the primitives shown here — see
// frontend/README-design.md — they never restyle them.
import AppBadge from '../components/AppBadge.vue'
import SeverityBadge from '../components/SeverityBadge.vue'
import AppCard from '../components/AppCard.vue'
import AppCheckbox from '../components/AppCheckbox.vue'
import AppModal from '../components/AppModal.vue'
import AppShell from '../components/AppShell.vue'
import AppTable, { type TableColumn } from '../components/AppTable.vue'
import AppToast from '../components/AppToast.vue'
import AppButton from '../components/AppButton.vue'
import AppWordmark from '../components/AppWordmark.vue'
import BriefDownloadButton from '../components/BriefDownloadButton.vue'
import { type BriefDocument } from '../utils/brief'
import EmptyState from '../components/EmptyState.vue'
import ErrorBanner from '../components/ErrorBanner.vue'
import InlineNotice from '../components/InlineNotice.vue'
import KeyboardHint from '../components/KeyboardHint.vue'
import LoadingSkeleton from '../components/LoadingSkeleton.vue'
import SelectField from '../components/SelectField.vue'
import StatusDot, { type Status } from '../components/StatusDot.vue'
import TextField from '../components/TextField.vue'

const statuses: Status[] = ['pass', 'warn', 'fail', 'blocked', 'untested']

const tableColumns: TableColumn[] = [
  { key: 'capability', label: 'Capability' },
  { key: 'status', label: 'Status', width: '9rem' },
  { key: 'coverage', label: 'Coverage', align: 'right', width: '6rem' },
]

interface SampleRow {
  [key: string]: unknown
  id: string
  capability: string
  status: Status
  coverage: string
}

const tableRows: SampleRow[] = [
  { id: 'row-1', capability: 'Checkout — apply promo code', status: 'pass', coverage: '100%' },
  { id: 'row-2', capability: 'Checkout — expired card retry', status: 'warn', coverage: '82%' },
  { id: 'row-3', capability: 'Auth — password reset email', status: 'fail', coverage: '64%' },
  { id: 'row-4', capability: 'Billing — Stripe webhook replay', status: 'blocked', coverage: '—' },
  { id: 'row-5', capability: 'Search — typo-tolerant query', status: 'untested', coverage: '—' },
]

const selectOptions = [
  { value: 'step1', label: 'step@1' },
  { value: 'step2', label: 'step@2' },
  { value: 'weighted1', label: 'weighted@1' },
]
// A brief small enough to read in the gallery but exercising every block kind
// the serializer supports, so a change to one of them shows up here.
function galleryBrief(): BriefDocument {
  return {
    title: 'Example brief',
    facts: [{ label: 'Run', value: 'run_example' }],
    scope: '2 of 47 findings, selected by hand.',
    sections: [
      {
        heading: 'Summary',
        blocks: [
          { kind: 'table', headers: ['Severity', 'Count'], rows: [['High', '2']] },
          { kind: 'list', ordered: true, items: ['Open /checkout', 'Enter SAVE10'] },
        ],
      },
    ],
  }
}
</script>

<template>
  <div class="gallery">
    <header class="gallery__intro">
      <AppWordmark />
      <h1 class="gallery__title">Design system gallery</h1>
      <p class="gallery__lede">
        Every token and primitive this product renders with — tokens live in
        <code>src/styles/tokens.css</code>, documented in <code>frontend/README-design.md</code>. Screens
        compose what's below; they never restyle it.
      </p>
    </header>

    <!-- Wordmark ---------------------------------------------------------- -->
    <section class="gallery__section" aria-labelledby="gallery-wordmark">
      <h2 id="gallery-wordmark" class="gallery__section-title">Wordmark</h2>
      <div class="gallery__row">
        <div class="gallery__example">
          <p class="gallery__example-label">Full</p>
          <AppWordmark />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">Mark only (collapsed sidebar)</p>
          <AppWordmark mark-only />
        </div>
      </div>
    </section>

    <!-- Color & status ------------------------------------------------------ -->
    <section class="gallery__section" aria-labelledby="gallery-status">
      <h2 id="gallery-status" class="gallery__section-title">StatusDot &amp; Badge</h2>
      <p class="gallery__section-note">
        Five treatments, each a distinct hue <em>and</em> shape. <code>blocked</code> is violet and octagonal
        — never green, never mistaken for <code>pass</code> at a glance.
      </p>
      <div class="gallery__row">
        <div v-for="status in statuses" :key="status" class="gallery__example">
          <p class="gallery__example-label">{{ status }}</p>
          <div class="gallery__stack">
            <StatusDot :status="status" size="md" />
            <StatusDot :status="status" size="sm" />
            <AppBadge :tone="status">{{ status }}</AppBadge>
          </div>
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">neutral / accent (non-status tags)</p>
          <div class="gallery__stack gallery__stack--row">
            <AppBadge tone="neutral">draft</AppBadge>
            <AppBadge tone="accent">new</AppBadge>
          </div>
        </div>
        <div class="gallery__example">
          <!-- Severity is its own axis, not a status, and it was the one
               primitive this gallery did not show — which is how `medium`
               spent so long wearing the interactive accent beside it without
               anyone seeing the two side by side. Shown next to `accent`
               deliberately: that adjacency is the check. -->
          <p class="gallery__example-label">severity (its own scale — never the accent)</p>
          <div class="gallery__stack gallery__stack--row">
            <SeverityBadge severity="critical" />
            <SeverityBadge severity="high" />
            <SeverityBadge severity="medium" />
            <SeverityBadge severity="low" />
          </div>
        </div>
      </div>
    </section>

    <!-- Buttons --------------------------------------------------------- -->
    <section class="gallery__section" aria-labelledby="gallery-buttons">
      <h2 id="gallery-buttons" class="gallery__section-title">Button</h2>
      <div
        v-for="variant in ['primary', 'secondary', 'ghost', 'danger'] as const"
        :key="variant"
        class="gallery__row"
      >
        <div class="gallery__example">
          <p class="gallery__example-label">{{ variant }} — default</p>
          <AppButton :variant="variant">Run capability</AppButton>
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">{{ variant }} — hover</p>
          <AppButton :variant="variant" force-state="hover">Run capability</AppButton>
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">{{ variant }} — focus</p>
          <AppButton :variant="variant" force-state="focus">Run capability</AppButton>
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">{{ variant }} — disabled</p>
          <AppButton :variant="variant" disabled>Run capability</AppButton>
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">{{ variant }} — loading</p>
          <AppButton :variant="variant" loading>Run capability</AppButton>
        </div>
      </div>
    </section>

    <!-- BriefDownloadButton ------------------------------------------------ -->
    <section class="gallery__section" aria-labelledby="gallery-brief-download">
      <h2 id="gallery-brief-download" class="gallery__section-title">BriefDownloadButton</h2>
      <p class="gallery__section-note">
        The one download control, on all five report surfaces. It always produces a tool-neutral
        <code>.md</code> brief — there is no format picker, because a second format is a second place for the
        two to disagree. The count in the label appears only when the reader has made a selection, so the
        button says what it is about to do before it is pressed.
      </p>
      <div class="gallery__row">
        <div class="gallery__example">
          <p class="gallery__example-label">default</p>
          <BriefDownloadButton :build="galleryBrief" filename="example-brief" />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">with a selection</p>
          <BriefDownloadButton :build="galleryBrief" filename="example-brief" label="Download brief (3)" />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">custom label</p>
          <BriefDownloadButton :build="galleryBrief" filename="example-brief" label="Download run history" />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">disabled</p>
          <BriefDownloadButton :build="galleryBrief" filename="example-brief" disabled />
        </div>
      </div>
    </section>

    <!-- TextField --------------------------------------------------------- -->
    <section class="gallery__section" aria-labelledby="gallery-text-field">
      <h2 id="gallery-text-field" class="gallery__section-title">TextField</h2>
      <div class="gallery__row">
        <div class="gallery__example">
          <p class="gallery__example-label">default</p>
          <TextField label="Project name" model-value="" placeholder="acme-web" />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">hover</p>
          <TextField label="Project name" model-value="" placeholder="acme-web" force-state="hover" />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">focus</p>
          <TextField label="Project name" model-value="acme-web" force-state="focus" />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">disabled</p>
          <TextField label="Project name" model-value="acme-web" disabled />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">error</p>
          <TextField
            label="Staging URL"
            model-value="not-a-url"
            error="Enter a full URL, including https://."
          />
        </div>
      </div>
    </section>

    <!-- SelectField --------------------------------------------------------- -->
    <section class="gallery__section" aria-labelledby="gallery-select">
      <h2 id="gallery-select" class="gallery__section-title">Select</h2>
      <div class="gallery__row">
        <div class="gallery__example">
          <p class="gallery__example-label">default</p>
          <SelectField label="Scoring strategy" model-value="step1" :options="selectOptions" />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">hover</p>
          <SelectField
            label="Scoring strategy"
            model-value="step1"
            :options="selectOptions"
            force-state="hover"
          />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">focus</p>
          <SelectField
            label="Scoring strategy"
            model-value="step1"
            :options="selectOptions"
            force-state="focus"
          />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">disabled</p>
          <SelectField label="Scoring strategy" model-value="step1" :options="selectOptions" disabled />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">error</p>
          <SelectField
            label="Weighting profile"
            model-value=""
            placeholder="Choose a profile"
            :options="selectOptions"
            error="A weighting profile is required to start a run."
          />
        </div>
      </div>
    </section>

    <!-- Checkbox --------------------------------------------------------- -->
    <section class="gallery__section" aria-labelledby="gallery-checkbox">
      <h2 id="gallery-checkbox" class="gallery__section-title">Checkbox</h2>
      <div class="gallery__row">
        <div class="gallery__example">
          <p class="gallery__example-label">default</p>
          <AppCheckbox label="I attest this target is a non-production environment" :model-value="false" />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">hover</p>
          <AppCheckbox
            label="I attest this target is a non-production environment"
            :model-value="false"
            force-state="hover"
          />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">focus</p>
          <AppCheckbox
            label="I attest this target is a non-production environment"
            :model-value="true"
            force-state="focus"
          />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">checked, with hint</p>
          <AppCheckbox
            label="I attest this target is a non-production environment"
            :model-value="true"
            hint="The platform only tests non-production environments."
          />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">disabled</p>
          <AppCheckbox
            label="I attest this target is a non-production environment"
            :model-value="false"
            disabled
          />
        </div>
      </div>
    </section>

    <!-- Card --------------------------------------------------------- -->
    <section class="gallery__section" aria-labelledby="gallery-card">
      <h2 id="gallery-card" class="gallery__section-title">Card</h2>
      <div class="gallery__row">
        <div class="gallery__example">
          <p class="gallery__example-label">static</p>
          <AppCard>
            <template #header><strong>acme-web</strong><AppBadge tone="pass">Grade A</AppBadge></template>
            <!-- Illustrative only — never a bare score. CONVENTIONS.md
                 invariant 7 requires coverage % AND the recall estimate
                 attached to every rendered score; the real thing renders
                 through ScoreSurface.vue, never this ad-hoc sentence. -->
            Score 91 · Coverage 96% · Recall 89%.
          </AppCard>
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">interactive — hover</p>
          <AppCard interactive force-state="hover">
            <template #header><strong>acme-api</strong><AppBadge tone="warn">Grade C</AppBadge></template>
            Score 71 · Coverage 88% · Recall 74%.
          </AppCard>
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">interactive — focus</p>
          <AppCard interactive force-state="focus">
            <template #header><strong>acme-cli</strong><AppBadge tone="blocked">Blocked</AppBadge></template>
            2 capabilities blocked on missing seed data.
          </AppCard>
        </div>
      </div>
    </section>

    <!-- Table --------------------------------------------------------- -->
    <section class="gallery__section" aria-labelledby="gallery-table">
      <h2 id="gallery-table" class="gallery__section-title">Table</h2>
      <p class="gallery__section-note">
        Dense rows, sticky header. Click the table, then
        <KeyboardHint :keys="['↑', '↓']">or</KeyboardHint>
        <KeyboardHint :keys="['j', 'k']" /> to move the active row,
        <KeyboardHint :keys="['↵']">to activate it</KeyboardHint>.
      </p>
      <AppTable
        ariaLabel="Sample capabilities"
        :columns="tableColumns"
        :rows="tableRows"
        :row-key="(row: SampleRow) => row.id"
        force-active
      >
        <template #cell-status="{ row }">
          <AppBadge :tone="(row as SampleRow).status">{{ (row as SampleRow).status }}</AppBadge>
        </template>
      </AppTable>
    </section>

    <!-- EmptyState / LoadingSkeleton / ErrorBanner ------------------------ -->
    <section class="gallery__section" aria-labelledby="gallery-feedback">
      <h2 id="gallery-feedback" class="gallery__section-title">EmptyState, LoadingSkeleton, ErrorBanner</h2>
      <div class="gallery__row">
        <div class="gallery__example gallery__example--wide">
          <p class="gallery__example-label">EmptyState</p>
          <EmptyState
            title="No projects yet"
            description="A project points at one repo URL or local path, and keeps every run and report made against it. Naming that target is the only setup there is."
          >
            <template #action><AppButton variant="secondary">New project</AppButton></template>
          </EmptyState>
        </div>
        <div class="gallery__example gallery__example--wide">
          <p class="gallery__example-label">LoadingSkeleton</p>
          <div class="gallery__stack">
            <LoadingSkeleton variant="text" width="70%" />
            <LoadingSkeleton variant="text" width="45%" />
            <LoadingSkeleton variant="row" />
            <LoadingSkeleton variant="card" />
          </div>
        </div>
        <div class="gallery__example gallery__example--wide">
          <p class="gallery__example-label">ErrorBanner</p>
          <ErrorBanner
            title="Run failed to start"
            description="The runner couldn't reach the staging environment. Check the staging URL and retry."
            retry-label="Retry"
          />
        </div>
        <div class="gallery__example gallery__example--wide">
          <p class="gallery__example-label">InlineNotice — danger / success</p>
          <div class="gallery__stack">
            <InlineNotice tone="danger"
              >Budget ceiling reached — remaining capabilities are blocked.</InlineNotice
            >
            <InlineNotice tone="success">Capability map saved.</InlineNotice>
          </div>
        </div>
      </div>
    </section>

    <!-- Modal --------------------------------------------------------- -->
    <section class="gallery__section" aria-labelledby="gallery-modal">
      <h2 id="gallery-modal" class="gallery__section-title">Modal</h2>
      <p class="gallery__section-note">
        Rendered inline (<code>static</code>) for this gallery — a real call site opens it as a full-screen
        overlay, traps focus and closes on Escape or backdrop click.
      </p>
      <AppModal static :open="false" title="Remove critical capability?">
        <p>
          "Checkout — apply promo code" is marked critical. Removing it drops the run's coverage for the
          Checkout surface.
        </p>
        <template #footer>
          <AppButton variant="ghost">Cancel</AppButton>
          <AppButton variant="danger">Remove capability</AppButton>
        </template>
      </AppModal>
    </section>

    <!-- Toast --------------------------------------------------------- -->
    <section class="gallery__section" aria-labelledby="gallery-toast">
      <h2 id="gallery-toast" class="gallery__section-title">Toast</h2>
      <div class="gallery__row">
        <div class="gallery__example">
          <p class="gallery__example-label">neutral</p>
          <AppToast tone="neutral" title="Run queued" description="acme-web · step@1" />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">success</p>
          <AppToast tone="success" title="Capability map saved" />
        </div>
        <div class="gallery__example">
          <p class="gallery__example-label">danger</p>
          <AppToast tone="danger" title="Run failed" description="Staging URL unreachable." />
        </div>
      </div>
    </section>

    <!-- KeyboardHint --------------------------------------------------------- -->
    <section class="gallery__section" aria-labelledby="gallery-keyboard-hint">
      <h2 id="gallery-keyboard-hint" class="gallery__section-title">KeyboardHint</h2>
      <div class="gallery__stack gallery__stack--row">
        <KeyboardHint :keys="['↑', '↓']" />
        <KeyboardHint :keys="['j', 'k']">navigate rows</KeyboardHint>
        <KeyboardHint :keys="['↵']">activate</KeyboardHint>
        <KeyboardHint :keys="['esc']">close</KeyboardHint>
        <KeyboardHint :keys="['⌘', 'K']">command palette</KeyboardHint>
      </div>
    </section>

    <!-- AppShell --------------------------------------------------------- -->
    <section class="gallery__section" aria-labelledby="gallery-shell">
      <h2 id="gallery-shell" class="gallery__section-title">
        AppShell — expanded, collapsed &amp; responsive
      </h2>
      <p class="gallery__section-note">
        The sidebar + main-content chrome hosting this very page. Shown here at a fixed preview height in its
        expanded, collapsed (mark-only rail) and — below
        <code>--breakpoint-sidebar-collapse</code> (768px, see <code>frontend/README-design.md</code> §
        Breakpoints) — off-canvas-behind-a-toggle forms. The third frame uses
        <code>previewMobileNav</code> (mirrors <code>forceState</code>) to force that layout for
        documentation, since the real thing is driven by an actual narrow viewport — try it on this very page
        or on <code>/login</code>.
      </p>
      <div class="gallery__row">
        <div class="gallery__example gallery__example--wide">
          <p class="gallery__example-label">expanded (≥768px, the default)</p>
          <div class="gallery__shell-frame">
            <AppShell>
              <template #nav>
                <a class="gallery__shell-link gallery__shell-link--active" href="#">Overview</a>
                <a class="gallery__shell-link" href="#">Dashboard</a>
              </template>
              <template #footer>
                <span class="gallery__shell-user">demo@example.com</span>
              </template>
              <div class="gallery__shell-content">Main content area</div>
            </AppShell>
          </div>
        </div>
        <div class="gallery__example gallery__example--wide">
          <p class="gallery__example-label">collapsed (mark-only rail)</p>
          <div class="gallery__shell-frame">
            <AppShell collapsed>
              <template #nav>
                <a class="gallery__shell-link gallery__shell-link--active" href="#">Overview</a>
                <a class="gallery__shell-link" href="#">Dashboard</a>
              </template>
              <div class="gallery__shell-content">Main content area</div>
            </AppShell>
          </div>
        </div>
        <div class="gallery__example gallery__example--wide">
          <p class="gallery__example-label">mobile (&lt;768px) — collapsed behind a toggle</p>
          <div class="gallery__shell-frame">
            <AppShell preview-mobile-nav>
              <template #nav>
                <a class="gallery__shell-link gallery__shell-link--active" href="#">Overview</a>
                <a class="gallery__shell-link" href="#">Dashboard</a>
              </template>
              <div class="gallery__shell-content">Main content area</div>
            </AppShell>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.gallery {
  max-width: 72rem;
  margin: 0 auto;
  padding: var(--space-8) var(--space-6) var(--space-16);
  display: flex;
  flex-direction: column;
  gap: var(--space-10);
}

.gallery__intro {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-bottom: var(--space-6);
  border-bottom: var(--border-hairline);
}

.gallery__title {
  font-size: var(--text-xl);
  font-weight: var(--weight-bold);
  color: var(--color-text);
}

.gallery__lede {
  max-width: 48rem;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  line-height: var(--leading-normal);
}

.gallery__lede code {
  font-family: var(--font-mono);
  font-size: 0.9em;
  color: var(--color-text);
}

.gallery__section {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.gallery__section-title {
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.gallery__section-note {
  max-width: 48rem;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.gallery__section-note code {
  font-family: var(--font-mono);
  font-size: 0.9em;
  color: var(--color-text);
}

.gallery__row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--space-6);
}

.gallery__example {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.gallery__example--wide {
  min-width: 16rem;
  flex: 1 1 16rem;
}

.gallery__example-label {
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  color: var(--color-text-faint);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.gallery__stack {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.gallery__stack--row {
  flex-direction: row;
  align-items: center;
  flex-wrap: wrap;
}

.gallery__shell-frame {
  height: 14rem;
  overflow: hidden;
  border: var(--border-hairline);
  border-radius: var(--radius-lg);
  position: relative;
}

.gallery__shell-content {
  padding: var(--space-5);
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.gallery__shell-link {
  display: flex;
  align-items: center;
  height: var(--space-8);
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-text-muted);
  text-decoration: none;
}

.gallery__shell-link:hover {
  background: var(--color-surface-sunken);
  color: var(--color-text);
}

.gallery__shell-link:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.gallery__shell-link--active {
  background: var(--color-accent-wash);
  color: var(--color-accent-hover);
  font-weight: var(--weight-semibold);
}

.gallery__shell-user {
  padding: 0 var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}
</style>
