package secrets

// Descriptor is the only representation of a stored credential a read model
// (a project view, a run summary, anything serialized into an API
// response) may hold. It carries no plaintext, no ciphertext, no key
// material — only whether a credential is present.
//
// Wire shape: {"has_credentials": true|false} per docs/CONVENTIONS.md's
// wire-JSON-is-snake_case rule.
type Descriptor struct {
	HasCredentials bool `json:"has_credentials"`
}

// Describe builds the read-model view of a possibly-nil, possibly-empty
// Sealed value. Callers building a Project/Run/whatever-has-a-credential
// API response embed a Descriptor (via [Describe]) instead of the
// underlying Sealed field itself — that field should carry a `json:"-"`
// tag on its storage struct as defence in depth, but Describe is what
// actually produces the value a handler serializes.
func Describe(s *Sealed) Descriptor {
	return Descriptor{HasCredentials: !s.IsZero()}
}
