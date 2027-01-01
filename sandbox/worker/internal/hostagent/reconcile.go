package hostagent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"

	"kltn-worker/internal/build"
)

// ContainerCleaner verifies that a container/task from a previous incarnation
// has been terminated and deleted. Implementations must fail closed on unknown errors.
type ContainerCleaner interface {
	EnsureContainerAbsent(ctx context.Context, containerID string) error
}

type ReconcileConfig struct {
	ContainerCleaner ContainerCleaner
	ScratchProvider  build.ScratchWorkspaceProvider
}

// ReconcileStartup resolves recoverable local runs/workspaces recorded before a crash
// and transitions journal reconciliation_ready to 1 once all workspaces and runs are
// resolved. Any pending command_entries are returned with err == nil so CommandLoop
// resumes their ack/settlement immediately after activation without deadlocking.
func ReconcileStartup(ctx context.Context, j *Journal, cfg ReconcileConfig) (PendingReconciliation, error) {
	if j == nil {
		return PendingReconciliation{}, ErrInvalidConfiguration
	}
	if err := j.MarkReconciliationNotReady(ctx); err != nil {
		return PendingReconciliation{}, err
	}

	pending, err := j.ReconciliationPending(ctx)
	if err != nil {
		return PendingReconciliation{}, err
	}

	for _, run := range pending.Runs {
		switch {
		case run.ContainerID == "" && run.State == RunStatePendingLaunch && run.GrantID == "":
			sum := sha256.Sum256([]byte("recovery-no-launch\x00" + run.RunID))
			run.State = RunStateAborted
			run.TerminationVerified = true
			run.ResultDigest = hex.EncodeToString(sum[:])
			run.ArtifactDisposition = "NOT_REQUIRED"
			run.FailureCode = "RECOVERED_NO_LAUNCH"
			_ = j.UpsertRun(ctx, run)
		case run.ContainerID != "" && cfg.ContainerCleaner != nil:
			if err := cfg.ContainerCleaner.EnsureContainerAbsent(ctx, run.ContainerID); err == nil {
				sum := sha256.Sum256([]byte("recovery-container-absent\x00" + run.RunID + "\x00" + run.ContainerID))
				run.State = RunStateSystemError
				run.TerminationVerified = true
				run.ResultDigest = hex.EncodeToString(sum[:])
				run.ArtifactDisposition = "NOT_REQUIRED"
				run.FailureCode = "RECOVERED_AFTER_CRASH"
				_ = j.UpsertRun(ctx, run)
			}
		}
	}

	pending, err = j.ReconciliationPending(ctx)
	if err != nil {
		return PendingReconciliation{}, err
	}
	blockedWorkspaces := make(map[string]struct{}, len(pending.Runs))
	for _, run := range pending.Runs {
		blockedWorkspaces[run.WorkspaceID] = struct{}{}
	}

	for _, ws := range pending.Workspaces {
		if _, blocked := blockedWorkspaces[ws.WorkspaceID]; blocked {
			continue
		}
		if cfg.ScratchProvider != nil && isRecoverableBtrfsScratchWorkspace(ws) {
			owner := attemptOwnerKey{
				workerID:       ws.WorkerID,
				executionID:    ws.ExecutionID,
				buildAttemptID: ws.BuildAttemptID,
				generation:     ws.Generation,
			}
			sw := build.ScratchWorkspace{
				Path:                ws.DaemonPath,
				WorkerPath:          ws.LocalPath,
				OwnerIdentity:       attemptScratchIdentity(owner),
				AccessUID:           ws.AccessUID,
				AccessGID:           ws.AccessGID,
				QuotaEnforced:       ws.QuotaEnforced,
				EffectiveLimitBytes: ws.EffectiveLimitBytes,
				QgroupIdentity:      ws.ScratchQgroup,
			}
			err := cfg.ScratchProvider.Release(ctx, sw)
			if err != nil && ws.State == WorkspaceStateReleasing {
				if verifier, ok := cfg.ScratchProvider.(interface {
					ConfirmReleased(context.Context, build.ScratchWorkspace) error
				}); ok {
					err = verifier.ConfirmReleased(ctx, sw)
				}
			}
			if err == nil {
				cleanupRef := "recovery:btrfs:" + strings.ReplaceAll(ws.ScratchQgroup, "/", "-") + ":removed"
				_ = j.MarkWorkspaceReleased(ctx, ws.WorkspaceID, cleanupRef)
			}
		}
	}

	if err := j.TryMarkReconciliationReady(ctx); err != nil {
		rem, _ := j.ReconciliationPending(ctx)
		return rem, err
	}
	rem, _ := j.ReconciliationPending(ctx)
	return rem, nil
}

func isRecoverableBtrfsScratchWorkspace(ws JournalWorkspace) bool {
	return (ws.QuotaPolicy == "BTRFS_QGROUP" || ws.QuotaPolicy == "default") &&
		ws.LocalPath != "" &&
		ws.DaemonPath != "" &&
		ws.ScratchQgroup != "" &&
		ws.QuotaEnforced &&
		ws.EffectiveLimitBytes > 0
}

// DescribePending formats a concise summary for startup logs.
func DescribePending(p PendingReconciliation) string {
	var parts []string
	if len(p.Workspaces) > 0 {
		parts = append(parts, fmt.Sprintf("workspaces=%d", len(p.Workspaces)))
	}
	if len(p.Runs) > 0 {
		parts = append(parts, fmt.Sprintf("runs=%d", len(p.Runs)))
	}
	if len(p.Commands) > 0 {
		parts = append(parts, fmt.Sprintf("commands=%d", len(p.Commands)))
	}
	if len(parts) == 0 {
		return "clean"
	}
	return strings.Join(parts, ",")
}
