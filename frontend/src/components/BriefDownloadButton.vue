<script setup lang="ts">
// The one download control. It appears on all five report surfaces, and it is
// one component rather than five buttons so that "download a brief" means the
// same thing, is labelled the same way and produces the same format wherever a
// reader finds it.
//
// The document is built on click, not on render. A run brief for a
// 200-capability report is a few hundred kilobytes of string work; doing that
// eagerly in a computed would run it on every unrelated re-render of a page
// whose reader may never press the button.
//
// A download is the least observable thing a web page can do — no navigation,
// no visible change, and on a browser configured to save silently, not even a
// shelf. So this announces the result in a live region. Without it a reader on
// a screen reader has no way to distinguish "saved" from "nothing happened",
// and presses it again.
import { ref } from 'vue'

import AppButton from './AppButton.vue'
import { renderBriefMarkdown, type BriefDocument } from '../utils/brief'
import { downloadTextFile } from '../utils/download'

const props = withDefaults(
  defineProps<{
    /** Built on click. Returning `null` cancels the download silently, which
     *  is what a surface with nothing to serialise yet should do. */
    build: () => BriefDocument | null
    /** Without the extension — `.md` is appended here so no call site can
     *  disagree about the format the single serializer produces. */
    filename: string | (() => string)
    label?: string
    variant?: 'primary' | 'secondary' | 'ghost'
    disabled?: boolean
  }>(),
  { label: 'Download brief', variant: 'secondary', disabled: false },
)

const announcement = ref('')
const failure = ref('')

function download() {
  failure.value = ''
  let doc: BriefDocument | null
  try {
    doc = props.build()
  } catch {
    // A builder that throws is a bug, but a page that goes blank because a
    // download button threw is a worse one. Say so and stay up.
    failure.value = 'The brief could not be generated from what is currently on screen.'
    return
  }
  if (!doc) return

  const stem = typeof props.filename === 'function' ? props.filename() : props.filename
  const name = `${stem}.md`
  downloadTextFile(name, renderBriefMarkdown(doc), 'text/markdown;charset=utf-8')
  announcement.value = `${name} downloaded.`
}
</script>

<template>
  <div class="brief-download">
    <AppButton :variant="variant" :disabled="disabled" @click="download">
      <svg
        class="brief-download__icon"
        viewBox="0 0 16 16"
        width="14"
        height="14"
        aria-hidden="true"
        focusable="false"
      >
        <path
          d="M8 1.5v8m0 0L5 6.5m3 3 3-3"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <path
          d="M2 11v2.5h12V11"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
      {{ label }}
    </AppButton>
    <!-- Polite, not assertive: saving a file is not an interruption, and an
         assertive region would cut across whatever the reader was already
         being read. -->
    <p class="brief-download__status" role="status" aria-live="polite">{{ announcement }}</p>
    <p v-if="failure" class="brief-download__failure" role="alert">{{ failure }}</p>
  </div>
</template>

<style scoped>
.brief-download {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-1);
}

.brief-download__icon {
  flex: none;
}

/* Visible as well as announced: a sighted reader gets the same confirmation,
 * and it occupies no space until there is something to say. */
.brief-download__status:empty {
  display: none;
}

.brief-download__status {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.brief-download__failure {
  font-size: var(--text-xs);
  color: var(--color-fail-text);
}
</style>
