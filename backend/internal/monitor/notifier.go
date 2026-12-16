package monitor

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/sesv2"
	"github.com/aws/aws-sdk-go-v2/service/sesv2/types"
)

// Notifier delivers one notification to whoever is on the other end.
//
// Delivery is email sent through the SES API directly (see
// SESAPINotifier), authenticated by the same AWS credentials cmd/monitor
// uses for DynamoDB — a deliberately unambitious choice: the platform
// already has a verified sender identity in production, and an alert that
// arrives by a route nobody has tested is worth less than no alert,
// because it is believed. PROD-CONFIG.md has carried a "Nightlamp project,
// API key, alert recipients" row marked "required before production
// sign-off" since before there was anything to send; when that is
// provisioned, it becomes a second Notifier implementation rather than a
// change to anything above.
type Notifier interface {
	Notify(ctx context.Context, n Notification) error
}

// LogNotifier writes notifications to the process log. It is what runs
// where there are no recipients configured — local development, and any
// deployment where alerting has not been set up yet.
//
// It is explicitly not delivery, and it is not a fallback the production
// monitor is allowed to reach: cmd/monitor refuses to start in production
// with no recipients rather than quietly logging to a stream nobody reads.
// Logging to nowhere is exactly the shape of the 2026-08-10 failure — the
// information existed, in pod logs, and reached nobody.
type LogNotifier struct {
	logger *slog.Logger
}

// NewLogNotifier returns a LogNotifier writing to logger, or slog.Default
// when logger is nil.
func NewLogNotifier(logger *slog.Logger) *LogNotifier {
	if logger == nil {
		logger = slog.Default()
	}
	return &LogNotifier{logger: logger}
}

// Notify implements Notifier.
func (n *LogNotifier) Notify(_ context.Context, notification Notification) error {
	n.logger.Warn("monitor: alert (log notifier — this is not delivery)",
		"subject", notification.Subject(),
		"alert_id", string(notification.Alert.ID),
		"instance", notification.Alert.Instance,
		"state", string(notification.State),
		"runbook", notification.Alert.ID.RunbookPath(),
		"detail", notification.Alert.Detail)
	return nil
}

// sesSendEmailAPI is the subset of *sesv2.Client SESAPINotifier calls,
// narrowed so tests can fake it without a network connection.
type sesSendEmailAPI interface {
	SendEmail(ctx context.Context, params *sesv2.SendEmailInput, optFns ...func(*sesv2.Options)) (*sesv2.SendEmailOutput, error)
}

// SESAPIConfig configures an SESAPINotifier. ConfigurationSet is
// optional: set, it is sent as SendEmail's ConfigurationSetName; empty,
// the field is left nil and SES uses the identity's default configuration
// set, if it has one.
type SESAPIConfig struct {
	From             string
	Recipients       []string
	ConfigurationSet string
}

// SESAPINotifier delivers notifications by calling the SES API directly.
// It does not import internal/auth's Mailer for the same reason the SMTP
// predecessor of this type didn't: auth's Mailer interface is
// SendMagicLink and nothing else, and widening an authentication
// package's surface so a monitor can borrow its transport would put alert
// delivery inside the blast radius of every auth change.
type SESAPINotifier struct {
	client           sesSendEmailAPI
	from             string
	recipients       []string
	configurationSet string
}

// NewSESAPINotifier returns an SESAPINotifier for cfg, calling the SES API
// through client. An empty recipient list or missing sender is a
// configuration error rather than a silent no-op: a notifier with nowhere
// to send is indistinguishable at runtime from one whose alerts never
// fire.
func NewSESAPINotifier(client sesSendEmailAPI, cfg SESAPIConfig) (*SESAPINotifier, error) {
	if len(cfg.Recipients) == 0 {
		return nil, fmt.Errorf("monitor: SESAPINotifier: at least one recipient is required")
	}
	if cfg.From == "" {
		return nil, fmt.Errorf("monitor: SESAPINotifier: a sender address is required")
	}
	return &SESAPINotifier{
		client:           client,
		from:             cfg.From,
		recipients:       cfg.Recipients,
		configurationSet: cfg.ConfigurationSet,
	}, nil
}

// Notify implements Notifier.
func (n *SESAPINotifier) Notify(ctx context.Context, notification Notification) error {
	input := &sesv2.SendEmailInput{
		FromEmailAddress: aws.String(n.from),
		Destination:      &types.Destination{ToAddresses: n.recipients},
		Content: &types.EmailContent{
			Simple: &types.Message{
				Subject: &types.Content{Data: aws.String(notification.Subject())},
				Body: &types.Body{
					Text: &types.Content{Data: aws.String(notification.Body())},
				},
			},
		},
	}
	if n.configurationSet != "" {
		input.ConfigurationSetName = aws.String(n.configurationSet)
	}
	_, err := n.client.SendEmail(ctx, input)
	if err != nil {
		return fmt.Errorf("monitor: SESAPINotifier: sending %s: %w", notification.Alert.Key(), err)
	}
	return nil
}
