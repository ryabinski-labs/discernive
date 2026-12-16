import { describe, expect, it } from 'vitest'

import { briefFilenameStamp, briefTimestamp, renderBriefMarkdown, type BriefSection } from '../brief'
import { filenameSlug } from '../download'

describe('renderBriefMarkdown', () => {
  it('renders a title, provenance facts and a scope line in that order', () => {
    const md = renderBriefMarkdown({
      title: 'Run brief — example-math',
      facts: [
        { label: 'Run', value: 'run_123' },
        { label: 'Generated', value: '2026-08-17 09:00:00 UTC' },
      ],
      scope: 'Covers all 47 capabilities.',
    })

    expect(md).toBe(
      [
        '# Run brief — example-math',
        '',
        '**Run:** run_123  ',
        '**Generated:** 2026-08-17 09:00:00 UTC',
        '',
        '> Covers all 47 capabilities.',
        '',
      ].join('\n'),
    )
  })

  it('ends in exactly one newline', () => {
    const md = renderBriefMarkdown({ title: 'T' })
    expect(md.endsWith('\n')).toBe(true)
    expect(md.endsWith('\n\n')).toBe(false)
  })

  // The whole point of "tool-neutral": what comes out has to survive being
  // pasted into a plain-text field, a ticket, a wiki and a chat message.
  it('emits no inline HTML', () => {
    const md = renderBriefMarkdown({
      title: 'T',
      sections: [
        {
          heading: 'S',
          blocks: [
            { kind: 'paragraph', text: 'line one\nline two' },
            { kind: 'table', headers: ['A'], rows: [['multi\nline\ncell']] },
          ],
        },
      ],
    })
    expect(md).not.toMatch(/<br\s*\/?>/i)
    expect(md).not.toMatch(/<\/?(details|summary|div|span|table|td|tr)\b/i)
  })

  it('escapes pipes and flattens newlines inside table cells so the row survives', () => {
    const md = renderBriefMarkdown({
      title: 'T',
      sections: [
        {
          heading: 'S',
          blocks: [
            {
              kind: 'table',
              headers: ['Capability', 'Reason'],
              rows: [['a|b', 'blocked: the browser\nnever rendered\n']],
            },
          ],
        },
      ],
    })

    const row = md.split('\n').find((line) => line.includes('a\\|b'))
    expect(row).toBeDefined()
    // Two columns of content means exactly three pipes acting as delimiters;
    // an unescaped pipe in the data would make it four and drop the reason.
    expect((row ?? '').match(/(?<!\\)\|/g)?.length).toBe(3)
    expect(row).toContain('blocked: the browser; never rendered')
  })

  it('pads a short row rather than dropping cells', () => {
    const md = renderBriefMarkdown({
      title: 'T',
      sections: [{ heading: 'S', blocks: [{ kind: 'table', headers: ['A', 'B', 'C'], rows: [['x']] }] }],
    })
    expect(md).toContain('| x |  |  |')
  })

  it('omits a table with no rows entirely', () => {
    const md = renderBriefMarkdown({
      title: 'T',
      sections: [{ heading: 'S', blocks: [{ kind: 'table', headers: ['A'], rows: [] }] }],
    })
    expect(md).not.toContain('| A |')
    expect(md).toContain('## S')
  })

  it('indents continuation lines so a multi-line list item stays in its list', () => {
    const md = renderBriefMarkdown({
      title: 'T',
      sections: [
        {
          heading: 'S',
          blocks: [{ kind: 'list', ordered: true, items: ['open /checkout\nthen apply the promo'] }],
        },
      ],
    })
    expect(md).toContain('1. open /checkout\n   then apply the promo')
  })

  it('grows the fence past any backticks in a code block', () => {
    const md = renderBriefMarkdown({
      title: 'T',
      sections: [{ heading: 'S', blocks: [{ kind: 'code', text: 'a ``` b', language: 'text' }] }],
    })
    expect(md).toContain('````text\na ``` b\n````')
  })

  it('caps heading depth at h6 instead of emitting seven hashes', () => {
    const nest = (depth: number): BriefSection =>
      depth === 0 ? { heading: 'leaf' } : { heading: `n${depth}`, sections: [nest(depth - 1)] }
    const md = renderBriefMarkdown({ title: 'T', sections: [nest(8)] })
    expect(md).toContain('###### leaf')
    expect(md).not.toContain('####### ')
  })

  it('drops a facts block whose every value is empty rather than printing bare labels', () => {
    const md = renderBriefMarkdown({
      title: 'T',
      sections: [{ heading: 'S', blocks: [{ kind: 'facts', entries: [{ label: 'Type', value: '  ' }] }] }],
    })
    expect(md).not.toContain('Type')
  })
})

describe('briefTimestamp', () => {
  it('states the zone, because a brief is written to be handed to someone else', () => {
    expect(briefTimestamp(new Date('2026-08-17T09:04:31.512Z'))).toBe('2026-08-17 09:04:31 UTC')
  })

  it('produces a filename stamp that sorts chronologically', () => {
    const earlier = briefFilenameStamp(new Date('2026-08-17T09:04:31Z'))
    const later = briefFilenameStamp(new Date('2026-08-17T09:05:00Z'))
    expect(earlier).toBe('20260817-090431')
    expect(earlier < later).toBe(true)
  })
})

describe('filenameSlug', () => {
  it('strips the characters a capability key is full of', () => {
    expect(filenameSlug('api:/checkout:apply-promo')).toBe('api-checkout-apply-promo')
  })

  it('falls back rather than producing a file with no stem', () => {
    expect(filenameSlug('::::', 'finding')).toBe('finding')
  })
})

describe('inline escaping', () => {
  // Every identifier in this product is full of intraword underscores. They
  // are not emphasis in CommonMark, and escaping them turns every run ID in
  // every brief into `run\_123` for a reader looking at the raw text.
  it('leaves an intraword underscore alone', () => {
    const md = renderBriefMarkdown({ title: 'T', facts: [{ label: 'Run', value: 'run_abc_123' }] })
    expect(md).toContain('**Run:** run_abc_123')
  })

  it('escapes an underscore that would actually open emphasis', () => {
    const md = renderBriefMarkdown({ title: 'T', facts: [{ label: 'A', value: 'say _this_ twice' }] })
    expect(md).toContain('say \\_this\\_ twice')
  })

  it('escapes a backslash exactly once', () => {
    const md = renderBriefMarkdown({ title: 'T', facts: [{ label: 'A', value: 'a \\ b' }] })
    expect(md).toContain('a \\\\ b')
    expect(md).not.toContain('a \\\\\\ b')
  })

  it('neutralises an angle bracket that would open raw HTML', () => {
    const md = renderBriefMarkdown({ title: 'T', facts: [{ label: 'A', value: '<script>x' }] })
    // The escape is what matters, not the absence of the characters: `\<`
    // renders as a literal less-than in every CommonMark parser, so no `<`
    // in a brief can ever begin a tag.
    expect(md).toContain('\\<script>x')
    expect(md).not.toMatch(/(?<!\\)<script>/)
  })
})
