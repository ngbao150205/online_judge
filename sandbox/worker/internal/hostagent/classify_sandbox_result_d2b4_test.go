package hostagent

import (
	"context"
	"fmt"
	"testing"

	"kltn-worker/internal/build"
)

func TestClassifySandboxResultCancelledAndTimeoutD2B4(t *testing.T) {
	exit137 := 137
	tests := []struct {
		name            string
		ctxErr          error
		res             build.SandboxResult
		wantStatus      string
		wantFailureCode string
		wantDisposition string
	}{
		{
			name:   "termination_cancelled_reason_with_nil_ctxErr",
			ctxErr: nil,
			res: build.SandboxResult{
				Evidence: build.TerminationEvidence{
					ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
					ProcessGroupGone: true, ExitCode: &exit137, Reason: build.TerminationCancelled,
				},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
			},
			wantStatus: "CANCELLED", wantFailureCode: "CANCELLED", wantDisposition: "NOT_REQUIRED",
		},
		{
			name:   "wrapped_context_canceled",
			ctxErr: fmt.Errorf("runner: %w", context.Canceled),
			res: build.SandboxResult{
				Evidence: build.TerminationEvidence{
					ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
					ProcessGroupGone: true, ExitCode: &exit137,
				},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
			},
			wantStatus: "CANCELLED", wantFailureCode: "CANCELLED", wantDisposition: "NOT_REQUIRED",
		},
		{
			name:   "cancelled_with_cleanup_failure_is_unresolved",
			ctxErr: nil,
			res: build.SandboxResult{
				Evidence: build.TerminationEvidence{
					ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
					Reason: build.TerminationCancelled, CleanupFailureCode: "CONTAINERD_DELETE_FAILED",
				},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: false, CleanupFailureCode: "CONTAINERD_DELETE_FAILED"},
			},
			wantStatus: "UNRESOLVED", wantFailureCode: "BUILD_RUN_UNRESOLVED", wantDisposition: "NOT_REQUIRED",
		},
		{
			name:   "wrapped_deadline_exceeded",
			ctxErr: fmt.Errorf("runner: %w", context.DeadlineExceeded),
			res: build.SandboxResult{
				Evidence: build.TerminationEvidence{
					ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
					ProcessGroupGone: true, ExitCode: &exit137,
				},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
			},
			wantStatus: "BUILD_TIMEOUT", wantFailureCode: "BUILD_TIMEOUT", wantDisposition: "NOT_REQUIRED",
		},
		{
			name:   "wall_timeout_code_with_nil_ctxErr",
			ctxErr: nil,
			res: build.SandboxResult{
				BuildTimeoutCode: "BUILD_WALL_TIMEOUT",
				Evidence: build.TerminationEvidence{
					ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
					ProcessGroupGone: true, ExitCode: &exit137, Reason: build.TerminationBuildTimeout,
				},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
			},
			wantStatus: "BUILD_TIMEOUT", wantFailureCode: "BUILD_WALL_TIMEOUT", wantDisposition: "NOT_REQUIRED",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			status, failureCode, disposition, _ := classifySandboxResult(tc.ctxErr, tc.res)
			if status != tc.wantStatus || failureCode != tc.wantFailureCode || disposition != tc.wantDisposition {
				t.Fatalf("got (%q, %q, %q), want (%q, %q, %q)",
					status, failureCode, disposition, tc.wantStatus, tc.wantFailureCode, tc.wantDisposition)
			}
		})
	}
}
