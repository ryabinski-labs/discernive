// The single serializer. Every downloadable brief on every screen becomes text
// here and nowhere else, and it becomes exactly one format: CommonMark with
// GFM tables, no HTML, no front matter, no emoji. There is deliberately no
// format picker — a reader who needs the machine-readable form already has
// `report.json`, and a second hand-written serializer is a second place for
// the two to disagree about what the run found.
//
// "Tool-neutral" is a constraint on the output, not a slogan. The brief is
// pasted into a ticket, a PR description, a wiki, a chat message, a plain
// terminal. So:
//
//   - Headings are ATX (`##`), never Setext — Setext cannot express h3+.
//   - Tables are GFM pipe tables, the one table syntax with broad support,
//     and every cell is escaped and flattened to a single line because a raw
//     `|` or a newline in a cell silently destroys the rest of the table.
//   - No `<br>`, no `<details>`, no inline HTML of any kind: it renders as
//     literal angle brackets everywhere HTML is stripped, which is most
//     places a brief actually gets pasted.
//   - Fenced code blocks, never indented ones, so a fence can carry a
//     language and cannot be swallowed by an enclosing list.
//
// The document model in between exists so that the page builders (briefs.ts)
// decide *what* a brief says while this file decides *how it is written*. A
// builder that wants a new visual device adds a block kind here once, rather
// than string-concatenating markdown at five call sites with five slightly
// different ideas about blank lines.

export interface BriefFact {
  label: string
  /** Rendered verbatim. A builder that has nothing to say omits the fact
   *  entirely rather than passing an empty string — see `facts()`. */
  value: string
}

export type BriefBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'facts'; entries: BriefFact[] }
  | { kind: 'list'; items: string[]; ordered?: boolean }
  | { kind: 'table'; headers: string[]; rows: string[][]; caption?: string }
  | { kind: 'quote'; text: string }
  | { kind: 'code'; text: string; language?: string }

export interface BriefSection {
  heading: string
  blocks?: BriefBlock[]
  sections?: BriefSection[]
}

export interface BriefDocument {
  title: string
  /** The provenance block directly under the title: what this is, of what,
   *  generated when, by which versions. Always present in practice — a brief
   *  with no provenance is a brief nobody can trace back to a run. */
  facts?: BriefFact[]
  /** One-line statement of what the brief covers, printed under the facts.
   *  This is where a partial scope declares itself ("3 of 47 findings"), so
   *  that a brief of a selection can never be mistaken for a brief of
   *  everything. */
  scope?: string
  sections?: BriefSection[]
}

/**
 * Markdown's inline metacharacters, escaped only where they would change the
 * rendering of a value the builder intended as literal text.
 *
 * Done in one pass so an escape this function inserts cannot be seen and
 * re-escaped by a later pass — `a _ b` through two sequential replaces comes
 * out as `a \\_ b`, a literal backslash.
 *
 * `_` is the interesting case and the reason this is not a one-line regex.
 * CommonMark does not treat an underscore between two word characters as
 * emphasis, so `run_123` needs no escape — and escaping it anyway yields
 * `run\_123`, which renders correctly and reads terribly in the plain-text
 * contexts a brief is most often pasted into. Run IDs, capability keys and
 * finding types are full of intraword underscores, so this is the common case,
 * not the edge one. `>` is left alone for the same reason: it only means
 * anything at the start of a line, and `blocked >5s` is a normal thing to say.
 */
function escapeInline(value: string): string {
  return value.replace(/[\\`*[\]<_]/g, (char, offset: number, whole: string) => {
    if (char === '_') {
      const before = whole[offset - 1] ?? ''
      const after = whole[offset + 1] ?? ''
      if (/[A-Za-z0-9]/.test(before) && /[A-Za-z0-9]/.test(after)) return '_'
    }
    return `\\${char}`
  })
}

/**
 * Flattens a value to something a pipe table cell can hold.
 *
 * Newlines and unescaped pipes are the two characters that do not merely look
 * wrong in a GFM table — they end the row, and every column after them
 * disappears. A multi-line reason (`blocked_reason` routinely is one) becomes
 * a single line joined by "; " rather than being truncated, because the
 * sentence a capability was blocked for is the whole reason the row is in the
 * table.
 */
function tableCell(value: string): string {
  const flattened = value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('; ')
  return escapeInline(flattened).replace(/\|/g, '\\|')
}

/** Multi-line prose, kept multi-line, with the trailing whitespace that some
 *  renderers turn into a hard break stripped off. */
function block(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
    .trim()
}

function renderTable(headers: string[], rows: string[][]): string[] {
  const lines = [`| ${headers.map(tableCell).join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`]
  for (const row of rows) {
    // Short rows are padded rather than dropped: a builder that forgot a cell
    // should produce a visibly empty cell, not a table that renders one column
    // narrower than its header and misaligns every value after it.
    const cells = headers.map((_, index) => tableCell(row[index] ?? ''))
    lines.push(`| ${cells.join(' | ')} |`)
  }
  return lines
}

function renderBlock(item: BriefBlock): string[] {
  switch (item.kind) {
    case 'paragraph':
      return [block(item.text)]
    case 'facts': {
      // A definition list in everything-supports-it form. Bold label, plain
      // value, one per line — readable as plain text, which a real definition
      // list (`<dl>`) is not once the HTML is stripped.
      const entries = item.entries.filter((entry) => entry.value.trim().length > 0)
      if (entries.length === 0) return []
      return [
        entries.map((entry) => `**${escapeInline(entry.label)}:** ${escapeInline(entry.value)}`).join('  \n'),
      ]
    }
    case 'list': {
      const items = item.items.filter((line) => line.trim().length > 0)
      if (items.length === 0) return []
      return [
        items
          .map((line, index) => {
            const marker = item.ordered ? `${index + 1}.` : '-'
            // Continuation lines are indented to the marker's width so a
            // multi-line step stays inside its list item instead of ending
            // the list and starting a paragraph.
            const indent = ' '.repeat(marker.length + 1)
            return `${marker} ${block(line).split('\n').join(`\n${indent}`)}`
          })
          .join('\n'),
      ]
    }
    case 'table': {
      if (item.rows.length === 0) return []
      const lines = renderTable(item.headers, item.rows)
      return item.caption ? [`${block(item.caption)}\n\n${lines.join('\n')}`] : [lines.join('\n')]
    }
    case 'quote':
      return [
        block(item.text)
          .split('\n')
          .map((line) => (line ? `> ${line}` : '>'))
          .join('\n'),
      ]
    case 'code': {
      // The fence is grown past the longest run of backticks in the content,
      // so a snippet that itself contains a fence cannot close the block
      // early. This is the case that turns a brief containing a markdown
      // example into corrupted output.
      const longest = [...block(item.text).matchAll(/`+/g)].reduce(
        (max, match) => Math.max(max, match[0].length),
        0,
      )
      const fence = '`'.repeat(Math.max(3, longest + 1))
      return [`${fence}${item.language ?? ''}\n${block(item.text)}\n${fence}`]
    }
  }
}

function renderSection(section: BriefSection, level: number): string[] {
  // Markdown stops at h6. Deeper nesting keeps rendering as h6 rather than
  // emitting `#######`, which is not a heading in any parser and shows up as
  // literal hashes.
  const hashes = '#'.repeat(Math.min(level, 6))
  const parts: string[] = [`${hashes} ${block(section.heading)}`]
  for (const item of section.blocks ?? []) {
    parts.push(...renderBlock(item))
  }
  for (const child of section.sections ?? []) {
    parts.push(...renderSection(child, level + 1))
  }
  return parts
}

/**
 * Renders a document to markdown.
 *
 * Blocks are joined by exactly one blank line and the file ends in exactly one
 * newline. Both are load-bearing: two blank lines before a table header make
 * some renderers treat it as a paragraph, and a file with no trailing newline
 * makes every diff of a checked-in brief show a spurious last-line change.
 */
export function renderBriefMarkdown(doc: BriefDocument): string {
  const parts: string[] = [`# ${block(doc.title)}`]
  if (doc.facts?.length) {
    parts.push(...renderBlock({ kind: 'facts', entries: doc.facts }))
  }
  if (doc.scope?.trim()) {
    parts.push(...renderBlock({ kind: 'quote', text: doc.scope }))
  }
  for (const section of doc.sections ?? []) {
    parts.push(...renderSection(section, 2))
  }
  return `${parts.filter((part) => part.length > 0).join('\n\n')}\n`
}

/**
 * The timestamp every brief carries, in UTC.
 *
 * UTC and not local time because a brief is written to be handed to someone
 * else, and "14:20" without a zone is a fact the reader cannot use. Seconds
 * are kept — two briefs of the same run taken a minute apart are a normal
 * thing to have, and they need to be distinguishable.
 */
export function briefTimestamp(now: Date = new Date()): string {
  return `${now.toISOString().slice(0, 19).replace('T', ' ')} UTC`
}

/** The compact form of the same instant, for filenames. */
export function briefFilenameStamp(now: Date = new Date()): string {
  return now.toISOString().slice(0, 19).replace(/[:-]/g, '').replace('T', '-')
}
