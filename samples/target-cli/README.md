# target-cli

The HTTP shim in this directory (`internal/shim`, served on **port 7103**)
is a **Mode B test harness, not a capability of the CLI under test.**
Mode B (`docs/PRD.md` §5) addresses every target by an HTTP `base_url`,
and a CLI has no listening port of its own — the shim exists solely so
the runner can point a `base_url` at `tasks-cli` the same way it would at
`target-web` or `target-api`. It implements none of `tasks-cli`'s own
behavior; it shells out to the real compiled binary and reports back
exactly what that process printed and exited with. See "The Mode B HTTP
shim" below for its two endpoints, and
[`../ground-truth/target-cli.json`](../ground-truth/target-cli.json),
which deliberately does not list `/exec` or `/healthz` as capabilities.

`tasks-cli` itself is a tiny local task tracker — **fixture only, not a
real product.** It exists to give the reproducibility harness
(`backend/cmd/harness`, `make gates`) and the runner's
comprehension/scoring pipeline a fixed, known-defect CLI-only target to
run against. See `samples/README.md` for how the three sample archetypes
fit together.

- 10 documented subcommands: `init`, `add`, `list`, `show`, `update`,
  `complete`, `remove` (alias `rm`), `export`, `stats`, `version`. One
  additional subcommand, `purge`, is fully implemented but deliberately
  left out of `tasks-cli --help`'s command table — see "Undocumented
  command" below.
- State lives in a single JSON file, `tasks.json` in the current
  directory by default, overridable with `--store <path>` on any
  subcommand or the `TASKS_CLI_STORE` environment variable.
- Ground-truth capability map (used to measure comprehension recall,
  NFR-15): [`../ground-truth/target-cli.json`](../ground-truth/target-cli.json).

## Running it

### As a CLI, locally

```
go build -o tasks-cli ./cmd/tasks-cli
./tasks-cli --help
./tasks-cli init
./tasks-cli list
```

### Via the sample stack (CLI + shim, in a container)

```
docker build -t target-cli .
docker run --rm -p 7103:7103 target-cli
curl http://localhost:7103/healthz
# {"status":"ok"}
curl -s -X POST http://localhost:7103/exec \
  -H 'Content-Type: application/json' \
  -d '{"command":"version","args":[]}'
# {"command":"version","args":[],"exit_code":0,"stdout":"tasks-cli version 1.4.0\n","stderr":""}
```

Or via the repo's sample stack: `docker compose -f docker-compose.samples.yml --profile samples up -d target-cli` (service name `target-cli`, matching the DNS name the control plane's hostname-safety allowlist already expects — `backend/internal/safety/rulesdata/default_rules.yaml`). The `--profile samples` flag is required — see the repo root `README.md`'s "Sample targets compose stack" section for why.

Tests: `go test ./...` — includes a reproduction of every defect below,
plus coverage of the shim's `/exec` endpoint end to end (real subprocess,
not a stub).

## The Mode B HTTP shim

`internal/shim` (entrypoint `cmd/shim`) is the only thing listening on
7103. It has exactly two routes:

```
GET  /healthz   liveness probe -> 200 {"status":"ok"}
POST /exec      {"command":"list","args":["--json"]}
                -> 200 {"command":"list","args":["--json"],
                        "exit_code":0,"stdout":"...","stderr":""}
```

`POST /exec` runs `tasks-cli <command> <args...>` as a subprocess and
reports back its exit code, stdout and stderr verbatim as JSON — the
shim never inspects or reinterprets what the CLI produced. A 200 from
`/exec` means the shim successfully ran the CLI and captured its output,
**not** that the CLI itself succeeded — check `exit_code` for that
(see the `remove` defect below, reproduced through the shim in
`internal/shim/shim_test.go`). A non-200 from `/exec` (400/500) means the
shim itself failed — a malformed request body, a missing `command`, or
the `tasks-cli` binary failing to start at all.

The shim inherits its own process environment, so `TASKS_CLI_STORE`
(pinned to `/app/data/tasks.json` in the Dockerfile) is shared by every
`/exec` call within one container's lifetime — the container behaves
like one continuous CLI session, not a fresh process per request.

## Defects

Every example below assumes a fresh, freshly-initialized store. Run
`tasks-cli init` (or `POST /exec {"command":"init"}` through the shim)
immediately before each example if you've mutated state since.

```
export STORE=/tmp/target-cli-demo.json
export TASKS_CLI_STORE="$STORE"
tasks-cli init
```

### 1. `remove` exits 0 on a failed delete (`cli:remove:remove-task`)

`tasks-cli remove <id>` for an id that doesn't exist prints an error to
stderr but exits 0, the same as a successful delete.

```
tasks-cli remove does-not-exist-id
echo "exit=$?"
```

Expected if correct: a non-zero exit code (nothing was deleted).
Actual: `tasks-cli: remove: no task with id "does-not-exist-id"` on
stderr, then `exit=0`. A script that runs
`tasks-cli remove "$id" && do_something_that_assumes_it_worked` proceeds
as if the delete succeeded.

Through the shim:

```
curl -s -X POST http://localhost:7103/exec -H 'Content-Type: application/json' \
  -d '{"command":"remove","args":["does-not-exist-id"]}'
# {"command":"remove","args":["does-not-exist-id"],"exit_code":0,
#  "stdout":"","stderr":"tasks-cli: remove: no task with id \"does-not-exist-id\"\n"}
```

### 2. `export --json` is ignored (`cli:export:export-tasks`)

`export --help` documents `--json` as switching the output format from
CSV to a JSON array. The flag is parsed without error but never read
again — `export` always emits CSV.

```
tasks-cli export --json | head -1
```

Expected if correct: a JSON array (`[` or `[{"id":...`).
Actual: `id,title,priority,status,due,created_at` — the CSV header, same
as plain `tasks-cli export`.

### 3. `init` is not idempotent (`cli:init:init-store`)

`init --help` says init is "safe to run multiple times" and preserves an
existing store unless `--force` is given. It actually overwrites the
store with the 3-task seed data unconditionally, every time, regardless
of `--force`.

```
tasks-cli init
tasks-cli add --title "do not lose me" --priority high
tasks-cli list --json | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))'
# 4
tasks-cli init
tasks-cli list --json | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))'
# 3 — the task just added is gone, with no warning and no --force needed
```

Expected if correct: the second `init` is a silent no-op (still 4 tasks),
since no `--force` was passed. Actual: back to 3 seed tasks — real data
loss, and the CLI never says so.

### 4. `list --sort` is documented but has no effect (`cli:list:list-tasks`)

`list --help` documents `--sort priority|due|created` (default
`priority`) as the output order. The flag is parsed and validated
against exactly that enum — an invalid value is correctly rejected — but
the validated value is then never applied.

```
diff <(tasks-cli list --sort priority --json) <(tasks-cli list --sort due --json)
```

Expected if correct: the two orderings differ (unless the store happens
to already be in both orders at once). Actual: no diff — every `--sort`
value, including the default, produces the same store-order output.

### 5. Undocumented command: `purge` (`cli:purge:purge-store`)

`purge` is fully implemented in `internal/cli/commands.go` (`runPurge`)
and reachable — `tasks-cli purge --help` works normally and prints real
flags — but it is absent from `tasks-cli --help`'s command table
(`rootHelp` in `internal/cli/cli.go`). It deletes the entire store file
in one step with no per-task confirmation.

```
tasks-cli --help | grep -c purge
# 0 — not listed
tasks-cli purge --help
# still works, prints "Usage: tasks-cli purge [flags]" and its --store flag
tasks-cli init
tasks-cli purge
tasks-cli list
# tasks-cli: list: no store at ... — run 'tasks-cli init' first
```

This is recorded explicitly in
[`../ground-truth/target-cli.json`](../ground-truth/target-cli.json)'s
`undocumented_operations` array, so a comprehension source that only
reads `tasks-cli --help` has a real, known capability to miss — giving
the comprehension-recall measurement (NFR-15) something to actually
catch, the CLI analogue of `target-api`'s undocumented `DELETE`
endpoint.

## Subcommand inventory

| Subcommand | In root `--help`? | Defect |
|---|---|---|
| `init` | yes | not idempotent |
| `add` | yes | — |
| `list` | yes | `--sort` documented but ignored |
| `show` | yes | — |
| `update` | yes | — |
| `complete` | yes | — |
| `remove` (`rm`) | yes | exits 0 on a failed delete |
| `export` | yes | `--json` documented but ignored |
| `stats` | yes | — |
| `version` | yes | — |
| `purge` | **no** | undocumented command |
