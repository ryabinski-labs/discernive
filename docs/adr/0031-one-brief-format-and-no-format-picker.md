# 0031 — One brief format, one serializer, and no format picker

Status: accepted

## Context

The report is readable on five screens and exportable from exactly one of them,
as `report.json`. That export is the machine-readable record and it is correct
for that job, but it is not what anyone pastes into a ticket, a channel or a
PR description when they want a colleague to *read* a run. Until now the only
way to move a finding out of the product was to screenshot it or retype it.

Stage 4 adds a downloadable brief to all five report surfaces — the report, the
findings list, a single finding, the capability map, and a project's run
history. That is five new pieces of output, and the obvious way to build them is
five `toMarkdown()` helpers next to the five pages that need them.

Two things make that the wrong shape.

**The output is one document type, not five.** A findings brief and a run brief
differ in what they contain, not in how they are written. Left to five call
sites, they diverge in the ways markdown always diverges: one escapes pipes in
table cells and the others do not, one emits `<br>` for a multi-line cell, one
forgets that a fence inside a code block closes it early, and each has its own
opinion about blank lines. Every one of those is invisible until a brief with a
`|` in a `blocked_reason` silently loses half its table in someone else's
ticket.

**The brief can restate the report's mistakes.** Two rules the report has
broken before are both easy to break again in a serializer: a score nothing
measured must not print as `0 · F` (ADR 0030), and absence must not render as
completeness — a table of the two dimensions this release scores, with the other
five simply absent, reads as a clean bill of health for all seven. A brief
assembled inline on five pages is five independent chances to get those wrong.

There is also a live temptation to offer more formats. HTML for email, CSV for
a spreadsheet, PDF for a stakeholder — each is individually reasonable and each
is another renderer that has to agree with the others about what the run found.

## Decision

> **One serializer, one format, no picker.**

`utils/brief.ts` owns a neutral document model (`BriefDocument`: title,
provenance facts, scope line, nested sections of typed blocks) and
`renderBriefMarkdown`, the only function in the product that turns a brief into
text. It emits CommonMark with GFM tables and nothing else: ATX headings, pipe
tables with every cell escaped and flattened to one line, fenced code blocks
grown past any backticks in their content, and **no inline HTML at all**.

`utils/briefs.ts` owns what each brief *says*, as five builders returning
`BriefDocument`. Its input types are structural and narrower than the pages'
DTOs, so the contract between a page and its brief is written down rather than
implied — and no builder imports a type from a `.vue` file.

`BriefDownloadButton.vue` is the only download control, on all five surfaces,
producing `.md` and only `.md`. There is no format dropdown.

Two content rules are enforced in the builders and pinned by tests:

- The verdict goes through `scoreIsWithheld`, the same helper both screens use,
  so a withheld score reads `Withheld — <reason>` and never a number.
- Every partial table carries its true denominator, the dimensions table is
  built from `DIMENSION_ORDER` so an unscored dimension prints
  *"Not scored in this run"* rather than vanishing, and a brief of a hand-picked
  selection says so in its first sentence.

## What this deliberately does not do

**It does not replace `report.json`.** Both controls sit in the report header.
The brief is for a reader; the JSON is for a program, and burying the
machine-readable record behind the prose one would be a downgrade.

**It does not move serialization to the backend.** The findings brief has to
reflect filters and a hand-made selection that exist only in the browser, so a
server-rendered brief could not describe its own scope. The cost is that the
rule for "is this score withheld" now lives in Go *and* in
`utils/runMode.ts` — it already did, for run-mode withholding.

**It does not paginate or cap.** A run brief for 219 capabilities is a long
document. Truncating it silently is the failure mode this product exists to
catch, so it stays whole.

**It does not add selection anywhere but the findings list.** That is the one
list where "these four, not the other forty-three" is a routine thing to want.

**It does not persist a selection in the URL.** A filter describes a set and
survives being shared; a hand-picked selection is working state, and a link
carrying someone else's ticks would produce a brief whose scope line is false.

## Alternatives rejected

**A `toMarkdown()` per page.** Least ceremony, and the divergence described
above is not hypothetical — it is what happens to every hand-rolled markdown
emitter that gets copied a fourth time.

**A format picker (md / html / csv / pdf).** Each renderer is another place the
briefs can disagree about the same run, and three of the four are worse than
markdown at the actual job, which is being pasted somewhere. A reader who needs
a spreadsheet has `report.json`.

**A markdown library.** `marked`, `remark-stringify` and friends serialize an
AST faithfully and know nothing about the two content rules above, which is
where the real risk is. The escaping this needs is about a hundred lines and is
fully covered by tests; a dependency would not have removed the part that
matters.

**Emitting `<br>` for multi-line table cells.** The common workaround, and it
renders as literal angle brackets in every context that strips HTML — which is
most of the places a brief is actually pasted. Multi-line cells are joined with
`; ` instead.

**Escaping every markdown metacharacter, including `_`.** Correct and
unreadable: run IDs, capability keys and finding types are full of intraword
underscores, and `run\_abc\_123` is what a reader sees in any plain-text
context. CommonMark does not treat an intraword `_` as emphasis, so it is left
alone and only emphasis-forming underscores are escaped.

## Reversing this

Delete `utils/brief.ts`, `utils/briefs.ts`, `utils/download.ts` and
`components/BriefDownloadButton.vue`, drop the control from the five pages, and
restore the inline blob code in `ReportPage.vue`'s `exportReportJson`. If the
reason for reversing is that a second format is wanted, add it as a second
*builder* over the same document model rather than a second serializer — the
one thing this ADR is protecting is that all briefs describe a run identically.

Adds hard invariant 15.
