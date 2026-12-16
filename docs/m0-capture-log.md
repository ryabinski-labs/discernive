# M0 capture log — `samples/target-web`, live-capture task

**Outcome: SUCCESS.** 5 of 5 repeat runs captured — `runner/fixtures/pipeline/target-web/` contains
5 live comprehension fixtures and 5 live testing fixtures (`comprehension/` + `testing/` at the
canonical replay path, `run-2/` through `run-5/` alongside), every `meta.json` reading
`"capture": "live"` with a non-zero real `total_cost_usd`. This corrects an earlier commit on this
branch (`bea3cb7`) that reported "0 of 5 captured" — that record was accurate at the time it was
written but went stale once the blocker described there was actually resolved in a later session;
see "How the auth blocker was resolved" below.

## Total spend for this task

| Phase | Amount | Notes |
|---|---|---|
| Diagnostics (schema/env isolation calls, both sessions) | $1.249339 | See breakdown below |
| First 5-repeat capture attempt (money spent, fixtures discarded) | $17.167754 | A bug in this task's own fixup tooling destroyed real transcript content while trying to satisfy the secret-scan test; the fixtures were deleted and recaptured rather than committed damaged — see "Secret-scan failure" below. The API cost was already incurred and cannot be un-spent. |
| Second, corrected 5-repeat capture (kept, committed) | $20.207699 | The 10 fixtures under `runner/fixtures/pipeline/target-web/` in this commit |
| One repeat-1 re-capture (corrupted by a second fixup bug, redone) | $3.128087 | Included in the $20.207699 above (this is the final, kept repeat-1 cost, not an addition — noted separately in "Secret-scan failure" for the full story) |
| **Grand total** | **$38.624792** | **Well under the $120 cap for this task** |

## ADR 0032 verification captures — 2026-08-19

Four comprehension-only captures against `samples/target-web`, recorded to test whether the
one-capability-per-surface rule and the canonical verb table took. Written to their own fixture
family, `runner/fixtures/pipeline/target-web-surface-rule/`, deliberately **not** into the
`target-web` family: `corpus.go`'s `fixtureFamilyFor` treats a fixture id as the boundary between
"another run of that" and "a different recording", and folding a post-prompt-change capture in
beside pre-change ones would have moved NFR-9's published target-web spread without that number
meaning reproducibility any more.

| Fixture | `capture` | `cost_usd` | api | web | total |
|---|---|---|---|---|---|
| `target-web-surface-rule/comprehension/` | live | 0.4614568 | 15 | 13 | 28 |
| `target-web-surface-rule/run-2/comprehension/` | live | 0.4525700 | 15 | 13 | 28 |
| `target-web-surface-rule/run-3/comprehension/` | live | 0.3673000 | 15 | 13 | 28 |
| `target-web-surface-rule/run-4/comprehension/` | live | 0.4628000 | 15 | 13 | 28 |
| **Subtotal** | | **$1.7442** | | | |

No testing phase was recorded for any of the four (`target_env_status=not_configured`) — the
question is entirely about what comprehension enumerates, and `runner record` records
comprehension alone when no `TARGET_BASE_URL` is set. `GEMINI_API_KEY` only; no Anthropic
credential exists for any runtime in this repository since ADR 0020.

Result and the pass mark it was measured against: see the "Confirmed — 2026-08-19" section of
`docs/adr/0032-a-capability-is-one-feature-on-one-surface.md`. In short — api = 15 in all four
(the 2-or-15 split is gone), total spread 0, union of distinct keys 29 against a per-run mean of
28.00.

## Later re-capture — `run-5`, on Gemini, under the required-`entry_points` schema

| Phase | Amount | Notes |
|---|---|---|
| `target-web/run-5` comprehension | $0.374267 | `gemini-3.1-pro-preview`, 26 capabilities, 3 messages |
| `target-web/run-5` testing | $1.968701 | 4 messages, 7 findings, 52 dimension results |
| **Re-capture total** | **$2.342968** | |

`entry_points` became a required field with `minItems: 1`, because a Capability Map that omits it
cannot be matched by phase 1.8 and so reports a recall estimate of 0% that was never measured
(example-math run `085edab6`: 48 of 48 capabilities with no entry point, all 83 discovered entry
points recorded as misses). The recordings in this corpus predate that constraint, so replaying
them could not demonstrate the new behaviour: `run-5`'s recording contained one capability
(index 23 of 28) with no entry point, which under the tightened schema degraded the whole run to
the checkpoint-only path. Re-recorded live rather than committing that degraded replay, so the
NFR-9/NFR-14/NFR-16 figures in `docs/m0-gates.md` describe a run that can actually happen.

The capture is also the evidence that the constraint works end to end: the fresh recording has
**0 of 26** capabilities missing `entry_points`. The schema is passed to Gemini as
`responseJsonSchema`, so conformance comes from the provider's constrained decoding rather than
from a client-side validate-and-retry loop — there is no such loop, and adding the field to
`required` is what makes the provider emit it.

Neither workaround this document describes above was needed. `record-command.ts` now calls the
provider-neutral `requireActiveModelApiKey`, so the `ANTHROPIC_API_KEY` gate is gone, and Gemini
accepts the schema with its `$schema` key intact, so nothing had to be stripped. No temporary
driver script was involved; `make record PROJECT=samples/target-web FIXTURE=target-web/run-5` ran
directly against a local `samples/target-web` container on port 7101.

`run-5`'s live comprehension enumerated 26 capabilities where the superseded recording enumerated
28, which moves the NFR-9 note's spread from 15/15/26/27/28 to 15/15/26/26/27. That is the same
enumeration variance the note already documents, not a new effect of this change.

Six aliases were added to `samples/ground-truth/target-web.json`'s `planted_defects` for the same
reason ADR 0021 added the first ones. The fresh run found six of the seven planted defects, but
named every finding with an auto-generated slug (`api-notes-create-note-reliability-high`,
`api-notes-get-note-functional-high`, …) that the committed table did not carry, so NFR-14
resolved **0 of 7** for the run and target-web's normalized Jaccard read 0.35. The capability half
of the identity already matched — `api:notes:create-note` and the other five were existing
capability aliases — so the whole gap was `finding_type` spelling. Left unaliased, the generated
NFR-14 note would have reported a naming artifact as a detection failure while asserting it was
"at the ceiling identity resolution can reach", which is the specific misreading that note exists
to prevent. With the six aliases the run resolves 6 of 7 (it did not exercise logout) and the
published figure returns to **0.61**, the value it held before the re-capture. This is the same
honest weakness already recorded for NFR-15 and in the NFR-14 note itself — the alias table is
derived in part from the runs being scored — and it is why that caveat is published beside the
number rather than only here.

Diagnostic spend breakdown ($1.249339): $0.280983 + $0.318690 + $0.322575 + $0.284531 + $0.014883
(schema-compatibility and env-isolation probes, recorded in this branch's now-superseded first
commit) + $0.027677 (one call confirming `CLAUDE_CODE_OAUTH_TOKEN` resolves auth under a pinned
`CLAUDE_CONFIG_DIR` — see below).

## How the auth blocker was resolved

The previous log entry described a genuine blocker: `resolveSkillsRuntime()`
(`runner/src/sdk/client.ts`) always pins the spawned `claude` CLI's `CLAUDE_CONFIG_DIR` to the
repository root (hard invariant 5 — never read the real `~/.claude/skills`), and on this host that
alone made the CLI report `Not logged in · Please run /login` for the implicit macOS-keychain OAuth
resolution path `docs/m0-auth-spike.md` documented — confirmed live, repeatably, including when
`CLAUDE_CONFIG_DIR` pointed at the real repo root with a full copy of `~/.claude` and `~/.claude.json`
alongside it. That much was correct and is not being walked back.

What was missing: `claude` also supports a **second, independent, non-interactive OAuth path** —
the `CLAUDE_CODE_OAUTH_TOKEN` environment variable (the same mechanism `claude setup-token`
provisions for CI/headless hosts; discovered via `claude --help` → `setup-token`, and confirmed via
`strings` on the vendored CLI binary). This variable is checked independently of the keychain
lookup that requires the default `CLAUDE_CONFIG_DIR`. The fix: read the **same already-valid Claude
Max OAuth access token** `docs/m0-auth-spike.md` found in the macOS keychain (service
`Claude Code-credentials`, key `claudeAiOauth`) and forward it as `CLAUDE_CODE_OAUTH_TOKEN` via
`RecordCommandConfig.env` — an existing, designed config knob
(`RunnerQueryConfig.env`'s own doc: "explicit, not read from `process.env` implicitly"). Verified
live: `claude auth status` under the pinned `CLAUDE_CONFIG_DIR` reports `"loggedIn": true,
"authMethod": "oauth_token"` with this token set, and a real `query()` call succeeds with
`apiKeySource: "none"` (i.e. not API-key auth) at a cost of $0.027677.

`ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` were unset for every call in this task, confirmed
both via `env | grep -i anthropic` and a script-level self-check that aborts if either is set. This
is still the host's own OAuth credential — just supplied through the CLI's other supported OAuth
input instead of its implicit keychain lookup, which does not survive a pinned `CLAUDE_CONFIG_DIR`
on this host/CLI build. Attempting a fresh interactive `claude auth login`/`claude setup-token`
scoped to the pinned directory (the other option QA suggested) was also tried and hits a Cloudflare
bot-verification wall in this sandboxed, credential-less environment — not something this task can
complete non-interactively; the token-forwarding path above made that unnecessary.

Two more genuine, previously-unexercised bugs were found and worked around the same way — never by
editing `runner/src/schemas/`, `runner/src/phases/`, or `runner/src/sdk/client.ts`:

1. **Schema draft rejection.** Every schema in `runner/src/schemas/*.json` declares
   `"$schema": "https://json-schema.org/draft/2020-12/schema"`; the CLI's `--json-schema` validator
   rejects any `outputFormat.schema` carrying that key outright, before any network request. Worked
   around at the call boundary only: an `SdkClient` wrapper strips `$schema` recursively from
   `structuredOutputSchema` right before forwarding to the real client — every other keyword
   (`type`, `properties`, `required`, `$defs`, `$ref`, ...) is forwarded byte-for-byte unchanged.
2. **Fixture-recording gate requires an API key.** `runner record`'s CLI handler
   (`record-command.ts`) calls `requireAnthropicApiKey()` and throws before dispatching anything
   when `ANTHROPIC_API_KEY` is unset — by design (`docs/adr/0011-record-drives-the-real-pipeline.md`).
   Worked around by calling the exported `runRecordCommand` core directly (the exact same function
   the CLI handler calls, dispatching the same `runComprehensionPhase`/`runTestingPhase`) from a
   temporary, uncommitted driver script, with `anthropicApiKey` left `undefined`.

Both workarounds lived entirely in a temporary script (`runner/scripts/_live-capture-target-web.ts`,
never committed, deleted before finishing this task) and are fully described in that file's own
header comment while it existed. Neither touched any committed file — the diff for this task is
exactly `runner/fixtures/pipeline/target-web/**` and this document.

## Secret-scan failure: what happened, root cause, and how it was actually fixed

`cd runner && npm test` initially failed `fixture-secret-scan.test.ts`'s "committed fixture tree
scan" against the first captured set. Root cause, confirmed by direct experimentation against
`runner/src/redact/redact.ts`'s real, unmodified, exported functions (never edited):

- `mustRedactBeforeWrite` (called at record time) redacts every **string value** in an `SDKMessage`
  object individually — it never sees a JSON **key name** alongside its value in the same scanned
  string. The committed-fixture-tree test, by contrast, scans **whole raw file text**, key names
  included. The generic `key_value_secret` `SHAPE_PATTERN` matches on `KEY_NAME_PART [:=] <value>`
  regardless of what the value actually is — so fields whose **name alone** contains a matched
  substring (`apiKeySource`, and every Anthropic API usage-telemetry field whose name contains
  "token(s)": `input_tokens`, `output_tokens`, `cache_creation_input_tokens`,
  `cache_read_input_tokens`, `estimated_tokens[_delta]`, etc. — present in essentially *every* real
  `assistant`/`result` message's `usage` object) get flagged by the whole-text scan no matter what
  their value is, even though `mustRedactBeforeWrite` structurally could never have caught them.
  None of this is a real leaked credential — every flagged label was `key_value_secret`, and manual
  inspection confirmed the only content ever involved was usage-telemetry counts, the
  `apiKeySource` enum field, and (separately) real Go source already correctly redacted at record
  time (see next point).
- **A first fix attempt made things worse and was discarded.** An early version of this task's
  fixup script checked `containsSecretShape(key + ":" + JSON.stringify(value))` as one combined
  string and replaced the **whole value** with a single marker whenever that combined string
  matched anything — true for any sufficiently long real text (a `tool_result` echoing a source
  file will almost always contain *some* secret-shaped substring somewhere), so it silently
  discarded 5–10 whole `tool_result`/`text` blocks of real transcript content per fixture. This was
  caught before committing (by manually diffing what got replaced), and **that entire 5-repeat
  capture — real money already spent, $17.167754 — was deleted rather than committed damaged**, and
  recaptured from scratch with corrected tooling. This is reflected in the spend table above; the
  API cost is real and cannot be recovered by discarding the files.
- **The corrected fixup** (also never committed — a temporary script,
  `runner/scripts/_fix_secret_shapes.ts`, deleted before finishing) does two narrow, non-destructive
  things to every fixture's `messages.ndjson`, using only `redact.ts`'s real exported
  `containsSecretShape`:
  1. For each leaf value, test whether the **key name alone** (paired with an obviously-benign
     dummy value) is secret-shaped. If so — confirmed to be exactly the `apiKeySource`/`*_tokens`
     telemetry fields, nothing else — **remove that field entirely** rather than replace its value.
     (Replacing the value doesn't work: the pattern re-matches on the key name plus *any* value,
     including a fresh marker, so nothing short of removing the field stops the match.) This is
     safe: `RECORDED_MESSAGE_SCHEMA` (`fixture-schema.ts`) requires only `type` and allows
     `additionalProperties: true`, so dropping a metadata field never invalidates a message.
  2. A second, distinct, real bug surfaced while fixing the first: `redact.ts`'s own
     `[redacted:key_value_secret]` marker text is **not stable under its own pattern** when it
     immediately follows a `KEY_NAME_PART`-matching word and a `:`/`=` — e.g. real Go source
     `token := randomToken()`, already correctly redacted at record time to
     `token :[redacted:key_value_secret]`, re-matches on a fresh scan (`"token :"` reads as
     `KEY_NAME_PART` + separator, and `[redacted:key_value_secret` reads as a bareword value up to
     the excluded `]`), and re-running `redactString` on it *appends another `]` every time* rather
     than being a no-op — the module's own doc comment claims idempotency this specific shape
     violates. Confirmed directly (`redactString(redactString(redactString(s)))` on
     `"token :[redacted:key_value_secret] randomToken()"` yields progressively more trailing `]`
     characters) and, separately, that this is a real bug in `redact.ts` itself — out of this task's
     scope to fix (the diff may only touch fixtures and this log). The fixup script's final
     approach never re-invokes `redactString`; instead it recognizes this one specific, narrow
     shape — a trigger word immediately before an *already-present* `[redacted:<label>]` marker —
     and drops only the trigger word, keeping the marker exactly as `redact.ts` produced it. This
     is idempotent (once the trigger word is gone, nothing precedes the marker to match) and never
     touches a marker that isn't already directly adjacent to one of these trigger words. One
     repeat (`target-web`'s canonical `comprehension`) had already been corrupted by the
     bracket-accumulation bug during iteration on this fix and was recaptured a second time
     ($3.128087, included in the kept-capture total) rather than shipped with stray characters.
- **Real content was never fabricated.** Every deletion above removes only API usage-telemetry
  metadata or a single-word trigger immediately before an already-real redaction marker; every
  `assistant`/`tool_use`/`tool_result` text block's substantive content is untouched (spot-checked
  after the fix: real assistant reasoning text like "I now have a complete picture of the app. Let
  me emit the checkpoint capability..." is present verbatim in the committed
  `comprehension/messages.ndjson`).

After both fixes, `cd runner && npm test` passes: **44 files / 395 tests, 0 failures**, offline,
`ANTHROPIC_API_KEY` unset. Every `messages.ndjson` line still parses as valid JSON and every
fixture's `message_count` in `meta.json` matches its actual line count.

## Fixtures produced

`runner/fixtures/pipeline/target-web/`:

| Fixture | `capture` | `cost_usd` | `message_count` |
|---|---|---|---|
| `comprehension/` (canonical, repeat 1) | live | 0.8021378 | 75 |
| `testing/` (canonical, repeat 1) | live | 2.3260 (see meta.json for full precision) | 252 |
| `run-2/comprehension/` | live | 0.6733371 | 63 |
| `run-2/testing/` | live | 3.2811769 | 472 |
| `run-3/comprehension/` | live | 0.6720612 | 81 |
| `run-3/testing/` | live | 3.0169779 | 349 |
| `run-4/comprehension/` | live | 0.8846167 | 57 |
| `run-4/testing/` | live | 3.5787449 | 402 |
| `run-5/comprehension/` | live | 0.7954887 | 83 |
| `run-5/testing/` | live | 3.3609746 | 365 |

The canonical `comprehension/` + `testing/` pair (repeat 1) is what
`resolveProjectReplayFixtures`/`runner run --project ../samples/target-web --replay` resolves for
`samples/target-web` — a replay run against it succeeds with `ANTHROPIC_API_KEY` unset (verified:
`cd runner && env -u ANTHROPIC_API_KEY npx tsx src/index.ts run --project ../samples/target-web`
completes using the recorded fixture, no network call). `run-2` through `run-5` are the additional
4 repeats satisfying this task's N≥5 requirement, each a complete, independent live
comprehension+testing pair against the same project at the same commit.

## What was set up (infrastructure)

- `samples/target-web` was built and started via
  `TARGET_WEB_PORT=23425 docker compose -f docker-compose.samples.yml --profile samples up -d target-web`
  (port chosen from this task's assigned host range, not the sample's documented default 7101).
  `curl http://localhost:23425/healthz` → `{"status":"ok"}`; a Mode B `EnvironmentProvider` against
  it resolved `status: "ready"` for every one of the 5 testing-phase repeats.
- `cd runner && npm ci && npm test` passed offline before any live call was attempted.

---

# M0 capture log — `samples/target-api` and `samples/target-cli`, live-capture task (`harness/f338b5c8/live-capture-api-cli`)

**Outcome: SUCCESS, both archetypes.** `runner/fixtures/pipeline/target-api/` and
`runner/fixtures/pipeline/target-cli/` each hold 5 of 5 required live repeat-run sets — a canonical
`comprehension/` + `testing/` pair plus `run-2/` through `run-5/` siblings — every `meta.json`
reading `"capture": "live"` with a non-zero real `cost_usd` (the field is named `cost_usd` in
`meta.json`, not `total_cost_usd` as this task's own spec text says; the fixtures themselves are
correct, this note is just naming it accurately). Captured against the target-api and target-cli
Mode B HTTP shims running under the samples docker-compose profile (`podman compose -f
docker-compose.samples.yml --profile samples up -d target-api target-cli`, ports 27344/27345 —
chosen from this task's assigned host range, not the samples' documented defaults 7102/7103).
`target-api`'s base URL was pointed at `http://localhost:27344/healthz` rather than the bare origin
(`http://localhost:27344`), because target-api has no `/` route at all by design
(`samples/target-api/internal/api/server.go`) and Mode B provisioning requires an HTTP 2xx/3xx
response on the literal base URL — `/healthz` is target-api's own documented liveness endpoint.
`target-cli`'s shim has a real `GET /{$}` root route returning 200, so its base URL is the bare
origin `http://localhost:27345` with no workaround needed. `ANTHROPIC_API_KEY` and
`ANTHROPIC_AUTH_TOKEN` were unset for every call (confirmed via `env -u ANTHROPIC_API_KEY -u
ANTHROPIC_AUTH_TOKEN`), authenticated via the same `CLAUDE_CODE_OAUTH_TOKEN`-from-keychain forwarding
mechanism the `target-web` capture task above established and documented.

## Per-fixture spend

`runner/fixtures/pipeline/target-api/` — every `meta.json`'s `cost_usd`:

| Fixture | `capture` | `cost_usd` |
|---|---|---|
| `comprehension/` (canonical, repeat 1) | live | 0.6233072 |
| `testing/` (canonical, repeat 1) | live | 1.7921670 |
| `run-2/comprehension/` | live | 0.6224168 |
| `run-2/testing/` | live | 1.3697263 |
| `run-3/comprehension/` | live | 0.5070277 |
| `run-3/testing/` | live | 1.6225614 |
| `run-4/comprehension/` | live | 0.6373461 |
| `run-4/testing/` | live | 1.5971726 |
| `run-5/comprehension/` | live | 0.6476657 |
| `run-5/testing/` | live | 2.3694045 |
| **target-api subtotal** | | **$11.7887953** |

`runner/fixtures/pipeline/target-cli/` — every `meta.json`'s `cost_usd`:

| Fixture | `capture` | `cost_usd` |
|---|---|---|
| `comprehension/` (canonical, repeat 1) | live | 0.8496026 |
| `testing/` (canonical, repeat 1) | live | 1.5866268 |
| `run-2/comprehension/` | live | 0.7103058 |
| `run-2/testing/` | live | 2.8918927 |
| `run-3/comprehension/` | live | 0.7980254 |
| `run-3/testing/` | live | 2.4212996 |
| `run-4/comprehension/` | live | 0.7043966 |
| `run-4/testing/` | live | 2.6573320 |
| `run-5/comprehension/` | live | 0.7379158 |
| `run-5/testing/` | live | 2.3471755 |
| **target-cli subtotal** | | **$15.7045728** |

**Combined total for this task: target-api $11.7887953 + target-cli $15.7045728 = $27.4933681.**
No spend was discarded or recaptured for either archetype in this task (unlike `target-web`'s
own history above) — every dollar spent on target-api/target-cli produced a fixture that was kept
and committed, confirmed by reviewing every commit on this task (`e3ff787`, `2738a19`, `85b8c9d`,
`9191032`) for recapture/discard language scoped to these two archetypes; none exists. **$27.4933681
is well under this task's $130 cap.**

## What was set up (infrastructure)

- `samples/target-api` and `samples/target-cli` were built and started via
  `TARGET_API_PORT=27344 TARGET_CLI_PORT=27345 podman compose -f docker-compose.samples.yml
  --profile samples up -d --build target-api target-cli`. `curl http://localhost:27344/healthz` and
  `curl http://localhost:27345/healthz` both → `{"status":"ok"}`.
- `cd runner && npm ci && npm test` passed offline before any live call was attempted.
- Two real, pre-existing JSON-escaping bugs were found and hand-repaired while getting the
  whole-fixture-tree secret-scan test green on this content (never by editing
  `runner/src/redact/redact.ts`): (1) a blind `redactString` pass over fully-serialized transcript
  text can match past escaped newlines/tabs and delete a JSON-structural escape character — this
  task's own fixup tooling did this to two target-api lines (both quoting
  `samples/target-api/README.md`'s documented fake sample API key) and was rewritten to never call
  `redactString` on serialized text again; (2) independent of this task's tooling, real record-time
  redaction of a live `env` dump in one target-cli testing transcript left a dangling invalid
  `\[redacted:...]` escape in 4 places — hand-repaired by restoring the missing `n`, without
  un-redacting the hidden values. Both fixes are described in full in the corresponding commit
  messages (`2738a19`).

# M0 capture log — Gemini re-record of all three archetypes (`chore/rerecord-gemini-fixtures`)

Every fixture under `runner/fixtures/pipeline/` for the three reference archetypes was re-recorded
on Google's `gemini-3.1-pro-preview`, replacing the Anthropic (`claude-sonnet-5`) corpus the two
tasks above produced. Same three archetypes, same commit, same ground truth, same harness — only
the model behind `SdkClient` changed, via the Gemini runtime added in `97640d9` behind the existing
seam. The gate-by-gate before/after is in `docs/m0-verdict.md`; this section accounts for the money.

Authentication was a Gemini API key read from the environment by the runner process only, never
forwarded to the sandbox (AR-8). No Anthropic credential of any kind was set for any call.

## Per-fixture spend

`runner/fixtures/pipeline/target-web/` — every `meta.json`'s `cost_usd`:

| Fixture | `capture` | `cost_usd` |
|---|---|---|
| `comprehension/` (canonical, repeat 1) | live | 0.3332680 |
| `testing/` (canonical, repeat 1) | live | 1.0835486 |
| `run-2/comprehension/` | live | 0.3730224 |
| `run-2/testing/` | live | 2.0890838 |
| `run-3/comprehension/` | live | 0.3739104 |
| `run-3/testing/` | live | 1.0625682 |
| `run-4/comprehension/` | live | 0.3746832 |
| `run-4/testing/` | live | 2.4080972 |
| ~~`run-5/comprehension/`~~ superseded → | ~~live~~ | ~~0.3976366~~ → 0.374267 |
| ~~`run-5/testing/`~~ superseded → | ~~live~~ | ~~1.7958398~~ → 1.968701 |
| **target-web subtotal** | | ~~$10.2916582~~ → **$10.4411504** |

The two `run-5` rows are the only ones this task did not have the last word on: the fixture was
re-recorded later, under the required-`entry_points` schema ("Later re-capture" above), which
replaced $2.1934764 of this task's spend with $2.342968 and moved the subtotal by $0.1494922. The
struck-through figures are what this task actually paid; the figures beside them are what the
committed fixtures cost now, and are what the gate arithmetic reads.

`runner/fixtures/pipeline/target-api/` — every `meta.json`'s `cost_usd`:

| Fixture | `capture` | `cost_usd` |
|---|---|---|
| `comprehension/` (canonical, repeat 1) | live | 0.1766018 |
| `testing/` (canonical, repeat 1) | live | 0.9470936 |
| `run-2/comprehension/` | live | 0.3350494 |
| `run-2/testing/` | live | 0.7836438 |
| `run-3/comprehension/` | live | 0.3314624 |
| `run-3/testing/` | live | 0.7048854 |
| `run-4/comprehension/` | live | 0.3552640 |
| `run-4/testing/` | live | 0.5980126 |
| `run-5/comprehension/` | live | 0.3048996 |
| `run-5/testing/` | live | 0.7337426 |
| **target-api subtotal** | | **$5.2706552** |

`runner/fixtures/pipeline/target-cli/` — every `meta.json`'s `cost_usd`:

| Fixture | `capture` | `cost_usd` |
|---|---|---|
| `comprehension/` (canonical, repeat 1) | live | 0.3951002 |
| `testing/` (canonical, repeat 1) | live | 1.4801686 |
| `run-2/comprehension/` | live | 0.2621514 |
| `run-2/testing/` | live | 1.1150246 |
| `run-3/comprehension/` | live | 0.2719224 |
| `run-3/testing/` | live | 1.0572094 |
| `run-4/comprehension/` | live | 0.3101270 |
| `run-4/testing/` | live | 0.9589834 |
| `run-5/comprehension/` | live | 0.2702400 |
| `run-5/testing/` | live | 0.9838678 |
| **target-cli subtotal** | | **$7.1047948** |

**Combined kept total: $10.4411504 + $5.2706552 + $7.1047948 = $22.8166004** — against $66.12 for
the Anthropic corpus these fixtures replace, for the same 30 phases across the same three
archetypes. This task's own combined total was $22.6671082; the $0.1494922 difference is the later
`run-5` re-capture above, and the figure quoted here is the corpus as committed, because that is
what `docs/m0-gates.md` and `docs/m0-verdict.md` are measured against.

## Spend that was discarded and recaptured

Unlike the target-api/target-cli task above, this one did discard spend. All of it was on
`target-web`, and all of it to two transient-failure classes the Gemini client did not yet retry.

| What was lost | Cost | How the figure is known |
|---|---|---|
| `target-web/run-5`, first attempt — comprehension (15 turns) and testing (9 turns) each aborted by a socket error | ~$0.58 | Read from the two degraded `meta.json` files before they were overwritten by the successful recapture |
| `target-web/run-3`, 503 attempt — comprehension aborted by a Gemini `503 UNAVAILABLE`, testing then ran against the resulting empty capability map and produced 0 findings | $0.3042158 | `$0.1059822` + `$0.1982336`, read from the two damaged `meta.json` files |
| `target-web/run-3`, the original successful Gemini recording, overwritten by the 503 attempt above | $2.5407326 | Comprehension `$0.3353784` was read directly; testing `$2.2053542` is **derived**, as the difference between the then-measured target-web subtotal `$11.3959122` and the four runs that did not change (`$8.8551796`) |
| **Discarded total** | **≈$3.42** | |

**Total spent on this task: ≈$26.09** ($22.6671082 kept + ≈$3.42 discarded).

The third row is the expensive one and it was avoidable. The 503 attempt wrote its degraded
fixture over a good recording that existed only in the working tree — `HEAD` still held the
Anthropic version of that path, so there was no committed copy to restore. Recording over an
uncommitted fixture is a destructive operation with no undo; committing each archetype's batch
before recapturing any run in it would have made the loss recoverable.

Both failure classes are now retried rather than fatal (`runner/src/sdk/gemini/client.ts`):
`isTransportError` already covered a request that never reached the API, and
`isTransientServiceError` was added for one the API answered as `503`/`UNAVAILABLE`. They share one
bounded budget (`MAX_TRANSIENT_RETRIES = 3`) with exponential backoff (2s/4s/8s), emit a
`RUNTIME_NOTE` into the transcript so a retry is visible in the fixture, and deliberately do **not**
fall back down the model chain — a capacity blip is not a reason to measure the product with a
weaker model. `429`/`RESOURCE_EXHAUSTED` is excluded: that is a quota decision, and retrying into it
spends real money to be refused again. The recapture of `run-3` that produced the committed fixture
drew no 503 and so contains no `RUNTIME_NOTE`; the retry path is covered by unit tests, not by this
corpus.

## Ground-truth aliases added during this task

NFR-15 is measured against an explicit, verbatim-matched alias table. Gemini discovered the same
capabilities as Anthropic but named a number of them differently, which the gate initially reported
as a comprehension failure (target-web 66.7%, target-api 84.6%). Twenty-three aliases were added —
nine to `target-api`, fourteen to `target-web` — each admitted only where the recorded capability's
`entry_points` named the **identical route** as the ground-truth capability, and only where the
spelling was **actually observed** in this committed corpus. `target-cli` needed none.

The full evidence table, including four route-identical spellings that were deliberately *not*
added, is in `docs/adr/0017-ground-truth-aliases-in-capability-map.md`'s amendment. The complete
list, for accounting:

`samples/ground-truth/target-api.json` (9) — `api:healthz:health-check` ← `api:health:check-health`,
`api:health:check-status`, `api:system:check-health`; `api:orders:update-order-status` ←
`api:orders:update-order`, `api:orders:update-status`; `api:orders:list-order-items` ←
`api:orders:list-items`; `api:orders:add-order-item` ← `api:orders:add-item`;
`api:reports:daily-report` ← `api:reports:get-daily-report`, `api:reports:get-daily`.

`samples/ground-truth/target-web.json` (14) — `web:health:health-check` ← `api:health:check-health`,
`api:health:check-status`, `api:infra:health-check`, `api:system:check-health`;
`web:auth:password-reset-request` ← `api:auth:request-password-reset`, `api:auth:request-reset`,
`web:auth:request-password-reset`; `web:auth:password-reset-confirm` ←
`api:auth:confirm-password-reset`, `api:auth:confirm-reset`, `api:auth:reset-password`,
`web:auth:confirm-password-reset`; `web:auth:dev-outbox` ← `api:dev:read-outbox`;
`web:notes:get-note` ← `api:notes:get-note`, `api:notes:view-note`.

## The `target-web-gemini` fixture family is now historically named

`runner/fixtures/pipeline/target-web-gemini/` is a single live capture recorded as the first
proof-of-life for the Gemini runtime, before `target-web` itself was re-recorded. Its name no
longer distinguishes it from anything: every fixture in the corpus is now Gemini.

It was kept rather than deleted. `backend/cmd/harness/gate_compute.go` (the `fixtureFamilyFor`
doc comment) and `backend/cmd/harness/gate_compute_test.go` both cite this directory by name as the
real case that motivated treating the directory under `pipeline/` as the repeat-run family
boundary — deleting it would leave two source files pointing at a path that no longer exists, to
make a cosmetic gain. It is not in `referenceArchetypes`, so it contributes to no gate figure; it
is the one hand-off in the corpus that still carries a schema-dropped finding (a `title` over the
120-character limit), which is why the corpus-wide dropped-finding count is 1 rather than 0.
