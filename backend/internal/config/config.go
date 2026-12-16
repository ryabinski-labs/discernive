// Package config loads the control plane's environment-driven configuration.
// A missing required variable fails startup immediately, naming the variable
// — it is never silently defaulted or discovered later as a nil pointer
// panic deep in a handler.
package config

import (
	"fmt"
	"net/mail"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
)

const (
	defaultPort     = "8080"
	defaultLogLevel = "info"

	// defaultTableName matches db.DefaultTableName — config does not import
	// internal/db (nothing else here needs to), so the literal is
	// duplicated rather than shared; scripts/create-tables.sh's own
	// default is the same string, and all three must be kept in sync.
	defaultTableName = "testing-platform"
	defaultAWSRegion = "us-east-1"

	// defaultAuthTenantID is the single tenant every user this process
	// creates or authenticates belongs to — see docs/PRD.md M1 ("single
	// tenant") and docs/adr/0004-auth-token-session-keys.md.
	defaultAuthTenantID = "default"
	// defaultAppBaseURL is the origin magic-link URLs are built against —
	// this MUST be the frontend's origin (a human clicks this link in a
	// browser and needs the Vue app, not the JSON API), never the
	// backend's. 21588 matches docker-compose.yml's frontend service port
	// mapping for this task's assigned host range. Do not point this at
	// BACKEND_PORT (21587) — see internal/routes/auth.go's
	// handleVerifyMagicLink for how a browser navigation to the backend's
	// GET /auth/verify still recovers by 302ing here.
	defaultAppBaseURL = "http://localhost:21588"

	defaultMagicLinkTTLMinutes = "15"
	defaultSessionTTLHours     = "720"

	// MailModeConsole and MailModeSMTP are the values MAIL_MODE selects
	// between, named here rather than spelled as literals at each site
	// because two of those sites have to agree or the guard below is
	// worthless: cmd/api's newMailer decides whether mail is really sent by
	// comparing against MailModeSMTP, and load() refuses to boot production
	// on anything else. A typo in either literal alone would silently
	// reintroduce the console mailer in production.
	//
	// MailModeConsole is the default because the overwhelmingly common case
	// is a laptop with no SMTP server, where printing the link is exactly
	// what you want. See auth.ConsoleMailer's doc comment for why it must
	// never be what a deployment gets.
	MailModeConsole = "console"
	MailModeSMTP    = "smtp"

	defaultMailMode = MailModeConsole
	defaultSMTPHost = "localhost"
	defaultSMTPPort = "1025"
	defaultSMTPFrom = "noreply@testing-platform.local"

	// DefaultRunnerHMACSecretLocal is the shared secret the control plane
	// and the runner sidecar sign/verify internal run-event ingest
	// envelopes with (PRD §8.2, "signed job / event ingest") when
	// RUNNER_HMAC_SECRET is unset. It is deliberately fixed and public (it
	// is right here in source) so `make up`/`make test` work with zero
	// extra setup — correct only in Env == "local". cmd/api's run() refuses
	// to start with this value outside "local" (see run()'s own check);
	// every non-local deployment must set RUNNER_HMAC_SECRET to a real
	// secret provisioned out of band.
	DefaultRunnerHMACSecretLocal = "local-dev-insecure-runner-hmac-secret-do-not-use-in-prod" //nolint:gosec // G101: intentionally public local-only default, not a real secret — see comment above and run()'s Env=="local" guard

	// defaultSecretsKeyProvider selects internal/secrets.NewLocalKeyProvider
	// (the "local" implementation) when SECRETS_KEY_PROVIDER is unset. The
	// other valid value is "kms", which builds successfully but returns
	// internal/secrets.ErrKeyProviderNotImplemented from every call — see
	// that package's doc.go for why the seam exists ahead of a real AWS
	// KMS integration.
	defaultSecretsKeyProvider = "local"

	// DefaultSecretsMasterKeyLocal is the AES-256 master key
	// internal/secrets.NewLocalKeyProvider wraps per-secret data keys with
	// when SECRETS_MASTER_KEY_LOCAL is unset. Exactly 32 bytes, fixed and
	// public (it is right here in source) for the same reason as
	// DefaultRunnerHMACSecretLocal above: `make up`/`make test` need zero
	// extra setup, and it is correct only in Env == "local". Every
	// non-local deployment must set SECRETS_MASTER_KEY_LOCAL to a real
	// 32-byte key provisioned out of band, or set SECRETS_KEY_PROVIDER=kms
	// once that provider is implemented.
	DefaultSecretsMasterKeyLocal = "local-dev-insecure-32-byte-key!!" //nolint:gosec // G101: intentionally public local-only default, not a real secret — see comment above and run()'s Env=="local" guard

	defaultDOClusterID             = "00000000-0000-0000-0000-000000000000"
	defaultSandboxPoolName         = "discernive-sandbox"
	defaultSandboxNodeSize         = "s-2vcpu-4gb"
	defaultSandboxIdleMinutes      = "15"
	defaultSandboxRunnerDeployment = "discernive-runner"
	defaultSandboxNamespace        = "default"
)

// sesConfigurationSetName is SES's naming rule for configuration sets.
var sesConfigurationSetName = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// Config is the process-wide configuration for cmd/api.
type Config struct {
	// Env identifies the deployment environment (e.g. "local", "dev",
	// "staging", "prod"). Required: every log line and error report needs to
	// say which environment it came from. cmd/api also uses it to gate
	// dev-only bootstrapping (creating the DynamoDB table if it doesn't
	// exist) to Env == "local".
	Env string

	// Port is the TCP port the API listens on. Optional, defaults to 8080.
	Port string

	// LogLevel is the minimum slog level to emit: "debug", "info", "warn" or
	// "error". Optional, defaults to "info".
	LogLevel string

	// DynamoDB connection. Endpoint empty means "use the AWS SDK's normal
	// endpoint resolution" (a real deployed table); local development sets
	// it to DynamoDB Local's address.
	DynamoDBEndpoint   string
	DynamoDBTableName  string
	AWSRegion          string
	AWSAccessKeyID     string
	AWSSecretAccessKey string

	// EvidenceBucketName is the S3 bucket captured evidence artifacts are
	// stored in (infra/terraform/modules/data's evidence_bucket_name
	// output). Optional: left empty, evidence capture is not persisted and
	// a run honestly reports no artifacts — which is the right behaviour
	// for local development, where there is no bucket, and strictly better
	// than writing pointers to objects that do not exist.
	EvidenceBucketName string
	// EvidenceEndpoint overrides S3 endpoint resolution, for a local
	// S3-compatible server. Empty means normal AWS resolution.
	EvidenceEndpoint string

	// AuthTenantID is the single tenant internal/auth.Service operates
	// against — see docs/adr/0004-auth-token-session-keys.md.
	AuthTenantID string
	// AuthAllowedEmails limits magic-link issuance and session use to known
	// operator addresses. Production requires at least one address.
	AuthAllowedEmails []string
	// AuthAgentEmails names the addresses that belong to this platform's own
	// automation rather than to a person — today, the mailbox a magic-link
	// run signs in through (runner/src/env/mailbox.ts).
	//
	// Such an address has to be in AuthAllowedEmails to be able to sign in at
	// all, and that is the problem: the tenant is single, so the session a run
	// holds is a full member of the real tenant that owns every other project.
	// Pointed at this platform, a run would be able to start further runs and
	// cancel existing ones — against itself, recursively, each one claiming a
	// runner pod — and equally to rewrite any project's credentials, base URL
	// or production authorization, or edit its capability map. Listing the
	// address here withholds every write (see internal/routes/agent_session.go)
	// while leaving every read intact, which is what the run is there to do.
	//
	// Empty everywhere except a deployment that tests itself, which is why it
	// carries no production requirement the way AuthAllowedEmails does.
	AuthAgentEmails []string
	// WebAuthnRPID and WebAuthnRPOrigins configure passkey sign-in. RPID is
	// the relying party's effective domain with no scheme or port
	// ("discernive.com", "localhost"); RPOrigins are the full origins a
	// ceremony may be started from ("https://discernive.com").
	//
	// Both empty disables passkeys: internal/auth builds no relying party,
	// and the /auth/webauthn/* endpoints answer ErrFeatureNotConfigured
	// rather than failing obscurely. Magic link remains the whole sign-in
	// surface, which is why this is not a production requirement.
	//
	// They are deliberately explicit per environment rather than derived
	// from AppBaseURL: an RP ID that silently follows a misconfigured base
	// URL would make every registered passkey unusable, and a too-broad one
	// would let a subdomain assert credentials for the parent.
	WebAuthnRPID      string
	WebAuthnRPOrigins []string

	// AppBaseURL is the origin magic-link URLs are built against — the
	// FRONTEND's origin (e.g. "http://localhost:21588"), never the
	// backend's. A human clicks this link in a browser and needs the Vue
	// app that renders it, not the raw JSON API.
	AppBaseURL string

	// MagicLinkTTLMinutes and SessionTTLHours bound how long an issued
	// token/session stays valid — see internal/auth's DefaultMagicLinkTTL
	// and DefaultSessionTTL for the values these default to.
	MagicLinkTTLMinutes int
	SessionTTLHours     int

	// MailMode selects the Mailer implementation cmd/api constructs:
	// "console" (default — see internal/auth.ConsoleMailer and
	// docs/adr/0005-console-mailer-bypasses-redaction.md) or "smtp" (see
	// internal/auth.SMTPMailer; MailHog locally, a real relay deployed).
	MailMode     string
	SMTPHost     string
	SMTPPort     string
	SMTPFrom     string
	SMTPUsername string
	SMTPPassword string

	// SESFromAddress is the verified sender identity cmd/monitor's
	// SESAPINotifier sends alert mail from. Deliberately not shared with
	// SMTPFrom above — the monitor's SES API delivery and the API's SMTP
	// magic-link delivery are separate paths with separate credentials
	// (see infra/production/secrets.tf's monitor_runtime vs api_runtime).
	SESFromAddress string

	// SESConfigurationSet names the SES configuration set every outbound
	// message is sent through: cmd/api's SMTPMailer adds it as the
	// X-SES-CONFIGURATION-SET header, cmd/monitor's SESAPINotifier passes it
	// as SendEmail's ConfigurationSetName. Optional. Empty sends with no
	// configuration set at all, which is what local development (MailHog,
	// the console mailer) wants; production sets it so bounce, complaint and
	// delivery events reach the set's event destinations. The set's own
	// options (TLS policy, reputation metrics) then apply to that mail.
	SESConfigurationSet string

	// RunnerHMACSecret is the shared secret internal/transport.HMACHTTP
	// signs/verifies POST /internal/runs/{id}/events with. Optional,
	// defaults to DefaultRunnerHMACSecretLocal — see that constant's doc
	// comment for why that default is safe only in Env == "local", and
	// cmd/api's run() for the startup check that enforces it.
	RunnerHMACSecret string

	// SecretsKeyProvider selects the internal/secrets.KeyProvider cmd/api
	// constructs via internal/secrets.NewKeyProvider: "local" (default) or
	// "kms" (builds, but every call returns
	// internal/secrets.ErrKeyProviderNotImplemented today). Optional,
	// defaults to "local".
	SecretsKeyProvider string

	// SecretsMasterKeyLocal is the 32-byte AES-256 master key passed to
	// internal/secrets.NewLocalKeyProvider when SecretsKeyProvider is
	// "local". Optional, defaults to DefaultSecretsMasterKeyLocal — see
	// that constant's doc comment for why that default is safe only in
	// Env == "local".
	SecretsMasterKeyLocal string

	// SecretsKMSKeyID identifies the production key (an SSM parameter path
	// or KMS key ARN) internal/secrets.NewKMSKeyProvider is built with when
	// SecretsKeyProvider is "kms". Optional — the kms provider is
	// unimplemented regardless of this value; see internal/secrets/provider.go.
	SecretsKMSKeyID string

	// ProductionTargetTestingEnabled allows the API to accept an explicitly
	// authorized production target. It remains false by default, and the
	// allowed-host list is exact so this never becomes a global bypass for the
	// production-hostname safety rules.
	ProductionTargetTestingEnabled bool
	ProductionTargetAllowedHosts   []string
	// ProductionTargetAllowPublicHosts permits any public target host for the
	// authenticated production operator. Private and cluster destinations stay
	// rejected by projects.ProductionTargetPolicy.
	ProductionTargetAllowPublicHosts bool
	// ProductionRepositoryAllowedURLs permits only exact HTTPS repository URLs
	// configured by the platform operator. It is never a tenant-controlled
	// egress allowlist.
	ProductionRepositoryAllowedURLs []string

	// CORSAllowedOrigins names the browser origins allowed to call this API.
	// Production serves the SPA at a separate hostname, so this list must be
	// explicit rather than reflecting arbitrary Origin headers.
	CORSAllowedOrigins []string

	// GitHub App credentials are read by cmd/api only. The dispatcher and
	// runner must never be configured with these values.
	GitHubAppEnabled          bool
	GitHubAppID               string
	GitHubAppPrivateKeyBase64 string
	GitHubAPIBaseURL          string

	// Ephemeral sandbox provisioning (DigitalOcean API).
	DigitalOceanAPIToken  string
	DigitalOceanClusterID string
	SandboxPoolName       string
	SandboxNodeSize       string
	SandboxIdleMinutes    int
	// The Deployment the provisioner scales alongside the node pool. Creating
	// the pool alone leaves the queue unattended — see internal/sandbox.
	SandboxRunnerDeployment string
	SandboxNamespace        string
}

// lookupFunc mirrors os.LookupEnv so Load's env access can be swapped out in
// tests without mutating real process environment variables.
type lookupFunc func(key string) (string, bool)

// mailDelivery records whether the process loading this config is one that
// actually sends mail. It exists because the production MAIL_MODE guard below
// is a statement about delivery, not about configuration in general, and only
// a process that delivers can be judged against it.
type mailDelivery int

const (
	deliversMail mailDelivery = iota
	sendsNoMail
)

// Load reads Config from the process environment for a process that delivers
// mail. It returns an error naming the specific variable when a required one is
// missing or empty, or when an optional numeric variable is set but not a valid
// integer.
func Load() (Config, error) {
	return loadFor(os.LookupEnv, deliversMail)
}

// LoadWithoutMailDelivery reads Config for a process that sends no mail at all,
// exempting it from the production MAIL_MODE guard.
//
// cmd/dispatcher is the caller. It shares this package with cmd/api and so
// inherited a rule it could never satisfy honestly: the guard demands a mode
// that delivers, and the dispatcher constructs no mailer, holds no SMTP
// credentials, and sends nothing. It crash-looped on that check from the moment
// the guard shipped, which stopped every queued run from being claimed — the
// symptom was runs sitting at `queued` forever and a dashboard that looked
// merely idle rather than broken.
//
// Setting MAIL_MODE=smtp on the dispatcher's manifest would have silenced it,
// which is why this is a function and not a manifest line. That would have made
// the deployment assert something untrue about the process, and left the next
// mail-related guard free to kill it again. The honest fix is for a process that
// does not deliver mail to say so here, once.
func LoadWithoutMailDelivery() (Config, error) {
	return loadFor(os.LookupEnv, sendsNoMail)
}

// load keeps the mail-delivering behaviour so tests that predate the split read
// the same way they always did.
func load(lookup lookupFunc) (Config, error) {
	return loadFor(lookup, deliversMail)
}

func loadFor(lookup lookupFunc, delivery mailDelivery) (Config, error) {
	env, err := requireEnv(lookup, "APP_ENV")
	if err != nil {
		return Config{}, err
	}

	magicLinkTTLMinutes, err := optionalEnvInt(lookup, "MAGIC_LINK_TTL_MINUTES", defaultMagicLinkTTLMinutes)
	if err != nil {
		return Config{}, err
	}
	sessionTTLHours, err := optionalEnvInt(lookup, "SESSION_TTL_HOURS", defaultSessionTTLHours)
	if err != nil {
		return Config{}, err
	}
	productionTargetTestingEnabled, err := optionalEnvBool(lookup, "PRODUCTION_TARGET_TESTING_ENABLED", false)
	if err != nil {
		return Config{}, err
	}
	productionTargetAllowedHosts := optionalEnvList(lookup, "PRODUCTION_TARGET_ALLOWED_HOSTS")
	productionTargetAllowPublicHosts, err := optionalEnvBool(lookup, "PRODUCTION_TARGET_ALLOW_PUBLIC_HOSTS", false)
	if err != nil {
		return Config{}, err
	}
	productionRepositoryAllowedURLs := optionalEnvList(lookup, "PRODUCTION_REPOSITORY_ALLOWED_URLS")
	authAllowedEmails := optionalEnvList(lookup, "AUTH_ALLOWED_EMAILS")
	webAuthnRPOrigins := optionalEnvList(lookup, "WEBAUTHN_RP_ORIGINS")
	authAgentEmails := optionalEnvList(lookup, "AUTH_AGENT_EMAILS")
	mailMode := optionalEnv(lookup, "MAIL_MODE", defaultMailMode)
	// The name ends up verbatim in an SMTP header, so anything outside SES's
	// own naming rule (letters, digits, '-' and '_', at most 64) is refused
	// here rather than sent: a stray CR/LF would otherwise inject headers,
	// and a typo would be rejected by SES on every send instead of once at
	// boot.
	sesConfigurationSet := strings.TrimSpace(optionalEnv(lookup, "SES_CONFIGURATION_SET", ""))
	if sesConfigurationSet != "" && !sesConfigurationSetName.MatchString(sesConfigurationSet) {
		return Config{}, fmt.Errorf("config: SES_CONFIGURATION_SET must be 1-64 letters, digits, '-' or '_', got %q", sesConfigurationSet)
	}
	githubAppEnabled, err := optionalEnvBool(lookup, "GITHUB_APP_ENABLED", false)
	if err != nil {
		return Config{}, err
	}
	githubAPIBaseURL := optionalEnv(lookup, "GITHUB_API_BASE_URL", "https://api.github.com")
	sandboxIdleMinutes, err := optionalEnvInt(lookup, "SANDBOX_IDLE_MINUTES", defaultSandboxIdleMinutes)
	if err != nil {
		return Config{}, err
	}
	if githubAppEnabled {
		if _, err := requireEnv(lookup, "GITHUB_APP_ID"); err != nil {
			return Config{}, err
		}
		if _, err := requireEnv(lookup, "GITHUB_APP_PRIVATE_KEY_BASE64"); err != nil {
			return Config{}, err
		}
		parsed, parseErr := url.Parse(githubAPIBaseURL)
		if parseErr != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
			return Config{}, fmt.Errorf("config: GITHUB_API_BASE_URL must be an HTTPS origin")
		}
	}
	if productionTargetTestingEnabled && env != "production" {
		return Config{}, fmt.Errorf("config: PRODUCTION_TARGET_TESTING_ENABLED is allowed only when APP_ENV=production")
	}
	if productionTargetTestingEnabled && len(productionTargetAllowedHosts) == 0 && !productionTargetAllowPublicHosts {
		return Config{}, fmt.Errorf("config: PRODUCTION_TARGET_ALLOWED_HOSTS must name at least one host unless PRODUCTION_TARGET_ALLOW_PUBLIC_HOSTS=true")
	}
	if productionTargetAllowPublicHosts && (!productionTargetTestingEnabled || env != "production") {
		return Config{}, fmt.Errorf("config: PRODUCTION_TARGET_ALLOW_PUBLIC_HOSTS requires APP_ENV=production and PRODUCTION_TARGET_TESTING_ENABLED=true")
	}
	if len(productionRepositoryAllowedURLs) > 0 && env != "production" {
		return Config{}, fmt.Errorf("config: PRODUCTION_REPOSITORY_ALLOWED_URLS is allowed only when APP_ENV=production")
	}
	for _, rawURL := range productionRepositoryAllowedURLs {
		parsed, err := url.ParseRequestURI(rawURL)
		if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
			return Config{}, fmt.Errorf("config: invalid production repository URL %q", rawURL)
		}
	}
	if env == "production" && len(authAllowedEmails) == 0 {
		return Config{}, fmt.Errorf("config: AUTH_ALLOWED_EMAILS must name at least one operator when APP_ENV=production")
	}
	// MAIL_MODE gets the same treatment as AUTH_ALLOWED_EMAILS above, and for
	// the same reason: both default to something that is right for a laptop
	// and wrong for a deployment, and neither failure is visible once it
	// happens. cmd/api's newMailer deliberately falls back to the console
	// mailer for *any* unrecognized mode rather than refusing to start —
	// correct locally, where a typo should still leave you a link on stdout.
	// In production that same fallback means every magic link is written to a
	// container's stdout and reaches nobody, while the API keeps returning
	// 200 and the UI keeps saying "check your email". Nothing anywhere
	// reports a failure, because by the mailer's own reckoning nothing failed.
	//
	// So production must name a mode that actually delivers, explicitly. A
	// dropped or misspelled MAIL_MODE is caught at boot by a process that
	// refuses to serve, which is the loudest signal available and the only
	// one that arrives before a user is affected.
	//
	// The guard applies only to a process that delivers mail. A process that
	// sends none cannot write a magic link to stdout, so there is nothing here
	// for it to get wrong — and holding it to the rule anyway does not make
	// delivery safer, it just stops the process from starting. See
	// LoadWithoutMailDelivery.
	if env == "production" && delivery == deliversMail && mailMode != MailModeSMTP {
		return Config{}, fmt.Errorf("config: MAIL_MODE must be %q when APP_ENV=production, got %q: no other mode delivers mail, so magic links would be written to stdout and reach nobody", MailModeSMTP, mailMode)
	}
	allowed := make(map[string]struct{}, len(authAllowedEmails))
	for _, rawEmail := range authAllowedEmails {
		address, err := mail.ParseAddress(rawEmail)
		if err != nil || !strings.EqualFold(address.Address, rawEmail) {
			return Config{}, fmt.Errorf("config: invalid allowed email %q", rawEmail)
		}
		allowed[strings.ToLower(rawEmail)] = struct{}{}
	}
	// An agent address that is not also allowed cannot sign in, so the
	// withholding in routes/agent_session.go would never be consulted. That is
	// the one way to get this wrong that is invisible: the deployment looks
	// guarded and is not. A typo here is refused at boot rather than at the
	// moment a run writes to somebody's project.
	for _, rawEmail := range authAgentEmails {
		address, err := mail.ParseAddress(rawEmail)
		if err != nil || !strings.EqualFold(address.Address, rawEmail) {
			return Config{}, fmt.Errorf("config: invalid agent email %q", rawEmail)
		}
		if _, ok := allowed[strings.ToLower(rawEmail)]; !ok {
			return Config{}, fmt.Errorf("config: agent email %q is not in AUTH_ALLOWED_EMAILS, so it can never hold a session and naming it here guards nothing", rawEmail)
		}
	}

	return Config{
		Env:      env,
		Port:     optionalEnv(lookup, "PORT", defaultPort),
		LogLevel: optionalEnv(lookup, "LOG_LEVEL", defaultLogLevel),

		DynamoDBEndpoint:   optionalEnv(lookup, "DYNAMODB_ENDPOINT", ""),
		DynamoDBTableName:  optionalEnv(lookup, "TABLE_NAME", defaultTableName),
		AWSRegion:          optionalEnv(lookup, "AWS_REGION", defaultAWSRegion),
		AWSAccessKeyID:     optionalEnv(lookup, "AWS_ACCESS_KEY_ID", ""),
		AWSSecretAccessKey: optionalEnv(lookup, "AWS_SECRET_ACCESS_KEY", ""),

		EvidenceBucketName: optionalEnv(lookup, "EVIDENCE_BUCKET_NAME", ""),
		EvidenceEndpoint:   optionalEnv(lookup, "EVIDENCE_ENDPOINT", ""),

		AuthTenantID:      optionalEnv(lookup, "AUTH_TENANT_ID", defaultAuthTenantID),
		AuthAllowedEmails: authAllowedEmails,
		WebAuthnRPID:      strings.TrimSpace(optionalEnv(lookup, "WEBAUTHN_RP_ID", "")),
		WebAuthnRPOrigins: webAuthnRPOrigins,
		AuthAgentEmails:   authAgentEmails,
		AppBaseURL:        optionalEnv(lookup, "APP_BASE_URL", defaultAppBaseURL),

		MagicLinkTTLMinutes: magicLinkTTLMinutes,
		SessionTTLHours:     sessionTTLHours,

		MailMode:     mailMode,
		SMTPHost:     optionalEnv(lookup, "SMTP_HOST", defaultSMTPHost),
		SMTPPort:     optionalEnv(lookup, "SMTP_PORT", defaultSMTPPort),
		SMTPFrom:     optionalEnv(lookup, "SMTP_FROM", defaultSMTPFrom),
		SMTPUsername: optionalEnv(lookup, "SMTP_USERNAME", ""),
		SMTPPassword: optionalEnv(lookup, "SMTP_PASSWORD", ""),

		SESFromAddress:      optionalEnv(lookup, "SES_FROM_ADDRESS", ""),
		SESConfigurationSet: sesConfigurationSet,

		RunnerHMACSecret: optionalEnv(lookup, "RUNNER_HMAC_SECRET", DefaultRunnerHMACSecretLocal),

		SecretsKeyProvider:    optionalEnv(lookup, "SECRETS_KEY_PROVIDER", defaultSecretsKeyProvider),
		SecretsMasterKeyLocal: optionalEnv(lookup, "SECRETS_MASTER_KEY_LOCAL", DefaultSecretsMasterKeyLocal),
		SecretsKMSKeyID:       optionalEnv(lookup, "SECRETS_KMS_KEY_ID", ""),

		ProductionTargetTestingEnabled:   productionTargetTestingEnabled,
		ProductionTargetAllowedHosts:     productionTargetAllowedHosts,
		ProductionTargetAllowPublicHosts: productionTargetAllowPublicHosts,
		ProductionRepositoryAllowedURLs:  productionRepositoryAllowedURLs,
		CORSAllowedOrigins:               optionalEnvList(lookup, "CORS_ALLOWED_ORIGINS"),
		GitHubAppEnabled:                 githubAppEnabled,
		GitHubAppID:                      optionalEnv(lookup, "GITHUB_APP_ID", ""),
		GitHubAppPrivateKeyBase64:        optionalEnv(lookup, "GITHUB_APP_PRIVATE_KEY_BASE64", ""),
		GitHubAPIBaseURL:                 githubAPIBaseURL,

		DigitalOceanAPIToken:  optionalEnv(lookup, "DIGITALOCEAN_TOKEN", optionalEnv(lookup, "DO_API_TOKEN", "")),
		DigitalOceanClusterID: optionalEnv(lookup, "DO_CLUSTER_ID", defaultDOClusterID),
		SandboxPoolName:       optionalEnv(lookup, "SANDBOX_POOL_NAME", defaultSandboxPoolName),
		SandboxNodeSize:       optionalEnv(lookup, "SANDBOX_NODE_SIZE", defaultSandboxNodeSize),
		SandboxIdleMinutes:    sandboxIdleMinutes,

		SandboxRunnerDeployment: optionalEnv(lookup, "SANDBOX_RUNNER_DEPLOYMENT", defaultSandboxRunnerDeployment),
		SandboxNamespace:        optionalEnv(lookup, "SANDBOX_NAMESPACE", defaultSandboxNamespace),
	}, nil
}

func requireEnv(lookup lookupFunc, key string) (string, error) {
	v, ok := lookup(key)
	if !ok || v == "" {
		return "", fmt.Errorf("config: required environment variable %s is not set", key)
	}
	return v, nil
}

func optionalEnv(lookup lookupFunc, key, def string) string {
	if v, ok := lookup(key); ok && v != "" {
		return v
	}
	return def
}

func optionalEnvInt(lookup lookupFunc, key, def string) (int, error) {
	raw := optionalEnv(lookup, key, def)
	n, err := strconv.Atoi(raw)
	if err != nil {
		return 0, fmt.Errorf("config: environment variable %s must be an integer, got %q: %w", key, raw, err)
	}
	return n, nil
}

func optionalEnvBool(lookup lookupFunc, key string, def bool) (bool, error) {
	raw, ok := lookup(key)
	if !ok || raw == "" {
		return def, nil
	}
	v, err := strconv.ParseBool(raw)
	if err != nil {
		return false, fmt.Errorf("config: environment variable %s must be a boolean, got %q: %w", key, raw, err)
	}
	return v, nil
}

func optionalEnvList(lookup lookupFunc, key string) []string {
	raw, ok := lookup(key)
	if !ok || raw == "" {
		return nil
	}

	parts := strings.Split(raw, ",")
	values := make([]string, 0, len(parts))
	for _, part := range parts {
		if value := strings.TrimSpace(part); value != "" {
			values = append(values, value)
		}
	}
	return values
}
