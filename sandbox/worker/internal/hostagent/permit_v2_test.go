package hostagent

import (
	"crypto/ed25519"
	"encoding/hex"
	"testing"
	"time"
)

func TestLaunchPermitV2RecoveredCrossLanguageVector(t *testing.T) {
	payload := LaunchPermitV2Payload{
		FormatVersion: 2, GrantID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", HostID: "host-01", WorkerID: "worker-01", WorkerBootID: "boot-01",
		AgentInstanceID: "11111111-1111-4111-8111-111111111111", HostBootID: "22222222-2222-4222-8222-222222222222",
		ExecutionID: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", BuildJobID: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
		BuildAttemptID: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", Generation: "7", WorkspaceID: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
		PolicyDigestHex: "abababababababababababababababababababababababababababababababab", KeyID: "test-v2-1", ExpiresAtUnixSeconds: "2000000123",
	}
	canonical, err := CanonicalizeLaunchPermitV2(payload)
	if err != nil {
		t.Fatal(err)
	}
	if len(canonical) != 374 {
		t.Fatalf("canonical length = %d, want 374", len(canonical))
	}
	digest, err := DigestLaunchPermitV2(payload)
	if err != nil {
		t.Fatal(err)
	}
	if got := hex.EncodeToString(digest); got != "682b436d48dc749a60ae53ff2da0e658c61ef8029592cea120b1f009a4b6f768" {
		t.Fatalf("digest = %s", got)
	}
	seed, _ := hex.DecodeString("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
	privateKey := ed25519.NewKeyFromSeed(seed)
	publicKey := privateKey.Public().(ed25519.PublicKey)
	if got := hex.EncodeToString(publicKey); got != "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a" {
		t.Fatalf("public key = %s", got)
	}
	message := append(append([]byte(nil), jhlp2SignDomain...), canonical...)
	signature := ed25519.Sign(privateKey, message)
	wantSignature, _ := hex.DecodeString("d7bce2e980794526015280eb84e90d3e0cf4353dbbfe58efb0eec95048c37e7c6039e3b6f253b19db42d7e3b8c847da83897dedf27d2e3037884288c9174d60c")
	if string(signature) != string(wantSignature) {
		t.Fatalf("signature = %x", signature)
	}
	permit := LaunchPermitV2{Payload: payload, DigestHex: hex.EncodeToString(digest), SignatureBase64URL: "17zi6YB5RSYBUoDrhOkNPgz0NT27_ljvsO7JUEjDfnxgOeO28lOxnbQtfjuMhH2oOJfe3yfS4wN4hCiMkXTWDA"}
	keys := map[string]ed25519.PublicKey{"test-v2-1": publicKey}
	if err := VerifyLaunchPermitV2(permit, keys, time.Unix(1_900_000_000, 0), permit.DigestHex); err != nil {
		t.Fatalf("valid vector rejected: %v", err)
	}
	permit.Payload.FormatVersion = 1
	if err := VerifyLaunchPermitV2Signature(permit, keys, permit.DigestHex); err == nil {
		t.Fatal("cross-version payload substitution accepted")
	}
}
