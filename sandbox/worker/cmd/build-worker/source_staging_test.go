package main

import (
	"errors"
	"fmt"
	"syscall"
	"testing"
)

func TestClassifyWorkspaceSourceError(t *testing.T) {
	proof := workspaceQuotaEvidence{Verified: true, EffectiveBytes: "33554432", QgroupIdentity: "0/299"}
	for _, tc := range []struct {
		name  string
		err   error
		proof workspaceQuotaEvidence
		quota bool
	}{
		{"kernel EDQUOT on write", wrapSourceStageError("write", syscall.EDQUOT), proof, true},
		{"kernel EDQUOT on sync", wrapSourceStageError("sync", syscall.EDQUOT), proof, true},
		{"kernel EDQUOT on close", wrapSourceStageError("close", syscall.EDQUOT), proof, true},
		{"host ENOSPC", syscall.ENOSPC, proof, false},
		{"ambiguous errno", errors.Join(syscall.EDQUOT, syscall.ENOSPC), proof, false},
		{"infrastructure EIO", syscall.EIO, proof, false},
		{"diagnostic text", errors.New("Disk quota exceeded: errno 122"), proof, false},
		{"unverified workspace", syscall.EDQUOT, workspaceQuotaEvidence{}, false},
		{"missing qgroup", syscall.EDQUOT, workspaceQuotaEvidence{Verified: true, EffectiveBytes: "33554432"}, false},
		{"invalid limit", syscall.EDQUOT, workspaceQuotaEvidence{Verified: true, EffectiveBytes: "none", QgroupIdentity: "0/299"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := classifyWorkspaceSourceError(fmt.Errorf("stage: %w", tc.err), tc.proof)
			var quotaErr *scratchQuotaExceededError
			if errors.As(err, &quotaErr) != tc.quota || !errors.Is(err, tc.err) {
				t.Fatalf("unexpected error or lost original cause: %v", err)
			}
			action, reason := classifyAttemptResult(nil, err)
			if action != sqsActionBackoff || (reason == buildScratchQuotaExceeded) != tc.quota {
				t.Fatalf("unexpected SQS outcome: %v %s", action, reason)
			}
		})
	}
}
