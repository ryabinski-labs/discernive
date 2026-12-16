package safety

import (
	"context"
	"fmt"
	"regexp"
	"sort"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/redact"
)

// dbConnectionStringPattern matches a postgres/mysql/mongodb connection
// string by its URI scheme, with or without a "jdbc:" prefix:
// postgres://, postgresql://, mysql://, mongodb://, mongodb+srv://,
// jdbc:postgresql://, jdbc:mysql://, ...
var dbConnectionStringPattern = regexp.MustCompile(
	`(?i)\b(?:jdbc:)?(postgres(?:ql)?|mysql|mongodb(?:\+srv)?)://\S+`,
)

// CheckProjectConfig refuses any postgres/mysql/mongodb connection string
// found anywhere in config, at any nesting depth. Unlike CheckHostname,
// there is no dev-allowlist exception here: a project's config should
// never carry a database credential at all — the sandbox is handed the
// sample target's own connection details, not a customer database, so any
// connection string found here is by definition out of place (PRD §10.4).
//
// config is typically the decoded JSON body of a project's configuration
// (map[string]any, possibly nested with []any/map[string]any/string
// values), but any combination of map[string]any, map[string]string,
// []any, []string, and string is walked.
//
// A match returns an error wrapping apperr.ErrProductionDatabaseCredentials
// naming the config path the match was found at (e.g.
// "env.DATABASE_URL"). The connection string itself is redacted
// (internal/redact) before it is embedded in the error, so a real
// credential never ends up in an error message, log line, or API
// response body.
func CheckProjectConfig(ctx context.Context, config any) error {
	match, path, found := scanForConnectionString(config, "")
	if !found {
		return nil
	}

	safe := redact.Redact(ctx, match, nil)
	msg := fmt.Sprintf(
		"project config contains a database connection string at %q (%s); "+
			"remove it — project config must never carry database credentials, "+
			"the sandbox is given the sample target's own connection details",
		path, safe,
	)
	// WithMessage so internal/routes shows this text rather than the class
	// default: the path is what makes the refusal actionable, and it is
	// already redacted (`safe`, above) precisely so it can be shown.
	return apperr.WithDetails(
		apperr.WithMessage(fmt.Errorf("%w: %s", apperr.ErrProductionDatabaseCredentials, msg), msg),
		map[string]any{"path": path, "match": safe},
	)
}

// scanForConnectionString walks v depth-first looking for the first string
// value matching dbConnectionStringPattern, returning the matched
// substring and a dotted/indexed path to where it was found (e.g.
// "env.DATABASE_URL", "services[1].dsn"). Map keys are visited in sorted
// order so the result is deterministic.
func scanForConnectionString(v any, path string) (match, matchPath string, found bool) {
	switch val := v.(type) {
	case string:
		if m := dbConnectionStringPattern.FindString(val); m != "" {
			return m, path, true
		}
	case map[string]any:
		for _, k := range sortedKeys(val) {
			if m, p, ok := scanForConnectionString(val[k], joinPath(path, k)); ok {
				return m, p, true
			}
		}
	case map[string]string:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if m := dbConnectionStringPattern.FindString(val[k]); m != "" {
				return m, joinPath(path, k), true
			}
		}
	case []any:
		for i, item := range val {
			if m, p, ok := scanForConnectionString(item, indexPath(path, i)); ok {
				return m, p, true
			}
		}
	case []string:
		for i, item := range val {
			if m := dbConnectionStringPattern.FindString(item); m != "" {
				return m, indexPath(path, i), true
			}
		}
	}
	return "", "", false
}

func sortedKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func joinPath(base, key string) string {
	if base == "" {
		return key
	}
	return base + "." + key
}

func indexPath(base string, i int) string {
	return fmt.Sprintf("%s[%d]", base, i)
}
