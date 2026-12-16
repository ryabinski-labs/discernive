package capabilities

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// Example's relay is net.Listen("tcp", addr) on :9090 — only /metrics and
// /healthz are HTTP on it — and their invite service is an SES Lambda with
// no HTTP endpoint at all. Run e315b7bb probed both over HTTPS and filed
// three findings about APIs that do not exist. Blocking them costs nothing;
// probing them cost a full producer turn per dimension to invent a failure.
func TestClassifyProtocol(t *testing.T) {
	t.Run("unset is http, which is nearly every capability", func(t *testing.T) {
		probe, reason, demoted := ClassifyProtocol("")
		require.True(t, probe)
		require.Empty(t, reason)
		require.False(t, demoted)
	})

	t.Run("http is probed", func(t *testing.T) {
		probe, _, demoted := ClassifyProtocol("http")
		require.True(t, probe)
		require.False(t, demoted)
	})

	t.Run("non_http is blocked with a reason that names the product, not the runner", func(t *testing.T) {
		probe, reason, demoted := ClassifyProtocol("non_http")
		require.False(t, probe)
		require.False(t, demoted)
		// The reason has to describe the product's own shape. A blocked
		// reason that describes the runner ("no probe for this") reads as a
		// platform gap the operator should fix; this one is a fact about the
		// service and stays true however capable the runner gets.
		require.Contains(t, reason, "not served over HTTP")
	})

	t.Run("an unrecognized value is demoted to http rather than failing the run", func(t *testing.T) {
		// Model-authored, so a value nobody anticipated must cost coverage
		// nothing: measure it as HTTP and disclose that the claim was not
		// understood.
		probe, reason, demoted := ClassifyProtocol("grpc-web-ish")
		require.True(t, probe)
		require.True(t, demoted)
		require.Contains(t, reason, "grpc-web-ish")
	})
}
