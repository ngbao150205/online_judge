package hostagent

import (
	"encoding/json"
	"io"
	"testing"

	"kltn-worker/internal/build"
)

type trackingStagedArtifact struct {
	closed   bool
	metadata build.StagedArtifactMetadata
}

func (a *trackingStagedArtifact) Read(_ []byte) (int, error)             { return 0, io.EOF }
func (a *trackingStagedArtifact) Close() error                           { a.closed = true; return nil }
func (a *trackingStagedArtifact) Metadata() build.StagedArtifactMetadata { return a.metadata }
func (a *trackingStagedArtifact) MarshalJSON() ([]byte, error)           { return json.Marshal(a.metadata) }

func TestClassifySandboxResultStrictD2B2(t *testing.T) {
	exitZero := 0
	exitSigsegv := 139
	exitOne := 1

	tests := []struct {
		name            string
		res             build.SandboxResult
		wantStatus      string
		wantFailureCode string
		wantDisposition string
	}{
		{
			name: "created and delete failed is unresolved",
			res: build.SandboxResult{
				Evidence:          build.TerminationEvidence{CleanupFailureCode: "CONTAINERD_DELETE_FAILED"},
				ContainerEvidence: build.ContainerEvidence{Created: true, Removed: false, CleanupFailureCode: "CONTAINERD_DELETE_FAILED"},
			},
			wantStatus:      "UNRESOLVED",
			wantFailureCode: "BUILD_RUN_UNRESOLVED",
			wantDisposition: "NOT_REQUIRED",
		},
		{
			name: "wait failure even after removal is unresolved",
			res: build.SandboxResult{
				Evidence: build.TerminationEvidence{
					ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
					ProcessGroupGone: true, WaitFailureCode: "WAIT_FAILED", ExitCode: &exitZero,
				},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
			},
			wantStatus:      "UNRESOLVED",
			wantFailureCode: "BUILD_RUN_UNRESOLVED",
			wantDisposition: "NOT_REQUIRED",
		},
		{
			name: "nonzero exit without compiler reject is system error",
			res: build.SandboxResult{
				Evidence: build.TerminationEvidence{
					ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
					ProcessGroupGone: true, ExitCode: &exitSigsegv,
				},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
			},
			wantStatus:      "SYSTEM_ERROR",
			wantFailureCode: "BUILD_PROCESS_EXIT_NONZERO",
			wantDisposition: "NOT_REQUIRED",
		},
		{
			name: "compiler rejected maps to compile error",
			res: build.SandboxResult{
				CompilerRejected: true,
				Evidence: build.TerminationEvidence{
					ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
					ProcessGroupGone: true, ExitCode: &exitOne,
				},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
			},
			wantStatus:      "COMPILE_ERROR",
			wantFailureCode: "COMPILE_ERROR",
			wantDisposition: "NOT_REQUIRED",
		},
		{
			name: "missing exit code or removed cannot succeed",
			res: build.SandboxResult{
				Evidence: build.TerminationEvidence{
					ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
					ProcessGroupGone: true,
				},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
			},
			wantStatus:      "UNRESOLVED",
			wantFailureCode: "BUILD_RUN_UNRESOLVED",
			wantDisposition: "NOT_REQUIRED",
		},
		{
			name: "complete zero exit without staged artifact fails closed",
			res: build.SandboxResult{
				Evidence: build.TerminationEvidence{
					ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
					ProcessGroupGone: true, ExitCode: &exitZero,
				},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
			},
			wantStatus:      "SYSTEM_ERROR",
			wantFailureCode: "BUILD_ARTIFACT_MISSING",
			wantDisposition: "NOT_REQUIRED",
		},
		{
			name: "complete zero exit and removed succeeds",
			res: build.SandboxResult{
				StagedArtifact: &trackingStagedArtifact{metadata: build.StagedArtifactMetadata{Kind: "EXECUTABLE", SizeBytes: 4}},
				Evidence: build.TerminationEvidence{
					ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
					ProcessGroupGone: true, ExitCode: &exitZero,
				},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
			},
			wantStatus:      "SUCCEEDED",
			wantFailureCode: "",
			wantDisposition: "STAGED",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			status, failureCode, disposition, _ := classifySandboxResult(nil, tc.res)
			if status != tc.wantStatus || failureCode != tc.wantFailureCode || disposition != tc.wantDisposition {
				t.Fatalf("got (%q, %q, %q), want (%q, %q, %q)",
					status, failureCode, disposition, tc.wantStatus, tc.wantFailureCode, tc.wantDisposition)
			}
		})
	}
}
