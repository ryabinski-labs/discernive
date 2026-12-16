package secrets

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
)

// sealedStorageVersion prefixes every MarshalBinary output so a future
// format change can be detected instead of silently misparsed.
const sealedStorageVersion = 1

// MarshalBinary implements encoding.BinaryMarshaler: it serializes an
// already-sealed value into an opaque byte string a caller (typically
// backend/internal/db) can store as a DynamoDB Binary attribute, a file, or
// any other byte-oriented sink.
//
// This performs no decryption and adds no new exposure: the bytes it
// produces carry exactly what Sealed already holds encrypted (provider
// name, wrapped data key, nonce, ciphertext) — reconstructing a Sealed
// value from them via UnmarshalSealed still requires
// Manager.DecryptForRunDispatch and the correct KeyProvider to ever recover
// plaintext. It is deliberately named after the standard
// encoding.BinaryMarshaler interface (not a DynamoDB-specific one) because
// this package's own doc.go commits to never deciding which attribute or
// store a Sealed value lives in — that stays this package's caller's job.
func (s *Sealed) MarshalBinary() ([]byte, error) {
	if s.IsZero() {
		return nil, errors.New("secrets: Sealed.MarshalBinary: sealed value is empty — nothing to store")
	}

	var buf bytes.Buffer
	buf.WriteByte(sealedStorageVersion)
	if err := writeChunk(&buf, []byte(s.providerName)); err != nil {
		return nil, fmt.Errorf("secrets: Sealed.MarshalBinary: %w", err)
	}
	if err := writeChunk(&buf, s.wrappedDataKey); err != nil {
		return nil, fmt.Errorf("secrets: Sealed.MarshalBinary: %w", err)
	}
	if err := writeChunk(&buf, s.nonce); err != nil {
		return nil, fmt.Errorf("secrets: Sealed.MarshalBinary: %w", err)
	}
	if err := writeChunk(&buf, s.ciphertext); err != nil {
		return nil, fmt.Errorf("secrets: Sealed.MarshalBinary: %w", err)
	}
	return buf.Bytes(), nil
}

// UnmarshalSealed reconstructs a Sealed value from bytes previously
// produced by Sealed.MarshalBinary. It performs no decryption — the
// returned value is exactly as encrypted as it was before storage; only
// Manager.DecryptForRunDispatch (with the matching KeyProvider) turns it
// back into plaintext.
func UnmarshalSealed(data []byte) (*Sealed, error) {
	if len(data) < 1 {
		return nil, errors.New("secrets: UnmarshalSealed: empty input")
	}
	if data[0] != sealedStorageVersion {
		return nil, fmt.Errorf("secrets: UnmarshalSealed: unsupported storage format version %d", data[0])
	}

	r := bytes.NewReader(data[1:])
	providerName, err := readChunk(r)
	if err != nil {
		return nil, fmt.Errorf("secrets: UnmarshalSealed: reading provider name: %w", err)
	}
	wrappedDataKey, err := readChunk(r)
	if err != nil {
		return nil, fmt.Errorf("secrets: UnmarshalSealed: reading wrapped data key: %w", err)
	}
	nonce, err := readChunk(r)
	if err != nil {
		return nil, fmt.Errorf("secrets: UnmarshalSealed: reading nonce: %w", err)
	}
	ciphertext, err := readChunk(r)
	if err != nil {
		return nil, fmt.Errorf("secrets: UnmarshalSealed: reading ciphertext: %w", err)
	}

	return &Sealed{
		providerName:   string(providerName),
		wrappedDataKey: wrappedDataKey,
		nonce:          nonce,
		ciphertext:     ciphertext,
	}, nil
}

// writeChunk writes a 4-byte big-endian length prefix followed by b —
// simple, deterministic, and cheap to parse back with readChunk. Returns an
// error rather than silently truncating if b is too large for the 4-byte
// length prefix to represent (never expected in practice — a sealed secret
// is a wrapped data key, a nonce, or ciphertext, all far under 4 GiB).
func writeChunk(buf *bytes.Buffer, b []byte) error {
	if len(b) > math.MaxUint32 {
		return fmt.Errorf("secrets: writeChunk: chunk of %d bytes exceeds the 4-byte length prefix's range", len(b))
	}
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(b))) //nolint:gosec // G115: bounds-checked against math.MaxUint32 immediately above; this conversion cannot overflow
	if _, err := buf.Write(lenBuf[:]); err != nil {
		return err
	}
	_, err := buf.Write(b)
	return err
}

func readChunk(r *bytes.Reader) ([]byte, error) {
	var lenBuf [4]byte
	if _, err := io.ReadFull(r, lenBuf[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(lenBuf[:])
	b := make([]byte, n)
	if _, err := io.ReadFull(r, b); err != nil {
		return nil, err
	}
	return b, nil
}
