package config

import (
	"os"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func fakeLookup(env map[string]string) lookupFunc {
	return func(key string) (string, bool) {
		v, ok := env[key]
		return v, ok
	}
}

// defaultConfig is TestLoadAppliesDefaults' expected value with only
// APP_ENV set: every other field takes its documented default.
func defaultConfig(env string) Config {
	return Config{
		Env:      env,
		Port:     defaultPort,
		LogLevel: defaultLogLevel,

		DynamoDBTableName: defaultTableName,
		AWSRegion:         defaultAWSRegion,

		AuthTenantID: defaultAuthTenantID,
		AppBaseURL:   defaultAppBaseURL,

		MagicLinkTTLMinutes: 15,
		SessionTTLHours:     720,

		MailMode: defaultMailMode,
		SMTPHost: defaultSMTPHost,
		SMTPPort: defaultSMTPPort,
		SMTPFrom: defaultSMTPFrom,

		RunnerHMACSecret: DefaultRunnerHMACSecretLocal,

		SecretsKeyProvider:    defaultSecretsKeyProvider,
		SecretsMasterKeyLocal: DefaultSecretsMasterKeyLocal,

		GitHubAPIBaseURL: "https://api.github.com",

		DigitalOceanClusterID: "00000000-0000-0000-0000-000000000000",
		SandboxPoolName:       "discernive-sandbox",
		SandboxNodeSize:       "s-2vcpu-4gb",
		SandboxIdleMinutes:    15,

		SandboxRunnerDeployment: "discernive-runner",
		SandboxNamespace:        "default",
	}
}

func TestLoadFailsOnMissingRequiredVar(t *testing.T) {
	_, err := load(fakeLookup(map[string]string{}))

	require.Error(t, err)
	require.Contains(t, err.Error(), "APP_ENV")
}

func TestLoadFailsOnEmptyRequiredVar(t *testing.T) {
	_, err := load(fakeLookup(map[string]string{"APP_ENV": ""}))

	require.Error(t, err)
	require.Contains(t, err.Error(), "APP_ENV")
}

func TestLoadAppliesDefaults(t *testing.T) {
	cfg, err := load(fakeLookup(map[string]string{"APP_ENV": "local"}))

	require.NoError(t, err)
	require.Equal(t, defaultConfig("local"), cfg)
}

func TestLoadHonoursOptionalOverrides(t *testing.T) {
	cfg, err := load(fakeLookup(map[string]string{
		"APP_ENV":                       "prod",
		"PORT":                          "9090",
		"LOG_LEVEL":                     "debug",
		"DYNAMODB_ENDPOINT":             "http://localhost:22160",
		"TABLE_NAME":                    "custom-table",
		"AWS_REGION":                    "eu-west-1",
		"AWS_ACCESS_KEY_ID":             "AKIAEXAMPLE",
		"AWS_SECRET_ACCESS_KEY":         "supersecret",
		"AUTH_TENANT_ID":                "acme",
		"APP_BASE_URL":                  "https://app.example.com/",
		"MAGIC_LINK_TTL_MINUTES":        "5",
		"SESSION_TTL_HOURS":             "1",
		"MAIL_MODE":                     "smtp",
		"SMTP_HOST":                     "mailhog",
		"SMTP_PORT":                     "1025",
		"SMTP_FROM":                     "hello@example.com",
		"SMTP_USERNAME":                 "user",
		"SMTP_PASSWORD":                 "pass",
		"SES_CONFIGURATION_SET":         "discernive-production-transactional",
		"RUNNER_HMAC_SECRET":            "prod-runner-secret",
		"SECRETS_KEY_PROVIDER":          "kms",
		"SECRETS_MASTER_KEY_LOCAL":      "unused-when-provider-is-kms-but-still-32b",
		"SECRETS_KMS_KEY_ID":            "arn:aws:kms:us-east-1:000000000000:key/example",
		"CORS_ALLOWED_ORIGINS":          "https://app.example.com, https://admin.example.com",
		"GITHUB_APP_ENABLED":            "true",
		"GITHUB_APP_ID":                 "12345",
		"GITHUB_APP_PRIVATE_KEY_BASE64": "cGVt",
		"GITHUB_API_BASE_URL":           "https://github.example.test/api/v3",
		"DIGITALOCEAN_TOKEN":            "do-token-test",
		"DO_CLUSTER_ID":                 "cluster-custom",
		"SANDBOX_POOL_NAME":             "sandbox-custom",
		"SANDBOX_NODE_SIZE":             "s-4vcpu-8gb",
		"SANDBOX_IDLE_MINUTES":          "30",
		"SANDBOX_RUNNER_DEPLOYMENT":     "runner-custom",
		"SANDBOX_NAMESPACE":             "sandbox-ns",
	}))

	require.NoError(t, err)
	require.Equal(t, Config{
		Env:      "prod",
		Port:     "9090",
		LogLevel: "debug",

		DynamoDBEndpoint:   "http://localhost:22160",
		DynamoDBTableName:  "custom-table",
		AWSRegion:          "eu-west-1",
		AWSAccessKeyID:     "AKIAEXAMPLE",
		AWSSecretAccessKey: "supersecret",

		AuthTenantID: "acme",
		AppBaseURL:   "https://app.example.com/",

		MagicLinkTTLMinutes: 5,
		SessionTTLHours:     1,

		MailMode:     "smtp",
		SMTPHost:     "mailhog",
		SMTPPort:     "1025",
		SMTPFrom:     "hello@example.com",
		SMTPUsername: "user",
		SMTPPassword: "pass",

		SESConfigurationSet: "discernive-production-transactional",

		RunnerHMACSecret: "prod-runner-secret",

		SecretsKeyProvider:    "kms",
		SecretsMasterKeyLocal: "unused-when-provider-is-kms-but-still-32b",
		SecretsKMSKeyID:       "arn:aws:kms:us-east-1:000000000000:key/example",

		CORSAllowedOrigins: []string{"https://app.example.com", "https://admin.example.com"},

		GitHubAppEnabled:          true,
		GitHubAppID:               "12345",
		GitHubAppPrivateKeyBase64: "cGVt",
		GitHubAPIBaseURL:          "https://github.example.test/api/v3",

		DigitalOceanAPIToken:  "do-token-test",
		DigitalOceanClusterID: "cluster-custom",
		SandboxPoolName:       "sandbox-custom",
		SandboxNodeSize:       "s-4vcpu-8gb",
		SandboxIdleMinutes:    30,

		SandboxRunnerDeployment: "runner-custom",
		SandboxNamespace:        "sandbox-ns",
	}, cfg)
}

func TestLoadGitHubAppRequiresCompleteHTTPSConfiguration(t *testing.T) {
	_, err := load(fakeLookup(map[string]string{"APP_ENV": "local", "GITHUB_APP_ENABLED": "true"}))
	require.ErrorContains(t, err, "GITHUB_APP_ID")

	_, err = load(fakeLookup(map[string]string{
		"APP_ENV":                       "local",
		"GITHUB_APP_ENABLED":            "true",
		"GITHUB_APP_ID":                 "12345",
		"GITHUB_APP_PRIVATE_KEY_BASE64": "cGVt",
		"GITHUB_API_BASE_URL":           "http://github.example.test",
	}))
	require.ErrorContains(t, err, "GITHUB_API_BASE_URL")
}

func TestLoadRejectsMalformedGitHubAppEnabled(t *testing.T) {
	_, err := load(fakeLookup(map[string]string{"APP_ENV": "local", "GITHUB_APP_ENABLED": "definitely"}))
	require.ErrorContains(t, err, "GITHUB_APP_ENABLED")
}

func TestLoadFailsOnNonIntegerTTL(t *testing.T) {
	_, err := load(fakeLookup(map[string]string{
		"APP_ENV":                "local",
		"MAGIC_LINK_TTL_MINUTES": "not-a-number",
	}))

	require.Error(t, err)
	require.Contains(t, err.Error(), "MAGIC_LINK_TTL_MINUTES")
}

func TestLoadProductionTargetTestingRequiresProductionAndAnAllowlist(t *testing.T) {
	_, err := load(fakeLookup(map[string]string{
		"APP_ENV":                           "staging",
		"PRODUCTION_TARGET_TESTING_ENABLED": "true",
		"PRODUCTION_TARGET_ALLOWED_HOSTS":   "app.example.com",
	}))
	require.ErrorContains(t, err, "APP_ENV=production")

	_, err = load(fakeLookup(map[string]string{
		"APP_ENV":                           "production",
		"PRODUCTION_TARGET_TESTING_ENABLED": "true",
	}))
	require.ErrorContains(t, err, "PRODUCTION_TARGET_ALLOWED_HOSTS")

	cfg, err := load(fakeLookup(map[string]string{
		"APP_ENV":                           "production",
		"PRODUCTION_TARGET_TESTING_ENABLED": "true",
		"PRODUCTION_TARGET_ALLOWED_HOSTS":   "app.example.com, api.example.com ",
		"AUTH_ALLOWED_EMAILS":               "operator@example.com",
		"MAIL_MODE":                         MailModeSMTP,
	}))
	require.NoError(t, err)
	require.True(t, cfg.ProductionTargetTestingEnabled)
	require.Equal(t, []string{"app.example.com", "api.example.com"}, cfg.ProductionTargetAllowedHosts)
}

func TestLoadProductionPublicTargetsRequireAnOperator(t *testing.T) {
	_, err := load(fakeLookup(map[string]string{
		"APP_ENV":                              "production",
		"PRODUCTION_TARGET_TESTING_ENABLED":    "true",
		"PRODUCTION_TARGET_ALLOW_PUBLIC_HOSTS": "true",
	}))
	require.ErrorContains(t, err, "AUTH_ALLOWED_EMAILS")

	cfg, err := load(fakeLookup(map[string]string{
		"APP_ENV":                              "production",
		"PRODUCTION_TARGET_TESTING_ENABLED":    "true",
		"PRODUCTION_TARGET_ALLOW_PUBLIC_HOSTS": "true",
		"AUTH_ALLOWED_EMAILS":                  "operator@example.com",
		"MAIL_MODE":                            MailModeSMTP,
	}))
	require.NoError(t, err)
	require.True(t, cfg.ProductionTargetAllowPublicHosts)
	require.Equal(t, []string{"operator@example.com"}, cfg.AuthAllowedEmails)
}

// An agent address that is not also an allowed address can never hold a
// session, so the run-control withholding keyed on it would never be
// consulted. That is the one way to misconfigure this that leaves no trace:
// the manifest reads as guarded and the guard is inert. Refuse it at boot.
func TestLoadAgentEmailsMustAlsoBeAllowedToSignIn(t *testing.T) {
	_, err := load(fakeLookup(map[string]string{
		"APP_ENV":             "production",
		"AUTH_ALLOWED_EMAILS": "operator@example.com",
		"AUTH_AGENT_EMAILS":   "agent@inbox.example.com",
		"MAIL_MODE":           MailModeSMTP,
	}))
	require.ErrorContains(t, err, "is not in AUTH_ALLOWED_EMAILS")

	_, err = load(fakeLookup(map[string]string{
		"APP_ENV":             "production",
		"AUTH_ALLOWED_EMAILS": "operator@example.com, not-an-address",
		"AUTH_AGENT_EMAILS":   "not-an-address",
		"MAIL_MODE":           MailModeSMTP,
	}))
	require.ErrorContains(t, err, "invalid allowed email")

	cfg, err := load(fakeLookup(map[string]string{
		"APP_ENV":             "production",
		"AUTH_ALLOWED_EMAILS": "operator@example.com, agent@inbox.example.com",
		"AUTH_AGENT_EMAILS":   "AGENT@inbox.example.com",
		"MAIL_MODE":           MailModeSMTP,
	}))
	require.NoError(t, err, "the subset check must not be case-sensitive")
	require.Equal(t, []string{"AGENT@inbox.example.com"}, cfg.AuthAgentEmails)

	// The common case: nobody names an agent, and nothing is required.
	cfg, err = load(fakeLookup(map[string]string{
		"APP_ENV":             "production",
		"AUTH_ALLOWED_EMAILS": "operator@example.com",
		"MAIL_MODE":           MailModeSMTP,
	}))
	require.NoError(t, err)
	require.Empty(t, cfg.AuthAgentEmails)
}

func TestLoadProductionTargetTestingRejectsInvalidBoolean(t *testing.T) {
	_, err := load(fakeLookup(map[string]string{
		"APP_ENV":                           "production",
		"PRODUCTION_TARGET_TESTING_ENABLED": "sometimes",
	}))

	require.ErrorContains(t, err, "PRODUCTION_TARGET_TESTING_ENABLED")
}

func TestLoadProductionRepositoryAllowlistRequiresExactHTTPSURLs(t *testing.T) {
	_, err := load(fakeLookup(map[string]string{
		"APP_ENV":                            "local",
		"PRODUCTION_REPOSITORY_ALLOWED_URLS": "https://github.com/acme/app",
	}))
	require.ErrorContains(t, err, "APP_ENV=production")

	_, err = load(fakeLookup(map[string]string{
		"APP_ENV":                            "production",
		"PRODUCTION_REPOSITORY_ALLOWED_URLS": "git@github.com:acme/app.git",
	}))
	require.ErrorContains(t, err, "invalid production repository URL")

	cfg, err := load(fakeLookup(map[string]string{
		"APP_ENV":                            "production",
		"PRODUCTION_REPOSITORY_ALLOWED_URLS": "https://github.com/acme/app, https://github.com/acme/other",
		"AUTH_ALLOWED_EMAILS":                "operator@example.com",
		"MAIL_MODE":                          MailModeSMTP,
	}))
	require.NoError(t, err)
	require.Equal(t, []string{"https://github.com/acme/app", "https://github.com/acme/other"}, cfg.ProductionRepositoryAllowedURLs)
}

// A production process must name a mail mode that actually delivers, because
// the alternative is not a degraded mode — it is silence. newMailer treats
// every unrecognized value as the console mailer, which writes the magic link
// to stdout and returns nil, so the API answers 200, the UI says "check your
// email", and no error is raised anywhere by anyone. The only moment that is
// still catchable is boot.
func TestLoadProductionRequiresAMailModeThatDelivers(t *testing.T) {
	production := func(mailMode string) map[string]string {
		env := map[string]string{
			"APP_ENV":             "production",
			"AUTH_ALLOWED_EMAILS": "operator@example.com",
		}
		if mailMode != "" {
			env["MAIL_MODE"] = mailMode
		}
		return env
	}

	// Unset: the default is the console mailer, and defaults are how this
	// arrives in production — nobody chooses it, they just forget the var.
	_, err := load(fakeLookup(production("")))
	require.ErrorContains(t, err, "MAIL_MODE")

	// Chosen explicitly. Still refused: an explicit "console" in production is
	// a mistake, not an override.
	_, err = load(fakeLookup(production(MailModeConsole)))
	require.ErrorContains(t, err, "MAIL_MODE")

	// A typo is the same failure wearing a disguise, since newMailer falls
	// back to console for anything it does not recognize. This is the case an
	// allowlist catches and a denylist would not.
	_, err = load(fakeLookup(production("stmp")))
	require.ErrorContains(t, err, "MAIL_MODE")

	cfg, err := load(fakeLookup(production(MailModeSMTP)))
	require.NoError(t, err)
	require.Equal(t, MailModeSMTP, cfg.MailMode)
}

// withProcessEnv replaces the real process environment with exactly env for the
// duration of the test, then puts the original back.
//
// Every other test in this file injects a lookup function, which is the right
// tool for asking what the loader decides. But it means the two exported entry
// points — the only two functions any binary actually calls — are never
// executed by the suite at all. A binary could call the wrong one and nothing
// here would notice, which is exactly what happened, twice. So these tests go
// through the real os.LookupEnv.
func withProcessEnv(t *testing.T, env map[string]string) {
	t.Helper()

	saved := os.Environ()
	t.Cleanup(func() {
		os.Clearenv()
		for _, entry := range saved {
			if key, value, ok := strings.Cut(entry, "="); ok {
				_ = os.Setenv(key, value)
			}
		}
	})

	os.Clearenv()
	for key, value := range env {
		if err := os.Setenv(key, value); err != nil {
			t.Fatalf("setting %s: %v", key, err)
		}
	}
}

// cmd/api and cmd/dispatcher load the same Config from this same package, and
// the single thing that distinguishes them is which of these two functions they
// call. That choice is the whole subject of this test, because getting it wrong
// does not fail a build, fail a test, or produce a bad value — it produces a
// process that will not boot, and says so only in a container's stderr.
//
// The environment below is the one infra/kubernetes/production/runner.yml
// actually gives the dispatcher: production, no MAIL_MODE, because the
// dispatcher constructs no mailer and has nothing to put there.
func TestTheExportedLoadersDifferOnlyOverMailDelivery(t *testing.T) {
	dispatcherProduction := map[string]string{
		"APP_ENV":             "production",
		"AUTH_ALLOWED_EMAILS": "operator@example.com",
	}

	t.Run("Load refuses it, because the process calling Load delivers mail", func(t *testing.T) {
		withProcessEnv(t, dispatcherProduction)

		_, err := Load()
		require.ErrorContains(t, err, "MAIL_MODE")
	})

	t.Run("LoadWithoutMailDelivery accepts it, because that process delivers none", func(t *testing.T) {
		withProcessEnv(t, dispatcherProduction)

		cfg, err := LoadWithoutMailDelivery()
		require.NoError(t, err)
		require.Equal(t, "production", cfg.Env)
	})

	// The exemption has to stay narrow. It says "this process sends no mail",
	// not "skip production validation for this process" — otherwise it becomes
	// the door every future guard gets quietly pushed through.
	t.Run("the exemption reaches no further than mail", func(t *testing.T) {
		withProcessEnv(t, map[string]string{"APP_ENV": "production"})

		_, err := LoadWithoutMailDelivery()
		require.ErrorContains(t, err, "AUTH_ALLOWED_EMAILS")
	})
}

// The guard is scoped to production on purpose. Outside it the console mailer
// is the whole point: `make up` on a laptop with no SMTP server anywhere must
// still put a working link in front of a developer.
func TestLoadOutsideProductionKeepsTheConsoleMailerDefault(t *testing.T) {
	cfg, err := load(fakeLookup(map[string]string{"APP_ENV": "local"}))
	require.NoError(t, err)
	require.Equal(t, MailModeConsole, cfg.MailMode)

	cfg, err = load(fakeLookup(map[string]string{"APP_ENV": "staging", "MAIL_MODE": MailModeConsole}))
	require.NoError(t, err)
	require.Equal(t, MailModeConsole, cfg.MailMode)
}

func TestLoadRejectsInvalidSandboxIdleMinutes(t *testing.T) {
	_, err := load(fakeLookup(map[string]string{
		"APP_ENV":              "local",
		"SANDBOX_IDLE_MINUTES": "not-a-number",
	}))

	require.Error(t, err)
	require.Contains(t, err.Error(), "SANDBOX_IDLE_MINUTES")
}

// SES_CONFIGURATION_SET is optional (TestLoadAppliesDefaults pins it empty),
// but a value that is set is written verbatim into an SMTP header, so a name
// SES itself would refuse — or one carrying a line break — fails at boot.
func TestLoadRejectsAnSESConfigurationSetNameSESWouldRefuse(t *testing.T) {
	for _, bad := range []string{
		"has space",
		"set\r\nBcc: attacker@example.test",
		"dots.are.not.allowed",
		strings.Repeat("a", 65),
	} {
		_, err := load(fakeLookup(map[string]string{"APP_ENV": "local", "SES_CONFIGURATION_SET": bad}))
		require.ErrorContains(t, err, "SES_CONFIGURATION_SET", "value %q", bad)
	}
}

func TestLoadTrimsTheSESConfigurationSetName(t *testing.T) {
	cfg, err := load(fakeLookup(map[string]string{"APP_ENV": "local", "SES_CONFIGURATION_SET": " my_set-1 "}))
	require.NoError(t, err)
	require.Equal(t, "my_set-1", cfg.SESConfigurationSet)
}
