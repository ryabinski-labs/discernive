// The report's decoder ring, as data.
//
// Every number on the report screen has a precise meaning and, until now,
// none of it was explained anywhere the reader could reach. "Recall 0%" is
// not self-describing; neither is "baseline", "Strategy step@1", or
// "Comprehension misses". A reader who does not already know what those mean
// has two options today: guess, or ask us.
//
// Two sentences per term, and the second one is the one that matters:
//
//   what   — what the number is measuring.
//   action — what a reader does about it. Where the honest answer is
//            "nothing", it says so; a term that needs no response is a
//            different thing from a term whose response nobody wrote down.
//
// The copy is deliberately about *this* reader's run rather than about the
// concept in the abstract — "read it with Coverage, never alone" rather than
// "a weighted aggregate of dimension scores".

export interface GlossaryEntry {
  /** The term as it appears on screen. */
  term: string
  what: string
  action: string
}

export type GlossaryKey =
  | 'product_score'
  | 'coverage'
  | 'recall'
  | 'baseline'
  | 'scoring_strategy'
  | 'run_mode'
  | 'skills_bundle'
  | 'scope'
  | 'budget'
  | 'comprehension_misses'
  | 'capability_edits'
  | 'captured_evidence'
  | 'coverage_gaps'
  | 'blocked'
  | 'not_applicable'
  | 'unreached'
  | 'excluded'
  | 'not_measured'
  | 'capability_status'
  | 'scenarios_run'

export const GLOSSARY: Record<GlossaryKey, GlossaryEntry> = {
  product_score: {
    term: 'Product score',
    what: 'A 0–100 quality figure with a letter grade, computed only from the capabilities this run actually scored.',
    action:
      'Read it with Coverage, never alone. A score of 83 across a third of the product is not “the product scores 83”.',
  },
  coverage: {
    term: 'Coverage',
    what: 'Of the capabilities this run mapped, the share the run actually reached and measured. The rest were mapped and then blocked, not reached, or judged without exercising them.',
    action:
      'This is the number to move. Raising coverage changes what the score means; the score itself barely moves.',
  },
  recall: {
    term: 'Recall estimate',
    what: 'A separate, mechanical sweep of the product, checking whether the run’s capability map missed anything. Coverage divides by that map, so without this it could look perfect while describing half your product.',
    action:
      'Treat it as an upper bound on how wrong the map is, not as proof of completeness. It cannot find surface that is unreachable in the test environment or that exists only as background jobs.',
  },
  baseline: {
    term: 'Baseline',
    what: 'The first scored run for this project. There is no prior score to compare it against.',
    action: 'Use it as a reference point, not as a pass/fail verdict.',
  },
  scoring_strategy: {
    term: 'Scoring strategy',
    what: 'Which version of the scoring formula produced this number.',
    action:
      'Nothing, until it changes. It exists so that two runs scored by different formulas are not silently compared.',
  },
  run_mode: {
    term: 'Run mode',
    what: '“Live” means this run called a model and drove your product. “Replay” means it replayed a recorded fixture instead.',
    action: 'On a real assessment this must read Live. Replay means the findings are a rehearsal.',
  },
  skills_bundle: {
    term: 'Skills bundle',
    what: 'The version of the testing playbooks the runner followed for this run.',
    action:
      'Nothing directly. It is here so a change in results can be traced to a change in method rather than to your product.',
  },
  scope: {
    term: 'Scope',
    what: 'Which preset the run was configured with, and how many of the mapped capabilities that preset left out.',
    action:
      'If capabilities were left out of scope, they are reported as blocked below. Re-run with a broader preset to bring them in.',
  },
  budget: {
    term: 'Budget',
    what: 'What this run was allowed to spend, and what it actually spent. “Degraded” means the ceiling was reached before the work finished.',
    action:
      'A degraded budget means coverage below is a floor, not a result. Raise the ceiling or narrow the scope so the spend goes further.',
  },
  comprehension_misses: {
    term: 'Comprehension misses',
    what: 'Capabilities the independent sweep found that the run’s own map did not.',
    action:
      'Zero is good. Anything else means the map under-describes your product, and Coverage above is optimistic by roughly that much.',
  },
  capability_edits: {
    term: 'Capability edits',
    what: 'Changes a person made to the generated capability map — added, edited, or removed.',
    action:
      'An audit trail. It exists so a score cannot be quietly improved by deleting inconvenient capabilities.',
  },
  captured_evidence: {
    term: 'Captured evidence',
    what: 'The artifacts the runner recorded from your product while testing it — screenshots and API responses, each stored with the hash the control plane computed over it.',
    action:
      'This is where you check our work. An empty list on a Live run means the score above rests on no observation you can open.',
  },
  coverage_gaps: {
    term: 'Coverage gaps',
    what: 'Every capability that was mapped but never scored on its own behaviour, with the reason the run recorded for each. Some carry a documentation grade; none was exercised.',
    action:
      'Most are environment or credentials, not product defects. Read the grouped causes above the list — forty individual reasons are usually three settings changes.',
  },
  blocked: {
    term: 'Blocked',
    what: 'The run could not exercise this capability, so it contributes nothing to the score in either direction.',
    action: 'Fix the blocker named beside it and the capability becomes scoreable on the next run.',
  },
  // The fourth term in this family, and the one whose absence was expensive.
  // Blocked, Not reached and Excluded all describe something the run owed and
  // did not deliver; this one describes something that was never owed. Folding
  // it into Blocked — which is what happened until scoring/applicability.go —
  // filed 123 of one self-test run's 237 gaps as failures to reach an HTTP
  // endpoint's visual design, understating the platform's real reach by
  // nineteen points and marking every fully-tested API capability "partial".
  not_applicable: {
    term: 'Not applicable',
    what: 'This dimension does not exist for this capability. An HTTP endpoint renders nothing to look at; a background job has no interface a person operates. It is outside the score and outside coverage in both directions — nothing here was missed.',
    action:
      'Nothing. This is a property of the capability, not a gap in the run, and no re-run or configuration change will produce a result for it.',
  },
  // Its own term, and never folded into Blocked or Excluded, because the three
  // differ in what happened rather than in how bad it was. Blocked means
  // nothing scored at all. Excluded means a person chose to remove the
  // capability. Not reached means something *did* score — its documentation,
  // read out of the repository — and nothing touched the capability.
  //
  // Printing "Excluded" over one the platform simply failed to reach tells the
  // reader they made a decision they did not make. Printing "Blocked" hides the
  // thing that makes this status necessary: there is a grade sitting beside it,
  // and it came from a README.
  unreached: {
    term: 'Not reached',
    what: 'The run read this capability’s documentation out of the repository and measured nothing else about it. It carries no score of its own, and it is outside the product score entirely. It still counts in coverage’s denominator — it is part of why coverage is low, not a bystander to it.',
    action:
      'Read the reason recorded beside it in the coverage gaps — it names what stopped the run reaching this capability. Clearing that is what turns a documentation read into a measurement.',
  },
  excluded: {
    term: 'Excluded',
    what: 'Someone removed this capability from scoring deliberately. It is retained and visible rather than deleted.',
    action: 'Nothing, unless the removal was a mistake. Restore it on the capability map to score it again.',
  },
  not_measured: {
    term: 'Not measured',
    what: 'No capability in this run was scored on that dimension. It is not a zero — it is an absence, and it still carries its full share of the weighting.',
    action:
      'The weight beside it is how much of what this score claims to measure went unexamined. Unblocking the capabilities that would exercise it is what makes it measurable.',
  },
  capability_status: {
    term: 'Capability status',
    what: '“Tested” means every dimension scored for this capability was scored from direct observation; “Partial” means at least one was inferred rather than exercised. The other three are not scores at all: “Not reached” means only its documentation was read, “Blocked” means the run could not exercise it, and “Excluded” means a person removed it from scoring.',
    action:
      'Partial is not a lower score — it is a lower-confidence one, so check the captured evidence before treating a Partial capability as verified. The other three carry no score of their own; the coverage gaps list gives the reason for each. Where a “Not reached” capability shows a documentation grade, that grade is about its documentation and not about the capability working.',
  },
  scenarios_run: {
    term: 'Scenarios',
    what: 'How many distinct scenarios the run reported exercising for this capability, summed across its scored dimensions. “Inferred” beside it means at least one of those scores was reasoned rather than observed, and counts at 0.6 weight.',
    action:
      'A high score off one scenario is a thinner claim than the same score off eight. Where the count is not reported, the run never said — treat it as unknown, not as zero.',
  },
}
