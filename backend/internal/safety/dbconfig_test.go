package safety_test

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/safety"
)

// TestCheckProjectConfig covers AC3: a database connection string anywhere
// in project config — top level, nested, in an array, with any of the
// three schemes — returns apperr.ErrProductionDatabaseCredentials, and a
// config with none is accepted.
func TestCheckProjectConfig(t *testing.T) {
	cases := []struct {
		name       string
		config     any
		wantReject bool
		wantPath   string
	}{
		{
			name:       "postgres at top level",
			config:     map[string]any{"database_url": "postgres://admin:hunter2@db.acme.com:5432/prod"},
			wantReject: true,
			wantPath:   "database_url",
		},
		{
			name:       "postgresql scheme variant",
			config:     map[string]any{"database_url": "postgresql://admin:hunter2@db.acme.com:5432/prod"},
			wantReject: true,
			wantPath:   "database_url",
		},
		{
			name:       "mysql nested under env",
			config:     map[string]any{"env": map[string]any{"MYSQL_DSN": "mysql://root:hunter2@10.0.0.5:3306/app"}},
			wantReject: true,
			wantPath:   "env.MYSQL_DSN",
		},
		{
			name:       "mongodb with +srv",
			config:     map[string]any{"env": map[string]any{"MONGO_URL": "mongodb+srv://" + "user:pw@" + "cluster0.mongodb.net/app"}},
			wantReject: true,
			wantPath:   "env.MONGO_URL",
		},
		{
			name: "connection string inside an array",
			config: map[string]any{
				"services": []any{
					map[string]any{"name": "web", "url": "https://target-web:7101"},
					map[string]any{"name": "db", "url": "mongodb://user:pw@dbhost/app"},
				},
			},
			wantReject: true,
			wantPath:   "services[1].url",
		},
		{
			name:       "jdbc-prefixed connection string",
			config:     map[string]any{"jdbc_url": "jdbc:postgresql://db.acme.com:5432/app"},
			wantReject: true,
			wantPath:   "jdbc_url",
		},
		{
			name:       "string value inside map[string]string",
			config:     map[string]string{"DATABASE_URL": "postgres://admin:hunter2@db.acme.com/prod"},
			wantReject: true,
			wantPath:   "DATABASE_URL",
		},
		{
			name:       "no connection string, ordinary config accepted",
			config:     map[string]any{"base_url": "http://target-web:7101", "seed_command": "npm run seed", "env": map[string]any{"NODE_ENV": "test"}},
			wantReject: false,
		},
		{
			name:       "a URL that happens to mention 'postgres' as a path segment is not a connection string",
			config:     map[string]any{"docs_url": "https://wiki.internal/postgres-runbook"},
			wantReject: false,
		},
		{
			name:       "empty config accepted",
			config:     map[string]any{},
			wantReject: false,
		},
	}

	require.GreaterOrEqual(t, len(cases), 8)

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := safety.CheckProjectConfig(context.Background(), tc.config)

			if !tc.wantReject {
				require.NoError(t, err)
				return
			}

			require.Error(t, err)
			require.ErrorIs(t, err, apperr.ErrProductionDatabaseCredentials)
			if tc.wantPath != "" {
				require.Contains(t, err.Error(), tc.wantPath)
			}
		})
	}
}

// TestCheckProjectConfigRedactsCredentialsFromError proves the matched
// connection string's userinfo credentials never end up verbatim in the
// error (invariant 8: secrets are redacted before they're persisted —
// logs, transcripts, evidence, reports — and an error message that gets
// logged is no exception).
func TestCheckProjectConfigRedactsCredentialsFromError(t *testing.T) {
	cfg := map[string]any{"database_url": "postgres://admin:s3cr3t-password@db.acme.com:5432/prod"}

	err := safety.CheckProjectConfig(context.Background(), cfg)

	require.Error(t, err)
	require.NotContains(t, err.Error(), "s3cr3t-password")

	var d interface{ Details() map[string]any }
	require.ErrorAs(t, err, &d)
	require.NotContains(t, d.Details()["match"], "s3cr3t-password")
}

func TestCheckProjectConfigAcceptsNilConfig(t *testing.T) {
	require.NoError(t, safety.CheckProjectConfig(context.Background(), nil))
}
