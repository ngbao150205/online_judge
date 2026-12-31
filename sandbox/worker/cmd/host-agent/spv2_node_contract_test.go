package main

import (
	"strings"
	"testing"

	"kltn-worker/internal/build"
)

func TestSPV2NodeHostAgentContract(t *testing.T) {
	resources := build.ResourcePolicy{PIDsLimit: 128, DiskLimitMiB: 128}
	profiles, err := configuredNodeProfiles("", resources)
	if err != nil || len(profiles) != 0 {
		t.Fatalf("unexpected default Node profiles: %v, %v", profiles, err)
	}
	for _, bad := range []string{"node:24", "node@sha256:invalid"} {
		if _, err := configuredNodeProfiles(bad, resources); err == nil {
			t.Fatalf("accepted unpinned image %q", bad)
		}
	}
	digest := "sha256:" + strings.Repeat("a", 64)
	ref := "registry.example.test/node@" + digest
	profiles, err = configuredNodeProfiles(ref, resources)
	if err != nil || len(profiles) != 2 {
		t.Fatalf("Node profile configuration failed: %v", err)
	}
	for _, tc := range []struct{ language, path, profile string }{
		{"javascript", "main.js", "linux-amd64-node24-js"},
		{"typescript", "main.ts", "linux-amd64-node24-ts59"},
	} {
		got, err := sourceRelativePathForLanguage(tc.language)
		if err != nil || got != tc.path {
			t.Fatalf("source=%q err=%v", got, err)
		}
		found := false
		for _, p := range profiles {
			if p.Key.Language != tc.language {
				continue
			}
			found = true
			if p.Key.Profile != tc.profile || p.Key.Platform != "linux/amd64" ||
				p.SourceFilename != tc.path || p.ImageReference != ref ||
				p.ImageDigest != digest || p.RuntimeDigest != digest ||
				p.Resources.PIDsLimit != 64 || p.Resources.DiskLimitMiB != 96 {
				t.Fatalf("unexpected Node profile: %+v", p)
			}
		}
		if !found {
			t.Fatalf("missing Node profile %q", tc.profile)
		}
	}
}
