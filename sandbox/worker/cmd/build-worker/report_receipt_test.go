package main

import (
	"testing"

	workerv1 "kltn-worker/gen/judge/worker/v1"
)

func TestValidateBuildReportReceipt(t *testing.T) {
	success := workerv1.BuildResultStatus_BUILD_RESULT_SUCCEEDED
	failure := workerv1.BuildResultStatus_BUILD_RESULT_COMPILE_ERROR
	accepted := workerv1.MessageDisposition_ACCEPTED
	duplicate := workerv1.MessageDisposition_DUPLICATE

	cases := []struct {
		name        string
		reported    workerv1.BuildResultStatus
		disposition workerv1.MessageDisposition
		artifact    string
		job         string
		wantSuccess bool
		wantError   bool
	}{
		{"success", success, accepted, "READY", "SUCCEEDED", true, false},
		{"success replay", success, duplicate, "READY", "SUCCEEDED", true, false},
		{"compile failure", failure, accepted, "FAILED", "FAILED", false, false},
		{"integrity failure", success, accepted, "FAILED", "FAILED", false, false},
		{"failure replay", failure, duplicate, "FAILED", "FAILED", false, false},
		{"wrong job", success, accepted, "READY", "RUNNING", false, true},
		{"wrong artifact", success, accepted, "BUILDING", "SUCCEEDED", false, true},
		{"empty state", success, accepted, "", "", false, true},
		{"failure claims success", failure, accepted, "READY", "SUCCEEDED", false, true},
		{"invalid duplicate", success, duplicate, "READY", "FAILED", false, true},
		{"rejected", success, workerv1.MessageDisposition_REJECTED, "BUILDING", "RUNNING", false, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := &workerv1.ReportBuildResultResponse{
				Disposition:       tc.disposition,
				ArtifactLifecycle: tc.artifact,
				BuildJobStatus:    tc.job,
			}

			got, err := validateBuildReportReceipt(tc.reported, resp)

			if got != tc.wantSuccess || (err != nil) != tc.wantError {
				t.Fatalf("success=%v error=%v", got, err)
			}

			if tc.wantError {
				action, _ := classifyAttemptResult(nil, err)
				if action == sqsActionDelete {
					t.Fatal("invalid response must not delete message")
				}
			}
		})
	}

	if _, err := validateBuildReportReceipt(success, nil); err == nil {
		t.Fatal("nil response must fail closed")
	}
}
