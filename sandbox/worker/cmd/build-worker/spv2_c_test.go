package main

import "testing"

func TestSPV2CWorkerContract(t *testing.T) {
	source, err := sourceRelativePathForLanguage("c")
	if err != nil || source != "main.c" {
		t.Fatalf("source=%q err=%v", source, err)
	}
	artifact, err := expectedArtifactRelPath("c")
	if err != nil || artifact != "solution" {
		t.Fatalf("artifact=%q err=%v", artifact, err)
	}
	row := validEnvelopeMap()
	row["language"] = "c"
	row["toolchainProfile"] = "linux-amd64-c-gcc14"
	row["targetPlatform"] = "linux/amd64"
	attrs := validAttrs(row["eventId"].(string))
	if _, err := parseAndValidateBuildCommand(mustJSON(t, row), attrs); err != nil {
		t.Fatal(err)
	}
	row["targetPlatform"] = "linux/arm64"
	if _, err := parseAndValidateBuildCommand(mustJSON(t, row), attrs); err == nil {
		t.Fatal("ARM64 C command accepted")
	}
	row["targetPlatform"] = "linux/amd64"
	row["toolchainProfile"] = "linux-amd64-cpp-gcc14"
	if _, err := parseAndValidateBuildCommand(mustJSON(t, row), attrs); err == nil {
		t.Fatal("cross-profile C command accepted")
	}
}
