package cli

import "strings"

// boolFlags lists every boolean flag used anywhere in tasks-cli, so
// extractPositional knows not to swallow the token that follows one as
// that flag's value.
var boolFlags = map[string]bool{
	"json":  true,
	"force": true,
	"h":     true,
	"help":  true,
}

// extractPositional pulls the first bare (non-flag) token out of args and
// returns it alongside the remaining tokens in their original relative
// order, ready for flag.FlagSet.Parse. This lets every subcommand accept
// its positional <id> in any position relative to its flags, e.g. both
// `tasks-cli show t1 --json` and `tasks-cli show --json t1`.
func extractPositional(args []string) (positional string, rest []string) {
	rest = make([]string, 0, len(args))
	skipNext := false
	found := false
	for i, a := range args {
		if skipNext {
			skipNext = false
			rest = append(rest, a)
			continue
		}
		if strings.HasPrefix(a, "-") {
			rest = append(rest, a)
			name := strings.TrimLeft(a, "-")
			if eq := strings.IndexByte(name, '='); eq == -1 && !boolFlags[name] && i+1 < len(args) {
				skipNext = true
			}
			continue
		}
		if !found {
			positional = a
			found = true
			continue
		}
		rest = append(rest, a)
	}
	return positional, rest
}
