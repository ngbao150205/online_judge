package hostagent

import (
	"context"
	"errors"
	"fmt"
	"time"
)

type pregrantWorkspaceSettler interface {
	SettlePregrantWorkspace(context.Context, string, JournalWorkspace) error
}

func (c *BackendControlClient) SettlePregrantWorkspace(ctx context.Context, epoch string, workspace JournalWorkspace) error {
	body := map[string]string{
		"agentInstanceId": c.identity.InstanceIdentity(), "hostBootId": c.identity.BootIdentity(),
		"fencingEpoch": epoch, "executionId": workspace.ExecutionID, "buildJobId": workspace.BuildJobID,
		"buildAttemptId": workspace.BuildAttemptID, "generation": workspace.Generation,
		"workspaceAuthorizationId": workspace.AuthorizationID, "workspaceId": workspace.WorkspaceID,
		"workerId": workspace.WorkerID, "cleanupReference": workspace.CleanupEvidenceRef,
	}
	var response struct {
		SettlementEvidenceID string `json:"settlementEvidenceId"`
		Replayed             bool   `json:"replayed"`
	}
	if err := c.post(ctx, "/internal/host-agent/v1/workspaces/settle-pregrant", body, &response); err != nil {
		return err
	}
	if response.SettlementEvidenceID != "pregrant-cleanup:"+workspace.AuthorizationID {
		return errors.New("HOST_AGENT_BACKEND_RESPONSE_INVALID")
	}
	return nil
}

// Released workspaces act as a durable outbox. Grant-backed workspaces retain
// their original settlement protocol. Never publish before cleanup verification.
func (j *Journal) pendingPregrantCleanup(ctx context.Context, after string) ([]JournalWorkspace, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return nil, ErrJournalClosed
	}
	rows, err := j.db.QueryContext(ctx, `
		SELECT workspace_id, worker_id, execution_id, build_job_id, build_attempt_id, generation,
		       worker_boot_id, authorization_id, local_path, daemon_path, worker_path,
		       quota_policy, requested_limit_bytes, toolchain_policy,
		       access_uid, access_gid, effective_limit_bytes, quota_enforced,
		       scratch_subvolume_id, scratch_qgroup, state, state_version, cleanup_verified, cleanup_evidence_ref,
		       COALESCE(cleanup_verified_at_ns, 0), created_at_ns, updated_at_ns
		FROM workspace_entries w
		WHERE state = 'RELEASED' AND cleanup_verified = 1 AND authorization_id <> '' AND w.workspace_id > ?
		  AND NOT EXISTS (SELECT 1 FROM run_entries r WHERE r.workspace_id = w.workspace_id AND r.grant_id <> '')
		  AND NOT EXISTS (SELECT 1 FROM pregrant_cleanup_receipts a WHERE a.workspace_id = w.workspace_id)
		ORDER BY workspace_id LIMIT 16
	`, after)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var pending []JournalWorkspace
	for rows.Next() {
		ws, err := scanWorkspace(rows)
		if err != nil {
			return nil, err
		}
		pending = append(pending, ws)
	}
	return pending, rows.Err()
}

func (j *Journal) acknowledgePregrantCleanup(ctx context.Context, workspaceID string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return ErrJournalClosed
	}
	_, err := j.db.ExecContext(ctx, "INSERT OR IGNORE INTO pregrant_cleanup_receipts (workspace_id) VALUES (?)", workspaceID)
	return err
}

func (l *ControlLifecycle) publishPregrantCleanup(ctx context.Context, client pregrantWorkspaceSettler, epoch string, onError func(error)) {
	report := func(err error) {
		if onError != nil && ctx.Err() == nil {
			onError(err)
		}
	}
	ticker := time.NewTicker(l.commandPollInterval)
	defer ticker.Stop()
	var after string
	for ctx.Err() == nil {
		pending, err := l.journal.pendingPregrantCleanup(ctx, after)
		if err != nil {
			report(fmt.Errorf("load verified pre-grant cleanup: %w", err))
		}
		if len(pending) == 0 {
			after = ""
		}
		for _, ws := range pending {
			after = ws.WorkspaceID
			if err := client.SettlePregrantWorkspace(ctx, epoch, ws); err != nil {
				report(fmt.Errorf("publish verified pre-grant cleanup: %w", err))
				continue
			}
			if err := l.journal.acknowledgePregrantCleanup(ctx, ws.WorkspaceID); err != nil {
				report(fmt.Errorf("acknowledge verified pre-grant cleanup: %w", err))
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
