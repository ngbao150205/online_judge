package main

import (
	"errors"
	"fmt"

	workerv1 "kltn-worker/gen/judge/worker/v1"
)

// validateBuildReportReceipt distinguishes a committed successful
// outcome, a committed failure, and an unconfirmed protocol response.
func validateBuildReportReceipt(
	reported workerv1.BuildResultStatus,
	resp *workerv1.ReportBuildResultResponse,
) (bool, error) {
	if resp == nil {
		return false, errors.New("BUILD_REPORT_RESPONSE_MISSING")
	}

	disposition := resp.GetDisposition()
	if disposition != workerv1.MessageDisposition_ACCEPTED &&
		disposition != workerv1.MessageDisposition_DUPLICATE {
		return false, &reportRejectedError{
			disposition:   disposition,
			safeErrorCode: resp.GetSafeErrorCode(),
		}
	}

	artifact := resp.GetArtifactLifecycle()
	job := resp.GetBuildJobStatus()

	switch reported {
	case workerv1.BuildResultStatus_BUILD_RESULT_SUCCEEDED:
		if artifact == "READY" && job == "SUCCEEDED" &&
			resp.GetSafeErrorCode() == "" {
			return true, nil
		}

	case workerv1.BuildResultStatus_BUILD_RESULT_COMPILE_ERROR,
		workerv1.BuildResultStatus_BUILD_RESULT_TIMEOUT,
		workerv1.BuildResultStatus_BUILD_RESULT_SYSTEM_ERROR,
		workerv1.BuildResultStatus_BUILD_RESULT_CONFIGURATION_ERROR:
		// A failure report cannot confirm a successful artifact.

	default:
		return false, errors.New("BUILD_REPORT_STATUS_INVALID")
	}

	if artifact == "FAILED" && job == "FAILED" {
		return false, nil
	}

	return false, fmt.Errorf(
		"BUILD_REPORT_STATE_MISMATCH: artifact=%q job=%q",
		artifact, job,
	)
}
