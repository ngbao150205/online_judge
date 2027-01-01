package main

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"syscall"
)

const buildScratchQuotaExceeded = "BUILD_SCRATCH_QUOTA_EXCEEDED"

// The authenticated Host Agent associates this evidence with the workspace
// returned by AcquireWorkspace. Compiler diagnostics never supply it.
type workspaceQuotaEvidence struct {
	Verified       bool   `json:"verified"`
	EffectiveBytes string `json:"effectiveBytes"`
	QgroupIdentity string `json:"qgroupIdentity"`
}

type scratchQuotaExceededError struct {
	cause error
}

func (e *scratchQuotaExceededError) Error() string {
	return buildScratchQuotaExceeded + ": " + e.cause.Error()
}

func (e *scratchQuotaExceededError) Unwrap() error { return e.cause }

func classifyWorkspaceSourceError(err error, quota workspaceQuotaEvidence) error {
	if !quota.Verified || !errors.Is(err, syscall.EDQUOT) || errors.Is(err, syscall.ENOSPC) {
		return err
	}
	limit, limitErr := strconv.ParseUint(quota.EffectiveBytes, 10, 64)
	idText, leaf := strings.CutPrefix(quota.QgroupIdentity, "0/")
	id, idErr := strconv.ParseUint(idText, 10, 64)
	if limitErr != nil || limit == 0 || !leaf || idErr != nil || id == 0 {
		return err
	}
	return &scratchQuotaExceededError{cause: err}
}

func wrapSourceStageError(operation string, err error) error {
	if err == nil {
		return nil
	}
	return fmt.Errorf("%s staged source file: %w", operation, err)
}
