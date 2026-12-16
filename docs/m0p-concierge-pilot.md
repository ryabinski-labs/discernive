# M0p — Concierge pilot plan

**Status:** Not started. Written 2026-08-19.
**Milestone:** M0p (`docs/PRD.md` §13) — "runs in parallel with M0–M1".
**Owner:** unassigned.

## Why this document exists

M0p is the only milestone in §13 with **zero** progress. M0 ran and returned a
verdict, M1 shipped and is live in production, and the pilot that §13 says runs
*in parallel with both* has not begun. The words "M0p", "concierge" and "pilot"
appear nowhere in this repository outside `docs/PRD.md`.

That is R14 happening exactly as R14 describes it:

> Six things must all go right, and the plan tested them in the wrong order.
> […] Conjunctive risk compounds quietly: the plan can look healthy at every
> milestone and still be built on an assumption that was never tested.

The mitigation R14 names is "demand and pricing run in parallel via M0p." The
mitigation has not been applied. Every report this platform has produced has
been read by the person who built it.

## What M0p is

Per §13, verbatim:

> Deliver 5–10 quality reports to real teams **by hand**, using the same skills
> and rubric, output as a PDF. Charge for them. No platform required.
>
> **Exit:** ≥5 delivered and ≥3 paid; score-vs-fix-list preference observed
> rather than assumed; OQ-1 pricing signal collected; reference corpus
> assembled from real repos.

"No platform required" is the load-bearing phrase. M0p does not wait on
anything on the roadmap. It could have run in week one and it can run this
week.

## What it tests that nothing else can

| Question | Where it currently rests | What M0p does to it |
|---|---|---|
| **OQ-1 — pricing** | The only open question in §15. NFR-16 is computed against a **provisional** $49.00 list price marked `"provisional": true` in `runner/fixtures/pricing.json`. The cost gate therefore passes against a number nobody has ever been charged. | Charge real money and observe what is paid |
| **OQ-6 — score or fix list?** | Marked RESOLVED ("score leads"), with the row itself stating the decision is "**Tested in M0p, not assumed**" and "the concierge pilot is where the decision meets a real reader" | Watch which one they open first, and which one they forward |
| **R11 — the score reads as more objective than it is** | Mitigated structurally (integrity block, edit disclosure) but never tested on someone who did not build it | Hand a report to a stranger and find out what they think it certifies |
| **Demand** | Untested | Someone either pays or does not |
| **Reference corpus** | Three synthetic samples under `samples/` | Real repos, with real ground truth, which is what NFR-15 needs |

One correction this plan makes to the PRD: §15's closing line says pricing "is
blocked behind M3 cost data (R5)", but OQ-1's own row says to decide on **M0's**
measured cost plus M0p's willingness-to-pay signal. The M0 half now exists —
median run cost $0.73–$1.97 by archetype (`docs/m0-verdict.md`). OQ-1 is not
blocked on M3. It is blocked on the half of the input that requires talking to
someone.

## The uncomfortable precondition

A pilot report must not overstate what was measured. Before the first report
goes out:

- **Two of seven dimensions are implemented.** The report must say which five
  were not evaluated, in the report, not in a covering email — this was
  ryabinski-labs/discernive#186 (FR-6.5 Methodology & Limitations), and
  it is **done**. Every report now carries a Methodology & limitations section
  naming each unevaluated dimension and the weight it carries, stating
  coverage's and recall's denominators separately, splitting simulated
  findings from reproduced ones, and listing the run's limitations. It is
  computed in the backend (`internal/scoring/methodology.go`), so it travels
  in `report.json` and in the markdown brief, not only on screen.
- **The M0 reproducibility gates did not pass.** NFR-9 fails on two of three
  archetypes; NFR-14 on one. The pilot report must not present a point score as
  reproducible. §6.3's own fallback — publish an interval — is the honest
  option (#187).
- **NFR-15's 100% is measured against a denominator blind to the surface axis**
  (#188). Recall should not be quoted to a customer until that is fixed, or
  should be quoted with the caveat attached.
- **Nothing is watching production** (#190). The first customer run should not
  be what discovers the platform is down. **Done** — see below.

#186 and #190 were the two small ones that should land before the first report
leaves the building. Both have landed. #190's watcher (`cmd/monitor`,
`docs/adr/0035-the-watcher-is-a-third-process.md`) probes for the 2026-08-10
outage's actual signature — a run stuck at `running` past its timebox — plus
API readiness, dispatch failure rate and budget breaches, each with a runbook.
The backup half of §10.6/NFR-12 has also been exercised, not just configured:
`docs/restore-drill.md`'s log records a real point-in-time restore of the
production table, timed at 4m34s, with a verified byte-identical spot-check.
The rest can be handled by wording, because M0p is
delivered *by hand* — a human writes the caveats and can be accurate about them
in a way an unbuilt report section cannot. That argument no longer has to cover
the dimension disclosure: the report makes it itself now, which is the point —
a caveat a human remembers to write is not a caveat the product carries.

## Positioning constraint

From R11, non-negotiable and it applies to every word of pilot collateral:

> **never market scores as third-party-verifiable attestations, certifications,
> or badges**

A concierge report is a paid expert assessment. It is not an audit, not a
certification, and not independent — the customer's repo is the input and the
customer can shape the map. Say so in the report.

## Who to approach

Five to ten teams. The selection criteria matter more than the count:

1. **Mode B compatible** — a deployed staging or preview URL exists. Mode A
   does not exist (#199), so a team with no running deployment cannot be
   served.
2. **Web product** — v1 is web-only (N3, OQ-7).
3. **Real stakes, small blast radius** — a team that would act on findings.
   Seed-stage products, internal tools with real users, agency-built apps
   before hand-off.
4. **Willing to be charged.** A free report tests nothing about OQ-1. A
   discounted one is acceptable; a free one is not, and "we'll pay if it's
   useful" is a free one.
5. **Not a friend doing a favour.** A favour buys a polite reply, and a polite
   reply is not a signal.

Deliberately excluded: anyone who would need the sandbox (#189), anyone with a
repo the platform cannot reach, and anyone who wants a security audit — D7 is
not implemented and this must not be sold as one.

## The delivery loop, per team

1. **Scope call, 20 minutes.** What the product does, who uses it, where the
   staging URL is, what they think is broken. Record their answer to "what
   would make this report worth paying for" **before** they see anything.
2. **Run it.** Mode B, Standard preset, against their URL, with credentials
   they supply for a test account. Never a real card number — Stripe test mode
   only; this platform stores what it sees.
3. **Hand-build the ground-truth map** for their repo while the run executes.
   This is the reference-corpus deliverable and it costs almost nothing extra
   at this point. It is also the only way to get an honest NFR-15 number.
4. **Write the report by hand** from the run output, PDF, with the limitations
   section written in prose. Add anything the model missed — the pilot is a
   test of the offer, not of the automation, and the difference between the two
   is itself the finding.
5. **Deliver live, 30 minutes, screen shared.** This is the measurement, not
   the delivery. Watch: what they open first, what they scroll past, what they
   screenshot, what they ask about, whether they say the number out loud.
6. **Invoice.** Then observe whether it is paid without a chase.
7. **Follow up at 2 weeks.** What did they fix? Would they buy a re-test? A
   re-test purchase is the strongest available signal for the whole longitudinal
   thesis (R15).

## What gets recorded per engagement

A row per team, in a single file, filled in during the session rather than from
memory:

- Score-vs-fix-list: which was opened first, which was forwarded internally
- Did they treat the score as an assessment or as a certification (R11)
- Quoted price, price paid, whether paid without chasing
- Stated willingness to pay for a **re-test**, and at what price
- Capabilities the map missed that they named unprompted (this is real recall
  data — the FR-1.7 blind spot in reverse)
- Dimensions they asked about that do not exist yet (ranks #195 by demand
  rather than by PRD order)
- Whether they asked who verified it (the R11 tell)

## Exit criteria

§13's, unchanged:

- [ ] ≥5 reports delivered
- [ ] ≥3 paid
- [ ] Score-vs-fix-list preference **observed**, not assumed
- [ ] OQ-1 pricing signal collected
- [ ] Reference corpus assembled from real repos

And one addition this plan proposes, because §13's list can be satisfied
without learning the most important thing:

- [ ] At least one team asked for a **re-test** — the first evidence that the
      longitudinal loop (R15, and the whole reason M4 exists) is worth anything
      to somebody who is not us

## Stop conditions

M0p is designed to be able to fail, and the failures are informative:

- **Nobody pays.** OQ-1 has an answer and it is not a price. Re-open the value
  proposition before building M2–M5 on top of it.
- **They want the fix list and ignore the score.** UX-7 and §9.1.1 are wrong,
  the dashboard leads with the wrong thing, and R15's "the moat is the
  longitudinal score" premise needs re-examination. OQ-6's own row pre-commits
  to the response: soften first-run framing, do not demote the score — but that
  pre-commitment should survive contact with the data, not replace it.
- **They read it as a certification.** R11 has materialized. Positioning and
  report copy change before anything else ships.
- **The reports are only useful because a human rewrote them.** The offer is
  consulting, not a platform. That is worth knowing in month one rather than
  after M5.

## Cost

Roughly $2–8 in model spend across 5–10 runs at measured per-run cost, plus
about a day of human time per engagement. Against ~19–26 weeks of remaining
roadmap being built on untested demand, this is the cheapest disconfirming
evidence available, which is precisely the argument §13 already makes by
placing M0p in parallel with M0.
