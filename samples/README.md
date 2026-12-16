# samples

Fixture target applications used by the reproducibility harness (`backend/cmd/harness`,
`make gates`) and by runner tests — never live customer code.

- `target-web/`, `target-api/`, `target-cli/` — small representative apps the harness
  runs the platform against on a fixed cadence to track score/finding stability
  (NFR-9, NFR-14)
- `ground-truth/*.json` — hand-built capability maps for the same targets, used to
  measure comprehension recall (NFR-15) against a known-correct answer

Owned by the reproducibility-harness task — this directory is scaffolding only until
it lands.
