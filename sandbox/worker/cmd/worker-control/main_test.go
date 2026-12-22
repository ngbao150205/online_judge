package main

import (
	"regexp"
	"testing"
)

func TestProcessBootIDsAreFreshUUIDs(t *testing.T) {
	first, second := newUUID(), newUUID()
	if first == second {
		t.Fatal("boot UUIDs must be unique")
	}
	pattern := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	if !pattern.MatchString(first) || !pattern.MatchString(second) {
		t.Fatalf("invalid UUIDs: %q %q", first, second)
	}
}

func TestReadConfigRequiresProvisionedIdentityAndTLSFiles(t *testing.T) {
	t.Setenv("WORKER_ID", "test-worker")
	t.Setenv("WORKER_HOST_IDENTITY", "host-test")
	t.Setenv("WORKER_POOL", "BUILD")
	t.Setenv("WORKER_PROFILE", "linux-amd64")
	t.Setenv("WORKER_GRPC_TARGET", "backend:5002")
	t.Setenv("WORKER_GRPC_SERVER_NAME", "backend")
	t.Setenv("WORKER_CLIENT_CERT_FILE", "/run/cert.pem")
	t.Setenv("WORKER_CLIENT_KEY_FILE", "/run/key.pem")
	t.Setenv("WORKER_SERVER_CA_FILE", "/run/ca.pem")
	t.Setenv("WORKER_CAPABILITIES_JSON", `["cpp"]`)
	t.Setenv("WORKER_MAX_SLOTS", "2")
	cfg, err := readConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.workerID != "test-worker" || cfg.pool != "BUILD" || cfg.capacity.GetMaxSlots() != 2 {
		t.Fatalf("unexpected config: %+v", cfg)
	}
	t.Setenv("WORKER_MAX_SLOTS", "not-a-number")
	if _, err := readConfig(); err == nil {
		t.Fatal("invalid capacity must be rejected")
	}
	t.Setenv("WORKER_POOL", "UNKNOWN")
	if _, err := readConfig(); err == nil {
		t.Fatal("unprovisioned pool must be rejected")
	}
}
