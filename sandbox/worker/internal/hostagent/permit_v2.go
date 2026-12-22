package hostagent

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	jhlp2Magic       = []byte("JUDGE-HOST-PERMIT\x00\x00\x02")
	jhlp2SignDomain  = []byte("JUDGE-HOST-LAUNCH-GRANT-SIG\x00")
	jhlp2UUIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	jhlp2Opaque      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
	jhlp2KeyID       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	jhlp2Digest      = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

const jhlp2MaxCanonicalBytes = 790
const jhlp2MaxUnixSeconds uint64 = 253402300799

type LaunchPermitV2Payload struct {
	FormatVersion        uint16 `json:"formatVersion"`
	GrantID              string `json:"grantId"`
	HostID               string `json:"hostId"`
	WorkerID             string `json:"workerId"`
	WorkerBootID         string `json:"workerBootId"`
	AgentInstanceID      string `json:"agentInstanceId"`
	HostBootID           string `json:"hostBootId"`
	ExecutionID          string `json:"executionId"`
	BuildJobID           string `json:"buildJobId"`
	BuildAttemptID       string `json:"buildAttemptId"`
	Generation           string `json:"generation"`
	WorkspaceID          string `json:"workspaceId"`
	PolicyDigestHex      string `json:"policyDigestHex"`
	KeyID                string `json:"keyId"`
	ExpiresAtUnixSeconds string `json:"expiresAtUnixSeconds"`
}

type LaunchPermitV2 struct {
	Payload            LaunchPermitV2Payload `json:"payload"`
	DigestHex          string                `json:"digestHex"`
	SignatureBase64URL string                `json:"signatureBase64url"`
}

func validJHLP2(p LaunchPermitV2Payload) error {
	if p.FormatVersion != 2 || !jhlp2UUIDPattern.MatchString(p.GrantID) || !jhlp2UUIDPattern.MatchString(p.AgentInstanceID) ||
		!jhlp2UUIDPattern.MatchString(p.HostBootID) || !jhlp2UUIDPattern.MatchString(p.ExecutionID) || !jhlp2UUIDPattern.MatchString(p.BuildJobID) ||
		!jhlp2UUIDPattern.MatchString(p.BuildAttemptID) || !jhlp2UUIDPattern.MatchString(p.WorkspaceID) {
		return fmt.Errorf("PERMIT_PAYLOAD_INVALID")
	}
	if !jhlp2Opaque.MatchString(p.HostID) || !jhlp2Opaque.MatchString(p.WorkerID) || !jhlp2Opaque.MatchString(p.WorkerBootID) || !jhlp2KeyID.MatchString(p.KeyID) ||
		!jhlp2Digest.MatchString(p.PolicyDigestHex) {
		return fmt.Errorf("PERMIT_PAYLOAD_INVALID")
	}
	generation, err := strconv.ParseUint(p.Generation, 10, 64)
	if err != nil || generation == 0 || generation > math.MaxInt64 || strconv.FormatUint(generation, 10) != p.Generation {
		return fmt.Errorf("PERMIT_GENERATION_INVALID")
	}
	expires, err := strconv.ParseUint(p.ExpiresAtUnixSeconds, 10, 64)
	if err != nil || expires == 0 || expires > jhlp2MaxUnixSeconds || strconv.FormatUint(expires, 10) != p.ExpiresAtUnixSeconds {
		return fmt.Errorf("PERMIT_EXPIRY_INVALID")
	}
	return nil
}

func appendJHLP2Text(dst []byte, value string) ([]byte, error) {
	if len(value) == 0 || len(value) > math.MaxUint16 || strings.IndexByte(value, 0) >= 0 {
		return nil, fmt.Errorf("PERMIT_FIELD_LENGTH_INVALID")
	}
	var size [2]byte
	binary.BigEndian.PutUint16(size[:], uint16(len(value)))
	dst = append(dst, size[:]...)
	dst = append(dst, value...)
	return dst, nil
}

func appendJHLP2Uint64(dst []byte, value string) ([]byte, error) {
	n, err := strconv.ParseUint(value, 10, 64)
	if err != nil || strconv.FormatUint(n, 10) != value {
		return nil, fmt.Errorf("PERMIT_INTEGER_INVALID")
	}
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], n)
	return append(dst, b[:]...), nil
}

func CanonicalizeLaunchPermitV2(p LaunchPermitV2Payload) ([]byte, error) {
	if err := validJHLP2(p); err != nil {
		return nil, err
	}
	data := append([]byte(nil), jhlp2Magic...)
	var err error
	for _, value := range []string{p.GrantID, p.HostID, p.WorkerID, p.WorkerBootID, p.AgentInstanceID, p.HostBootID, p.ExecutionID, p.BuildJobID, p.BuildAttemptID} {
		data, err = appendJHLP2Text(data, value)
		if err != nil {
			return nil, err
		}
	}
	data, err = appendJHLP2Uint64(data, p.Generation)
	if err != nil {
		return nil, err
	}
	data, err = appendJHLP2Text(data, p.WorkspaceID)
	if err != nil {
		return nil, err
	}
	policy, _ := hex.DecodeString(p.PolicyDigestHex)
	data = append(data, policy...)
	data, err = appendJHLP2Text(data, p.KeyID)
	if err != nil {
		return nil, err
	}
	data, err = appendJHLP2Uint64(data, p.ExpiresAtUnixSeconds)
	if err != nil {
		return nil, err
	}
	if len(data) > jhlp2MaxCanonicalBytes {
		return nil, fmt.Errorf("PERMIT_PAYLOAD_TOO_LARGE")
	}
	return data, nil
}

func DigestLaunchPermitV2(p LaunchPermitV2Payload) ([]byte, error) {
	canonical, err := CanonicalizeLaunchPermitV2(p)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(canonical)
	return sum[:], nil
}

func VerifyLaunchPermitV2(permit LaunchPermitV2, keys map[string]ed25519.PublicKey, now time.Time, expectedDigestHex string) error {
	if err := VerifyLaunchPermitV2Signature(permit, keys, expectedDigestHex); err != nil {
		return err
	}
	expires, _ := strconv.ParseUint(permit.Payload.ExpiresAtUnixSeconds, 10, 64)
	if expires <= uint64(now.UTC().Unix()) {
		return fmt.Errorf("PERMIT_EXPIRED")
	}
	return nil
}

func VerifyLaunchPermitV2Signature(permit LaunchPermitV2, keys map[string]ed25519.PublicKey, expectedDigestHex string) error {
	if err := validJHLP2(permit.Payload); err != nil {
		return err
	}
	if !jhlp2Digest.MatchString(permit.DigestHex) || (expectedDigestHex != "" && permit.DigestHex != expectedDigestHex) {
		return fmt.Errorf("PERMIT_DIGEST_INVALID")
	}
	canonical, err := CanonicalizeLaunchPermitV2(permit.Payload)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(canonical)
	if subtle.ConstantTimeCompare([]byte(hex.EncodeToString(digest[:])), []byte(permit.DigestHex)) != 1 {
		return fmt.Errorf("PERMIT_DIGEST_MISMATCH")
	}
	sig, err := base64.RawURLEncoding.DecodeString(permit.SignatureBase64URL)
	if err != nil || len(sig) != ed25519.SignatureSize || base64.RawURLEncoding.EncodeToString(sig) != permit.SignatureBase64URL {
		return fmt.Errorf("PERMIT_SIGNATURE_INVALID")
	}
	key := keys[permit.Payload.KeyID]
	if len(key) != ed25519.PublicKeySize {
		return fmt.Errorf("PERMIT_KEY_ID_UNKNOWN")
	}
	message := append(append([]byte(nil), jhlp2SignDomain...), canonical...)
	if !ed25519.Verify(key, message, sig) {
		return fmt.Errorf("PERMIT_SIGNATURE_INVALID")
	}
	return nil
}
