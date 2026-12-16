import { ref } from 'vue'

/**
 * Copy-to-clipboard, with the fallback the async API needs and the
 * "just copied" flag a control uses to acknowledge itself.
 *
 * Extracted from CopyableCode.vue when a second surface needed to copy
 * something that is not a single inline value: a finding's reproduction steps
 * are a numbered list, and wrapping them in a <code> to reuse that component
 * would have been the tail wagging the dog. The behaviour is what is shared;
 * the markup around it is not.
 *
 * `navigator.clipboard` is unavailable on an insecure origin and can reject
 * when the document is not focused, so the execCommand path stays as a real
 * fallback rather than a legacy branch. A copy that fails must not report
 * success — a reader who trusts the acknowledgement and pastes stale content
 * is worse off than one who sees nothing happen and selects the text by hand.
 */
export function useCopyToClipboard(resetAfterMs = 1600) {
  const justCopied = ref(false)
  let resetTimer: ReturnType<typeof setTimeout> | undefined

  function fallbackCopy(text: string): boolean {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.left = '-9999px'
    document.body.appendChild(textarea)
    textarea.select()
    let ok: boolean
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    document.body.removeChild(textarea)
    return ok
  }

  async function clipboardCopy(text: string): Promise<boolean> {
    if (!navigator.clipboard?.writeText) return false
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }

  /** Returns whether the text actually reached the clipboard. */
  async function copy(text: string): Promise<boolean> {
    const ok = (await clipboardCopy(text)) || fallbackCopy(text)
    if (!ok) return false

    justCopied.value = true
    clearTimeout(resetTimer)
    resetTimer = setTimeout(() => {
      justCopied.value = false
    }, resetAfterMs)
    return true
  }

  return { copy, justCopied }
}
