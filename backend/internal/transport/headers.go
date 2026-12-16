package transport

import "net/http"

// SetHeaders writes the signature and timestamp produced by Transport.Sign
// onto an outgoing http.Header as X-Tp-Signature / X-Tp-Timestamp. Callers
// building a real request use this instead of setting the header names
// inline, so a future rename of either constant only has one call site to
// update.
func SetHeaders(h http.Header, signature, timestamp string) {
	h.Set(HeaderSignature, signature)
	h.Set(HeaderTimestamp, timestamp)
}

// HeadersFrom reads the signature and timestamp off an inbound http.Header,
// for passing to Transport.Verify.
func HeadersFrom(h http.Header) (signature string, timestamp string) {
	return h.Get(HeaderSignature), h.Get(HeaderTimestamp)
}
