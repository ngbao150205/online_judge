package main

import (
	"crypto/sha256"
	"encoding/hex"
	"testing"
	"time"
)

func validTestConfig() config {
	return config{
		target:              "127.0.0.1:9443",
		serverName:          "localhost",
		caFile:              "/tmp/ca.pem",
		certFile:            "/tmp/worker.pem",
		keyFile:             "/tmp/worker.key",
		hostAgentSocket:     "/run/host-agent.sock",
		workerID:            "worker-1",
		bootID:              "boot-1",
		hostID:              "host-1",
		profile:             "cpp20",
		capability:          "build.cpp20",
		maxSlots:            1,
		leaseRenewInterval:  10 * time.Second,
		shutdownTimeout:     5 * time.Second,
		hostAgentTimeout:    150 * time.Second,
		quotaPolicy:         "default",
		workspaceQuotaBytes: 134217728,
		resourcePolicyID:    "default",
	}
}

func TestValidateConfig(t *testing.T) {
	if err := validateConfig(validTestConfig()); err != nil {
		t.Fatalf("expected valid config, got error: %v", err)
	}

	missingSocket := validTestConfig()
	missingSocket.hostAgentSocket = ""
	if err := validateConfig(missingSocket); err == nil {
		t.Fatal("expected error when host-agent-socket is empty")
	}

	zeroSlots := validTestConfig()
	zeroSlots.maxSlots = 0
	if err := validateConfig(zeroSlots); err == nil {
		t.Fatal("expected error when max-slots is 0")
	}

	zeroQuota := validTestConfig()
	zeroQuota.workspaceQuotaBytes = 0
	if err := validateConfig(zeroQuota); err == nil {
		t.Fatal("expected error when workspace-quota-bytes is 0")
	}

	emptyPolicy := validTestConfig()
	emptyPolicy.quotaPolicy = ""
	if err := validateConfig(emptyPolicy); err == nil {
		t.Fatal("expected error when quota-policy is empty")
	}

	emptyResPolicy := validTestConfig()
	emptyResPolicy.resourcePolicyID = ""
	if err := validateConfig(emptyResPolicy); err == nil {
		t.Fatal("expected error when resource-policy-id is empty")
	}
}

func TestVerifySourceDigest(t *testing.T) {
	payload := []byte("int main() { return 0; }")
	sum := sha256.Sum256(payload)
	want := hex.EncodeToString(sum[:])

	got, err := verifySourceDigest(payload, want)
	if err != nil {
		t.Fatalf("expected digest match, got error: %v", err)
	}
	if got != want {
		t.Fatalf("got hash %s, want %s", got, want)
	}

	if _, err := verifySourceDigest(payload, "deadbeef"); err == nil {
		t.Fatal("expected mismatch error for wrong digest")
	}
}

func TestBuildBackendInputAndHostAgentClient(t *testing.T) {
	if _, err := newHostAgentClient("", "worker-1", time.Second); err == nil {
		t.Fatal("expected error when socket path is empty")
	}
	if _, err := newHostAgentClient("/tmp/ha.sock", "", time.Second); err == nil {
		t.Fatal("expected error when worker id is empty")
	}
	client, err := newHostAgentClient("/tmp/ha.sock", "worker-1", 2*time.Second)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if client.workerID != "worker-1" || client.socketPath != "/tmp/ha.sock" {
		t.Fatalf("unexpected client state: %+v", client)
	}
}
