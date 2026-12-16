# ADR 0015: Assessment Validity and Immutable Run Snapshots

## Status

Accepted 2026-08-10.

## Context

Production run `df933eead47365dcc210d8f4ee80eccb` failed while acquiring its
GitHub snapshot. The runner converted that prerequisite failure into an empty
completed hand-off. The control plane scored the empty set as zero and the UI
presented an F-grade report. Result ingestion also wrote mutable project-level
capabilities and findings, so later runs could change an older report.

## Decision

Repository intake and comprehension that yields no capabilities are fatal run
failures. Capability-local execution failures may still degrade to explicit
blocked results.

Validated result ingestion is the only operation that completes a run. A bare
`run_completed` event is an observation after result acceptance and cannot
drive a status transition or score an empty set.

New results persist an immutable capability, finding, and dimension snapshot
under the run. Project-level capability and finding records remain mutable
current-state projections. Historical reports prefer the run snapshot and use
project records only for legacy runs created before this decision.

A completed run with no tested dimension has no reportable Product Score. The
report endpoint returns an unavailable state rather than serializing `0/F` as a
product judgment.

Result payloads are content-digested. A retry with the same payload and a fresh
signed envelope converges to the original completion.

## Consequences

- Infrastructure and source failures no longer become product-quality grades.
- Existing invalid historical rows remain immutable but their scored report is withheld.
- New historical reports are stable across later capability edits and reruns.
- Result persistence is retry-safe but is not yet a single DynamoDB transaction; attempt fencing and manifest sealing remain required foundation work.
- Production targets are readiness/recall-only until an action-level enforcement proxy exists.
