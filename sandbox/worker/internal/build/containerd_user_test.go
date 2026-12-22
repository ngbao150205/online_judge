package build

import "testing"

func TestBuildOCISpecProcessUser(t *testing.T) {
	prep := RuntimePrepareSpec{
		Attempt: AttemptIdentity{
			ExecutionID:    "11111111-1111-4111-8111-111111111111",
			BuildAttemptID: "22222222-2222-4222-8222-222222222222",
			Generation:     1,
		},
		ReadOnlyRootFS: true,
		DisableNetwork: true,
		MemoryLimitMiB: 256,
		PidsLimit:      64,
	}

	spec, err := BuildOCISpec(prep, Input{}, "docker.io/library/gcc:14", "/tmp/ws")
	if err != nil || spec.User != nil {
		t.Fatalf("default BuildOCISpec = (user=%+v, err=%v), want (nil, nil)", spec.User, err)
	}

	spec, err = BuildOCISpec(prep, Input{ProcessUID: 1001, ProcessGID: 1002}, "docker.io/library/gcc:14", "/tmp/ws")
	if err != nil || spec.User == nil || spec.User.UID != 1001 || spec.User.GID != 1002 {
		t.Fatalf("non-root BuildOCISpec = (user=%+v, err=%v), want (1001:1002, nil)", spec.User, err)
	}

	if _, err := BuildOCISpec(prep, Input{ProcessUID: 1001}, "docker.io/library/gcc:14", "/tmp/ws"); err == nil {
		t.Fatalf("expected partial ProcessUID without ProcessGID to fail")
	}
	if _, err := BuildOCISpec(prep, Input{ProcessGID: 1002}, "docker.io/library/gcc:14", "/tmp/ws"); err == nil {
		t.Fatalf("expected partial ProcessGID without ProcessUID to fail")
	}
}
