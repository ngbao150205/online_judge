package build

import "testing"

func TestBuildOCISpecProcessUser(t *testing.T) {
	resources := containerdTestResources(256, 64, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"main.cpp", "-o", "solution"}, nil)

	workspace := t.TempDir()
	input.ProcessUID = 0
	input.ProcessGID = 0
	if _, err := BuildOCISpec(prep, input, containerdTestImage, workspace); err == nil {
		t.Fatalf("expected BuildOCISpec with zero ProcessUID/ProcessGID to fail")
	}

	input.ProcessUID = 1001
	input.ProcessGID = 1002
	spec, err := BuildOCISpec(prep, input, containerdTestImage, workspace)
	if err != nil || spec.User == nil || spec.User.UID != 1001 || spec.User.GID != 1002 {
		t.Fatalf("non-root BuildOCISpec = (user=%+v, err=%v), want (1001:1002, nil)", spec.User, err)
	}

	input.ProcessUID = 1001
	input.ProcessGID = 0
	if _, err := BuildOCISpec(prep, input, containerdTestImage, workspace); err == nil {
		t.Fatalf("expected partial ProcessUID without ProcessGID to fail")
	}
	input.ProcessUID = 0
	input.ProcessGID = 1002
	if _, err := BuildOCISpec(prep, input, containerdTestImage, workspace); err == nil {
		t.Fatalf("expected partial ProcessGID without ProcessUID to fail")
	}
}
