<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

/**
 * The report's persistent rail: a table of contents that is also the summary.
 *
 * The report is 2,952px tall at desktop width and 5,900px on a phone —
 * roughly seven screens, with the blocked-capability list alone accounting
 * for about 2,300 of them. Every number a reader wants to hold in their head
 * while reading the middle of the page (how many findings, how many blocked,
 * how much evidence) lives at the top of it, several screens away. So the
 * counts travel with the reader rather than the reader travelling back to
 * the counts.
 *
 * Each entry is an in-page anchor. The router's scrollBehavior already
 * honours `to.hash` with smooth scrolling, but these are plain <a href="#id">
 * rather than RouterLinks on purpose: a hash change here is not a navigation,
 * and pushing 8 history entries for 8 glances at the rail would make the
 * browser Back button useless on the one screen a reader most wants to leave
 * by it.
 */
export interface RailSection {
  /** The `id` of the section heading this scrolls to. */
  id: string
  label: string
  /**
   * The live count for this section, already formatted. A string rather
   * than a number so a section can say "3 of 7" or "$3.81" as readily as
   * "19" — and `null` for a section that has no count, which renders as no
   * count rather than as a zero.
   */
  count?: string | null
  /** Draws attention to a count that is a problem — e.g. no evidence at all. */
  tone?: 'neutral' | 'warn'
}

const props = defineProps<{
  sections: RailSection[]
  /** Accessible name for the nav landmark. */
  ariaLabel?: string
}>()

const activeId = ref<string | null>(props.sections[0]?.id ?? null)

let observer: IntersectionObserver | null = null

function observe() {
  observer?.disconnect()
  // jsdom has no IntersectionObserver, and neither do a couple of the
  // browsers this ships to. The rail is a navigation aid, not a
  // requirement — without the observer every link still works, nothing is
  // highlighted, and nothing throws.
  if (typeof IntersectionObserver === 'undefined') return

  observer = new IntersectionObserver(
    (entries) => {
      // The topmost intersecting section wins. Taking the *last* entry to
      // fire would make the active marker jump to whatever crossed the
      // threshold most recently, which on a fast scroll is not the section
      // the reader is looking at.
      const visible = entries
        .filter((entry) => entry.isIntersecting)
        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
      const first = visible[0]
      if (first) activeId.value = first.target.id
    },
    // Biased to the top of the viewport: a section is "current" once its
    // heading is near the top, not once its bottom edge appears.
    { rootMargin: '-8% 0px -70% 0px', threshold: 0 },
  )

  for (const section of props.sections) {
    const element = document.getElementById(section.id)
    if (element) observer.observe(element)
  }
}

onMounted(observe)
// Sections appear as the report loads, so the observer is rebuilt when the
// list changes rather than only on mount — otherwise it observes the
// loading skeleton's (nonexistent) headings and never recovers.
watch(() => props.sections.map((section) => section.id).join('|'), observe)

onBeforeUnmount(() => {
  observer?.disconnect()
  observer = null
})

/**
 * Scroll without pushing history, and move focus to the target.
 *
 * A plain `href="#evidence"` scrolls but leaves focus at the top of the
 * document, so a keyboard reader who "jumps" to a section then presses Tab
 * lands back in the page header. Setting tabindex="-1" on the target and
 * focusing it is the standard skip-link remedy.
 */
function jumpTo(event: MouseEvent, id: string) {
  const target = document.getElementById(id)
  if (!target) return
  event.preventDefault()
  activeId.value = id
  target.scrollIntoView({ behavior: 'smooth', block: 'start' })
  if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1')
  target.focus({ preventScroll: true })
}
</script>

<template>
  <nav class="report-rail" :aria-label="ariaLabel ?? 'Report sections'">
    <ul class="report-rail__list">
      <li v-for="section in sections" :key="section.id" class="report-rail__item">
        <a
          class="report-rail__link"
          :class="{ 'report-rail__link--active': activeId === section.id }"
          :href="`#${section.id}`"
          :aria-current="activeId === section.id ? 'true' : undefined"
          @click="jumpTo($event, section.id)"
        >
          <span class="report-rail__label">{{ section.label }}</span>
          <span
            v-if="section.count !== null && section.count !== undefined"
            class="report-rail__count"
            :class="{ 'report-rail__count--warn': section.tone === 'warn' }"
            >{{ section.count }}</span
          >
        </a>
      </li>
    </ul>
  </nav>
</template>

<style scoped>
.report-rail {
  position: sticky;
  top: var(--space-6);
  align-self: start;
}

.report-rail__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
}

.report-rail__link {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-left: 2px solid transparent;
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  text-decoration: none;
}

.report-rail__link:hover {
  background: var(--color-surface-sunken);
  color: var(--color-text);
}

.report-rail__link:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: -2px;
}

.report-rail__link--active {
  border-left-color: var(--color-accent);
  background: var(--color-surface-sunken);
  color: var(--color-text);
  font-weight: 600;
}

.report-rail__count {
  flex: none;
  /* Digits in a column that changes as the page loads — without this the
     counts shift sideways under their own labels as 9 becomes 19. */
  font-variant-numeric: tabular-nums;
  font-size: var(--text-xs);
  color: var(--color-text-faint);
}

.report-rail__count--warn {
  color: var(--color-warn-text);
  font-weight: 600;
}

/* Below this the rail stops being a column and becomes a strip pinned under
   the header — same links, same counts, laid out horizontally and scrolled
   sideways rather than stacked into a third of a phone screen.
   `--breakpoint-lg`, mirrored from src/styles/breakpoints.ts; see tokens.css
   on why the literal is repeated.
   `lg` and not `md`, which is where the shell's own sidebar leaves flow: at
   800px the shell still spends 14rem on its sidebar, and taking a further
   12rem for this rail left the report's capability table 66px short of its
   own fixed column tracks — clipped, and unadvertised, because macOS and iOS
   hide overlay scrollbars until something is already scrolling. Two sidebars
   and a fixed-track table do not fit on a tablet; one of them has to fold,
   and this is the one that is a navigation aid rather than the content. */
@media (max-width: 1024px) {
  .report-rail {
    top: 0;
    z-index: var(--z-sticky);
    margin: 0 calc(-1 * var(--space-6));
    padding: var(--space-2) var(--space-6);
    background: var(--color-bg);
    border-bottom: 1px solid var(--color-border);
  }

  .report-rail__list {
    flex-direction: row;
    gap: var(--space-2);
    overflow-x: auto;
    /* The strip scrolls; the page body must not. */
    scrollbar-width: thin;
  }

  .report-rail__item {
    flex: none;
  }

  .report-rail__link {
    flex-direction: row;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-3);
    border-left: 0;
    border-bottom: 2px solid transparent;
    border-radius: var(--radius-sm);
    white-space: nowrap;
  }

  .report-rail__link--active {
    border-left-color: transparent;
    border-bottom-color: var(--color-accent);
  }
}
</style>
