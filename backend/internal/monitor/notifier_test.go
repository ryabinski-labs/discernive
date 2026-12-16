package monitor

import (
	"bytes"
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/sesv2"
	"github.com/stretchr/testify/require"
)

// fakeSESClient is a sesSendEmailAPI that never opens a network
// connection.
type fakeSESClient struct {
	sendFunc func(ctx context.Context, params *sesv2.SendEmailInput, optFns ...func(*sesv2.Options)) (*sesv2.SendEmailOutput, error)
}

func (f *fakeSESClient) SendEmail(ctx context.Context, params *sesv2.SendEmailInput, optFns ...func(*sesv2.Options)) (*sesv2.SendEmailOutput, error) {
	return f.sendFunc(ctx, params, optFns...)
}

func testNotification() Notification {
	return Notification{
		Alert: Alert{
			ID: AlertRunStalled, Instance: "run-1",
			Summary: "run run-1 has been running for 2h0m0s (allowed 1h45m0s)",
			Detail:  "project: proj-1\nrun: run-1",
			FiredAt: base.Add(-2 * time.Hour),
		},
		State:  StateFiring,
		SentAt: base,
	}
}

func TestNotification_SubjectNamesStateAndAlert(t *testing.T) {
	firing := testNotification()
	require.Contains(t, firing.Subject(), "FIRING")
	require.Contains(t, firing.Subject(), string(AlertRunStalled))

	resolved := firing
	resolved.State = StateResolved
	require.Contains(t, resolved.Subject(), "RESOLVED")
}

func TestNotification_BodyCarriesTheRunbookPath(t *testing.T) {
	n := testNotification()
	require.Contains(t, n.Body(), n.Alert.ID.RunbookPath())
	require.Contains(t, n.Body(), n.Alert.Detail)
}

// TestNotification_ResolvedBodyStatesHowLongItFired: a responder reading a
// resolution wants to know how long the thing was actually broken, not just
// that it is over now.
func TestNotification_ResolvedBodyStatesHowLongItFired(t *testing.T) {
	n := testNotification()
	n.State = StateResolved
	require.Contains(t, n.Body(), "Was firing for:")
	require.Contains(t, n.Body(), "2h0m0s")
}

func TestNotification_FiringBodyOmitsFiringForLine(t *testing.T) {
	n := testNotification()
	require.NotContains(t, n.Body(), "Was firing for:")
}

func TestLogNotifier_NeverErrors(t *testing.T) {
	var buf bytes.Buffer
	notifier := NewLogNotifier(slog.New(slog.NewTextHandler(&buf, nil)))

	err := notifier.Notify(context.Background(), testNotification())
	require.NoError(t, err)
	require.Contains(t, buf.String(), "FIRING")
	require.Contains(t, buf.String(), string(AlertRunStalled))
}

func TestLogNotifier_NilLoggerDefaultsRatherThanPanicking(t *testing.T) {
	notifier := NewLogNotifier(nil)
	require.NotPanics(t, func() {
		_ = notifier.Notify(context.Background(), testNotification())
	})
}

func TestNewSESAPINotifier_RejectsNoRecipients(t *testing.T) {
	_, err := NewSESAPINotifier(&fakeSESClient{}, SESAPIConfig{From: "alerts@discernive.com"})
	require.Error(t, err)
}

func TestNewSESAPINotifier_RejectsEmptySender(t *testing.T) {
	_, err := NewSESAPINotifier(&fakeSESClient{}, SESAPIConfig{Recipients: []string{"ops@example.test"}})
	require.Error(t, err)
}

func TestSESAPINotifier_SendsToEveryRecipientWithNoRealNetworkConnection(t *testing.T) {
	var gotInput *sesv2.SendEmailInput
	client := &fakeSESClient{
		sendFunc: func(_ context.Context, params *sesv2.SendEmailInput, _ ...func(*sesv2.Options)) (*sesv2.SendEmailOutput, error) {
			gotInput = params
			return &sesv2.SendEmailOutput{}, nil
		},
	}
	notifier, err := NewSESAPINotifier(client, SESAPIConfig{
		From:       "alerts@discernive.com",
		Recipients: []string{"ops1@example.test", "ops2@example.test"},
	})
	require.NoError(t, err)

	require.NoError(t, notifier.Notify(context.Background(), testNotification()))
	require.Equal(t, "alerts@discernive.com", *gotInput.FromEmailAddress)
	require.Equal(t, []string{"ops1@example.test", "ops2@example.test"}, gotInput.Destination.ToAddresses)
	require.Contains(t, *gotInput.Content.Simple.Subject.Data, "[discernive] FIRING")
	require.Contains(t, *gotInput.Content.Simple.Subject.Data, string(AlertRunStalled))
}

func TestSESAPINotifier_SendFuncErrorIsWrapped(t *testing.T) {
	client := &fakeSESClient{
		sendFunc: func(context.Context, *sesv2.SendEmailInput, ...func(*sesv2.Options)) (*sesv2.SendEmailOutput, error) {
			return nil, context.DeadlineExceeded
		},
	}
	notifier, err := NewSESAPINotifier(client, SESAPIConfig{
		From: "alerts@discernive.com", Recipients: []string{"ops@example.test"},
	})
	require.NoError(t, err)

	err = notifier.Notify(context.Background(), testNotification())
	require.Error(t, err)
}

func TestNotification_BodyNamesWholeDeploymentWhenInstanceIsEmpty(t *testing.T) {
	n := testNotification()
	n.Alert.Instance = ""
	require.Contains(t, n.Body(), "(whole deployment)")
}

func captureSendEmailInput(t *testing.T, cfg SESAPIConfig) *sesv2.SendEmailInput {
	t.Helper()
	var gotInput *sesv2.SendEmailInput
	client := &fakeSESClient{
		sendFunc: func(_ context.Context, params *sesv2.SendEmailInput, _ ...func(*sesv2.Options)) (*sesv2.SendEmailOutput, error) {
			gotInput = params
			return &sesv2.SendEmailOutput{}, nil
		},
	}
	notifier, err := NewSESAPINotifier(client, cfg)
	require.NoError(t, err)
	require.NoError(t, notifier.Notify(context.Background(), testNotification()))
	return gotInput
}

func TestSESAPINotifier_SendsThroughTheConfiguredConfigurationSet(t *testing.T) {
	input := captureSendEmailInput(t, SESAPIConfig{
		From: "alerts@discernive.com", Recipients: []string{"ops@example.test"},
		ConfigurationSet: "discernive-production-transactional",
	})
	require.NotNil(t, input.ConfigurationSetName)
	require.Equal(t, "discernive-production-transactional", *input.ConfigurationSetName)
}

// Nil, not aws.String(""): unset must leave the field out of the request
// entirely, not send SES an empty configuration set name to interpret.
func TestSESAPINotifier_OmitsConfigurationSetWhenEmpty(t *testing.T) {
	input := captureSendEmailInput(t, SESAPIConfig{
		From: "alerts@discernive.com", Recipients: []string{"ops@example.test"},
	})
	require.Nil(t, input.ConfigurationSetName)
}
