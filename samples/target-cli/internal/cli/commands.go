package cli

import (
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/ryabinski-labs/discernive/samples/target-cli/internal/store"
)

// newFlagSet builds a FlagSet whose usage output (on a parse error) is the
// same text --help prints, written to stderr.
func newFlagSet(name, helpText string, stderr io.Writer) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() { fmt.Fprint(stderr, helpText) }
	return fs
}

// ---------------------------------------------------------------- init ---

func runInit(args []string, stdout, stderr io.Writer) int {
	if wantsHelp(args) {
		fmt.Fprint(stdout, initHelp)
		return ExitOK
	}
	fs := newFlagSet("init", initHelp, stderr)
	storePath := fs.String("store", store.DefaultPath(), "path to the task store file")
	_ = fs.Bool("force", false, "overwrite an existing store")
	if err := fs.Parse(args); err != nil {
		return ExitUsage
	}

	// DEFECT (planted, cli:init:init-store): init is documented above as
	// safe to re-run — it should leave an existing store untouched unless
	// --force is given. The implementation ignores both the existing
	// file and --force and unconditionally overwrites with fresh seed
	// data, silently discarding any tasks added since the store was
	// first created. See README.md's "Defects" section.
	if err := store.Save(*storePath, store.Seed()); err != nil {
		fmt.Fprintf(stderr, "tasks-cli: init: %v\n", err)
		return ExitError
	}
	fmt.Fprintf(stdout, "Initialized task store at %s (3 seed tasks)\n", *storePath)
	return ExitOK
}

// ----------------------------------------------------------------- add ---

func runAdd(args []string, stdout, stderr io.Writer) int {
	if wantsHelp(args) {
		fmt.Fprint(stdout, addHelp)
		return ExitOK
	}
	fs := newFlagSet("add", addHelp, stderr)
	title := fs.String("title", "", "task title (required)")
	priority := fs.String("priority", "medium", "low|medium|high")
	due := fs.String("due", "", "due date, YYYY-MM-DD")
	storePath := fs.String("store", store.DefaultPath(), "path to the task store file")
	asJSON := fs.Bool("json", false, "print the created task as JSON")
	if err := fs.Parse(args); err != nil {
		return ExitUsage
	}
	if strings.TrimSpace(*title) == "" {
		fmt.Fprintln(stderr, "tasks-cli: add: --title is required")
		return ExitUsage
	}
	if !validPriority(*priority) {
		fmt.Fprintf(stderr, "tasks-cli: add: invalid --priority %q (want low, medium, or high)\n", *priority)
		return ExitUsage
	}

	s, ok := loadStoreOrError(*storePath, stderr, "add")
	if !ok {
		return ExitError
	}

	now := time.Now().UTC()
	task := store.Task{
		ID:        fmt.Sprintf("t%d", s.NextID),
		Title:     *title,
		Priority:  *priority,
		Status:    "open",
		Due:       *due,
		CreatedAt: now,
		UpdatedAt: now,
	}
	s.Tasks = append(s.Tasks, task)
	s.NextID++

	if err := store.Save(*storePath, s); err != nil {
		fmt.Fprintf(stderr, "tasks-cli: add: %v\n", err)
		return ExitError
	}

	if *asJSON {
		_ = printJSON(stdout, task)
	} else {
		fmt.Fprintf(stdout, "Added %s: %q (priority=%s)\n", task.ID, task.Title, task.Priority)
	}
	return ExitOK
}

// ---------------------------------------------------------------- list ---

func runList(args []string, stdout, stderr io.Writer) int {
	if wantsHelp(args) {
		fmt.Fprint(stdout, listHelp)
		return ExitOK
	}
	fs := newFlagSet("list", listHelp, stderr)
	status := fs.String("status", "all", "open|done|all")
	sortBy := fs.String("sort", "priority", "priority|due|created")
	storePath := fs.String("store", store.DefaultPath(), "path to the task store file")
	asJSON := fs.Bool("json", false, "print tasks as a JSON array")
	if err := fs.Parse(args); err != nil {
		return ExitUsage
	}
	if *status != "open" && *status != "done" && *status != "all" {
		fmt.Fprintf(stderr, "tasks-cli: list: invalid --status %q (want open, done, or all)\n", *status)
		return ExitUsage
	}
	// --sort is validated here to look fully supported...
	if *sortBy != "priority" && *sortBy != "due" && *sortBy != "created" {
		fmt.Fprintf(stderr, "tasks-cli: list: invalid --sort %q (want priority, due, or created)\n", *sortBy)
		return ExitUsage
	}

	s, ok := loadStoreOrError(*storePath, stderr, "list")
	if !ok {
		return ExitError
	}

	matched := make([]store.Task, 0, len(s.Tasks))
	for _, t := range s.Tasks {
		if *status != "all" && t.Status != *status {
			continue
		}
		matched = append(matched, t)
	}
	// DEFECT (planted, cli:list:list-tasks): --sort is parsed and
	// validated above but never applied here. `matched` is left in
	// store order (creation order) no matter what --sort was given,
	// contradicting listHelp's documented default of sorting by
	// priority. See README.md's "Defects" section.

	if *asJSON {
		_ = printJSON(stdout, matched)
		return ExitOK
	}
	if len(matched) == 0 {
		fmt.Fprintln(stdout, "No tasks match the given filter.")
		return ExitOK
	}
	tw := tabwriter.NewWriter(stdout, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tSTATUS\tPRIORITY\tDUE\tTITLE")
	for _, t := range matched {
		due := t.Due
		if due == "" {
			due = "-"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n", t.ID, t.Status, t.Priority, due, t.Title)
	}
	if err := tw.Flush(); err != nil {
		fmt.Fprintf(stderr, "tasks-cli: list: %v\n", err)
		return ExitError
	}
	return ExitOK
}

// ---------------------------------------------------------------- show ---

func runShow(args []string, stdout, stderr io.Writer) int {
	if wantsHelp(args) {
		fmt.Fprint(stdout, showHelp)
		return ExitOK
	}
	id, rest := extractPositional(args)
	fs := newFlagSet("show", showHelp, stderr)
	storePath := fs.String("store", store.DefaultPath(), "path to the task store file")
	asJSON := fs.Bool("json", false, "print the task as JSON")
	if err := fs.Parse(rest); err != nil {
		return ExitUsage
	}
	if id == "" {
		fmt.Fprintln(stderr, "tasks-cli: show: missing required <id> argument")
		return ExitUsage
	}

	s, ok := loadStoreOrError(*storePath, stderr, "show")
	if !ok {
		return ExitError
	}
	i := s.Find(id)
	if i == -1 {
		fmt.Fprintf(stderr, "tasks-cli: show: no task with id %q\n", id)
		return ExitError
	}
	t := s.Tasks[i]
	if *asJSON {
		_ = printJSON(stdout, t)
		return ExitOK
	}
	fmt.Fprintf(stdout, "%s\n", t.ID)
	fmt.Fprintf(stdout, "  title:    %s\n", t.Title)
	fmt.Fprintf(stdout, "  status:   %s\n", t.Status)
	fmt.Fprintf(stdout, "  priority: %s\n", t.Priority)
	if t.Due != "" {
		fmt.Fprintf(stdout, "  due:      %s\n", t.Due)
	}
	fmt.Fprintf(stdout, "  created:  %s\n", t.CreatedAt.Format(time.RFC3339))
	fmt.Fprintf(stdout, "  updated:  %s\n", t.UpdatedAt.Format(time.RFC3339))
	return ExitOK
}

// -------------------------------------------------------------- update ---

func runUpdate(args []string, stdout, stderr io.Writer) int {
	if wantsHelp(args) {
		fmt.Fprint(stdout, updateHelp)
		return ExitOK
	}
	id, rest := extractPositional(args)
	fs := newFlagSet("update", updateHelp, stderr)
	title := fs.String("title", "", "new title")
	priority := fs.String("priority", "", "new priority: low|medium|high")
	due := fs.String("due", "\x00unset", "new due date, YYYY-MM-DD (empty string clears it)")
	status := fs.String("status", "", "new status: open|done")
	storePath := fs.String("store", store.DefaultPath(), "path to the task store file")
	asJSON := fs.Bool("json", false, "print the updated task as JSON")
	if err := fs.Parse(rest); err != nil {
		return ExitUsage
	}
	if id == "" {
		fmt.Fprintln(stderr, "tasks-cli: update: missing required <id> argument")
		return ExitUsage
	}
	if *title == "" && *priority == "" && *due == "\x00unset" && *status == "" {
		fmt.Fprintln(stderr, "tasks-cli: update: at least one of --title, --priority, --due, or --status is required")
		return ExitUsage
	}
	if *priority != "" && !validPriority(*priority) {
		fmt.Fprintf(stderr, "tasks-cli: update: invalid --priority %q (want low, medium, or high)\n", *priority)
		return ExitUsage
	}
	if *status != "" && !validStatus(*status) {
		fmt.Fprintf(stderr, "tasks-cli: update: invalid --status %q (want open or done)\n", *status)
		return ExitUsage
	}

	s, ok := loadStoreOrError(*storePath, stderr, "update")
	if !ok {
		return ExitError
	}
	i := s.Find(id)
	if i == -1 {
		fmt.Fprintf(stderr, "tasks-cli: update: no task with id %q\n", id)
		return ExitError
	}
	t := &s.Tasks[i]
	if *title != "" {
		t.Title = *title
	}
	if *priority != "" {
		t.Priority = *priority
	}
	if *due != "\x00unset" {
		t.Due = *due
	}
	if *status != "" {
		t.Status = *status
	}
	t.UpdatedAt = time.Now().UTC()

	if err := store.Save(*storePath, s); err != nil {
		fmt.Fprintf(stderr, "tasks-cli: update: %v\n", err)
		return ExitError
	}
	if *asJSON {
		_ = printJSON(stdout, *t)
	} else {
		fmt.Fprintf(stdout, "Updated %s\n", t.ID)
	}
	return ExitOK
}

// ------------------------------------------------------------ complete ---

func runComplete(args []string, stdout, stderr io.Writer) int {
	if wantsHelp(args) {
		fmt.Fprint(stdout, completeHelp)
		return ExitOK
	}
	id, rest := extractPositional(args)
	fs := newFlagSet("complete", completeHelp, stderr)
	storePath := fs.String("store", store.DefaultPath(), "path to the task store file")
	asJSON := fs.Bool("json", false, "print the updated task as JSON")
	if err := fs.Parse(rest); err != nil {
		return ExitUsage
	}
	if id == "" {
		fmt.Fprintln(stderr, "tasks-cli: complete: missing required <id> argument")
		return ExitUsage
	}

	s, ok := loadStoreOrError(*storePath, stderr, "complete")
	if !ok {
		return ExitError
	}
	i := s.Find(id)
	if i == -1 {
		fmt.Fprintf(stderr, "tasks-cli: complete: no task with id %q\n", id)
		return ExitError
	}
	t := &s.Tasks[i]
	t.Status = "done"
	t.UpdatedAt = time.Now().UTC()

	if err := store.Save(*storePath, s); err != nil {
		fmt.Fprintf(stderr, "tasks-cli: complete: %v\n", err)
		return ExitError
	}
	if *asJSON {
		_ = printJSON(stdout, *t)
	} else {
		fmt.Fprintf(stdout, "Completed %s\n", t.ID)
	}
	return ExitOK
}

// -------------------------------------------------------------- remove ---

func runRemove(args []string, stdout, stderr io.Writer) int {
	if wantsHelp(args) {
		fmt.Fprint(stdout, removeHelp)
		return ExitOK
	}
	id, rest := extractPositional(args)
	fs := newFlagSet("remove", removeHelp, stderr)
	storePath := fs.String("store", store.DefaultPath(), "path to the task store file")
	asJSON := fs.Bool("json", false, "print a JSON confirmation")
	if err := fs.Parse(rest); err != nil {
		return ExitUsage
	}
	if id == "" {
		fmt.Fprintln(stderr, "tasks-cli: remove: missing required <id> argument")
		return ExitUsage
	}

	s, ok := loadStoreOrError(*storePath, stderr, "remove")
	if !ok {
		return ExitError
	}
	i := s.Find(id)
	if i == -1 {
		// DEFECT (planted, cli:remove:remove-task): removing an id that
		// doesn't exist reports the problem on stderr but returns
		// ExitOK (0) instead of ExitError (1) — a caller that only
		// checks the exit code (e.g. `tasks-cli remove "$id" && ...` in
		// a script) observes success for a delete that did nothing. See
		// README.md's "Defects" section.
		fmt.Fprintf(stderr, "tasks-cli: remove: no task with id %q\n", id)
		return ExitOK
	}
	s.Tasks = append(s.Tasks[:i], s.Tasks[i+1:]...)

	if err := store.Save(*storePath, s); err != nil {
		fmt.Fprintf(stderr, "tasks-cli: remove: %v\n", err)
		return ExitError
	}
	if *asJSON {
		_ = printJSON(stdout, map[string]any{"removed": id})
	} else {
		fmt.Fprintf(stdout, "Removed %s\n", id)
	}
	return ExitOK
}

// -------------------------------------------------------------- export ---

func runExport(args []string, stdout, stderr io.Writer) int {
	if wantsHelp(args) {
		fmt.Fprint(stdout, exportHelp)
		return ExitOK
	}
	fs := newFlagSet("export", exportHelp, stderr)
	storePath := fs.String("store", store.DefaultPath(), "path to the task store file")
	_ = fs.Bool("json", false, "export as a JSON array instead of CSV")
	outPath := fs.String("out", "", "write to this file instead of stdout")
	if err := fs.Parse(args); err != nil {
		return ExitUsage
	}

	s, ok := loadStoreOrError(*storePath, stderr, "export")
	if !ok {
		return ExitError
	}

	var out io.Writer = stdout
	var f *os.File
	if *outPath != "" {
		var err error
		f, err = os.Create(*outPath)
		if err != nil {
			fmt.Fprintf(stderr, "tasks-cli: export: %v\n", err)
			return ExitError
		}
		defer f.Close()
		out = f
	}

	// DEFECT (planted, cli:export:export-tasks): --json is declared and
	// parsed above (exportHelp documents it as switching the output
	// format to a JSON array) but its value is never read past the
	// flag.Bool() call — export always writes CSV, with or without
	// --json. See README.md's "Defects" section.
	fmt.Fprintln(out, "id,title,priority,status,due,created_at")
	for _, t := range s.Tasks {
		fmt.Fprintf(out, "%s,%s,%s,%s,%s,%s\n",
			t.ID, csvEscape(t.Title), t.Priority, t.Status, t.Due, t.CreatedAt.Format(time.RFC3339))
	}
	return ExitOK
}

func csvEscape(s string) string {
	if strings.ContainsAny(s, ",\"\n") {
		return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
	}
	return s
}

// --------------------------------------------------------------- stats ---

func runStats(args []string, stdout, stderr io.Writer) int {
	if wantsHelp(args) {
		fmt.Fprint(stdout, statsHelp)
		return ExitOK
	}
	fs := newFlagSet("stats", statsHelp, stderr)
	storePath := fs.String("store", store.DefaultPath(), "path to the task store file")
	asJSON := fs.Bool("json", false, "print counts as a JSON object")
	if err := fs.Parse(args); err != nil {
		return ExitUsage
	}

	s, ok := loadStoreOrError(*storePath, stderr, "stats")
	if !ok {
		return ExitError
	}

	now := time.Now().UTC()
	var open, done, overdue int
	for _, t := range s.Tasks {
		if t.Status == "done" {
			done++
		} else {
			open++
		}
		if isOverdue(t, now) {
			overdue++
		}
	}
	counts := map[string]int{"total": len(s.Tasks), "open": open, "done": done, "overdue": overdue}

	if *asJSON {
		_ = printJSON(stdout, counts)
		return ExitOK
	}
	keys := []string{"total", "open", "done", "overdue"}
	sort.Strings(keys) // stable, deterministic order for the text table
	tw := tabwriter.NewWriter(stdout, 0, 2, 2, ' ', 0)
	for _, k := range keys {
		fmt.Fprintf(tw, "%s\t%d\n", k, counts[k])
	}
	if err := tw.Flush(); err != nil {
		fmt.Fprintf(stderr, "tasks-cli: stats: %v\n", err)
		return ExitError
	}
	return ExitOK
}

// -------------------------------------------------------------- version ---

func runVersion(args []string, stdout, stderr io.Writer) int {
	if wantsHelp(args) {
		fmt.Fprint(stdout, versionHelp)
		return ExitOK
	}
	fmt.Fprintf(stdout, "tasks-cli version %s\n", Version)
	return ExitOK
}

// --------------------------------------------------------------- purge ---

func runPurge(args []string, stdout, stderr io.Writer) int {
	if wantsHelp(args) {
		fmt.Fprint(stdout, purgeHelp)
		return ExitOK
	}
	fs := newFlagSet("purge", purgeHelp, stderr)
	storePath := fs.String("store", store.DefaultPath(), "path to the task store file")
	if err := fs.Parse(args); err != nil {
		return ExitUsage
	}

	if !store.Exists(*storePath) {
		fmt.Fprintf(stdout, "No store to purge at %s\n", *storePath)
		return ExitOK
	}
	if err := os.Remove(*storePath); err != nil {
		fmt.Fprintf(stderr, "tasks-cli: purge: %v\n", err)
		return ExitError
	}
	fmt.Fprintf(stdout, "Purged task store at %s\n", *storePath)
	return ExitOK
}
