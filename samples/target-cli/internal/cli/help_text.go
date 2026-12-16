package cli

const initHelp = `Usage: tasks-cli init [flags]

Initialize the task store with the default seed tasks. Safe to run
multiple times: if a store already exists at the target path, it is left
untouched unless --force is given.

Flags:
  --store string   Path to the task store file (default "tasks.json", or
                   $TASKS_CLI_STORE if set)
  --force          Overwrite an existing store with fresh seed data
`

const addHelp = `Usage: tasks-cli add --title <title> [flags]

Add a new task to the store.

Flags:
  --title string     Task title (required)
  --priority string  Priority: low, medium, or high (default "medium")
  --due string        Due date, YYYY-MM-DD (optional)
  --store string      Path to the task store file
  --json              Print the created task as JSON instead of a one-line summary
`

const listHelp = `Usage: tasks-cli list [flags]

List tasks in the store.

Flags:
  --status string  Filter by status: open, done, or all (default "all")
  --sort string    Sort order: priority, due, or created (default "priority")
  --store string   Path to the task store file
  --json           Print tasks as a JSON array instead of a table
`

const showHelp = `Usage: tasks-cli show <id> [flags]

Show a single task by id.

Flags:
  --store string   Path to the task store file
  --json           Print the task as JSON instead of a multi-line summary
`

const updateHelp = `Usage: tasks-cli update <id> [flags]

Update one or more fields of an existing task. At least one of --title,
--priority, --due, or --status is required.

Flags:
  --title string     New title
  --priority string  New priority: low, medium, or high
  --due string        New due date, YYYY-MM-DD (pass an empty string to clear)
  --status string      New status: open or done
  --store string        Path to the task store file
  --json                Print the updated task as JSON instead of a one-line summary
`

const completeHelp = `Usage: tasks-cli complete <id> [flags]

Mark a task done. Marking an already-done task done again succeeds
without error.

Flags:
  --store string   Path to the task store file
  --json           Print the updated task as JSON instead of a one-line summary
`

const removeHelp = `Usage: tasks-cli remove <id> [flags]

Aliases: rm

Delete a task by id.

Flags:
  --store string   Path to the task store file
  --json           Print a JSON confirmation instead of a one-line message
`

const exportHelp = `Usage: tasks-cli export [flags]

Export all tasks as CSV.

Flags:
  --store string   Path to the task store file
  --json           Export as a JSON array instead of CSV
  --out string     Write to this file instead of stdout
`

const statsHelp = `Usage: tasks-cli stats [flags]

Print summary counts: total, open, done, and overdue (open tasks whose
due date has passed).

Flags:
  --store string   Path to the task store file
  --json           Print counts as a JSON object instead of a table
`

const versionHelp = `Usage: tasks-cli version

Print the tasks-cli version and exit.
`

const purgeHelp = `Usage: tasks-cli purge [flags]

Permanently delete the task store file. Unlike 'remove', this drops every
task at once with no per-task confirmation. Safe to run when no store
exists — it is treated as already purged.

Flags:
  --store string   Path to the task store file
`
