// The one place the browser is asked to save a file. Extracted from
// ReportPage.vue, which grew this eight-line dance inline for report.json and
// would otherwise have grown it four more times as the brief-download control
// landed on the other report surfaces.
//
// The revokeObjectURL is the part that gets forgotten when this is copied by
// hand: without it every download leaks its blob for the lifetime of the
// document, and a reader working through a run's findings downloads a lot of
// briefs.

/**
 * Hands `contents` to the browser as a download named `filename`.
 *
 * Synchronous and fire-and-forget on purpose — there is no success signal a
 * browser gives back for a download, so a caller that awaited this would be
 * awaiting nothing. Callers that need to tell the reader something show it
 * before calling.
 */
export function downloadTextFile(filename: string, contents: string, mimeType: string): void {
  const blob = new Blob([contents], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

/**
 * Reduces a free-text label to something safe to put in a filename on every
 * platform a reader might save to.
 *
 * Windows rejects `<>:"/\|?*`, every platform dislikes leading dots, and a
 * capability key — the most likely label here — is full of `:` and `/`. The
 * result is lowercase kebab-case, which also makes two briefs from the same
 * run sort next to each other in a directory listing.
 *
 * Returns `fallback` when nothing survives, so a label of `"::::"` cannot
 * produce a file called `.md` with no stem.
 */
export function filenameSlug(label: string, fallback = 'brief'): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '')
  return slug || fallback
}
