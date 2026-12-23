package hostagent

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func newTestJournalDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "journal")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatalf("mkdir journal dir: %v", err)
	}
	return dir
}

func TestJournalBootstrapSetsNotReadyAndWALFull(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")

	j, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal: %v", err)
	}
	defer func() { _ = j.Close() }()

	mode := j.Mode()
	if mode.JournalMode != "wal" || mode.Synchronous != 2 || mode.ForeignKeys != 1 || mode.SchemaVersion != journalSchemaVersion {
		t.Fatalf("unexpected journal mode: %+v", mode)
	}
	ready, err := j.ReconciliationReady(ctx)
	if err != nil || ready {
		t.Fatalf("expected reconciliationReady=false on bootstrap, got ready=%v err=%v", ready, err)
	}
	info, err := os.Lstat(dbPath)
	if err != nil {
		t.Fatalf("lstat db: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("expected db mode 0600, got %o", info.Mode().Perm())
	}

	// Mark ready, reopen, ensure readiness resets to false again (fail-closed bootstrap).
	if err := j.TryMarkReconciliationReady(ctx); err != nil {
		t.Fatalf("TryMarkReconciliationReady: %v", err)
	}
	if err := j.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	j2, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("reopen journal: %v", err)
	}
	defer func() { _ = j2.Close() }()
	ready, err = j2.ReconciliationReady(ctx)
	if err != nil || ready {
		t.Fatalf("expected reconciliationReady=false on reopen, got ready=%v err=%v", ready, err)
	}
}

func TestJournalExclusiveLockRejectsSecondOpen(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")

	j1, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal 1: %v", err)
	}

	if _, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"}); !errors.Is(err, ErrJournalLocked) {
		t.Fatalf("expected ErrJournalLocked on concurrent open, got %v", err)
	}

	if err := j1.Close(); err != nil {
		t.Fatalf("Close 1: %v", err)
	}
	j2, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal after close: %v", err)
	}
	_ = j2.Close()
}

func TestJournalHostIdentityMismatchFailsClosed(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")

	j, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal: %v", err)
	}
	_ = j.Close()

	if _, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-02"}); !errors.Is(err, ErrJournalConflict) {
		t.Fatalf("expected ErrJournalConflict for wrong host identity, got %v", err)
	}
}

func TestJournalRecoveryInvariantsAndLifecycle(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")
	digest := strings.Repeat("a", 64)

	j, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal: %v", err)
	}

	ws := JournalWorkspace{
		WorkspaceID:         "ws-1",
		WorkerID:            "build-worker-01",
		ExecutionID:         "exec-1",
		BuildJobID:          "job-1",
		BuildAttemptID:      "att-1",
		Generation:          "1",
		WorkerBootID:        "boot-1",
		State:               WorkspaceStateReady,
		StateVersion:        1,
		QuotaPolicy:         "BTRFS_QGROUP",
		RequestedLimitBytes: "268435456",
		ToolchainPolicy:     "linux-arm64-cpp-gcc14",
	}
	if err := j.UpsertWorkspace(ctx, ws); err != nil {
		t.Fatalf("UpsertWorkspace: %v", err)
	}

	run := JournalRun{
		RunID:          "run-1",
		WorkspaceID:    "ws-1",
		WorkerID:       "build-worker-01",
		ExecutionID:    "exec-1",
		BuildAttemptID: "att-1",
		Generation:     "1",
		ContainerID:    "build-att-1-g1",
		State:          RunStateRunning,
		GrantID:        "grant-1",
	}
	if err := j.UpsertRun(ctx, run); err != nil {
		t.Fatalf("UpsertRun: %v", err)
	}

	cmd := JournalCommand{
		CommandID:      "cmd-1",
		CommandCursor:  "10",
		CommandType:    CommandTypeCancelBuild,
		ExecutionID:    "exec-1",
		BuildJobID:     "job-1",
		BuildAttemptID: "att-1",
		Generation:     "1",
		GrantID:        "grant-1",
		CancellationID: "cancel-1",
		State:          CommandStateAcknowledged,
	}
	if err := j.RecordCommand(ctx, cmd); err != nil {
		t.Fatalf("RecordCommand: %v", err)
	}
	_ = j.Close()

	// Reopen simulates crash recovery.
	j, err = OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer func() { _ = j.Close() }()

	if err := j.TryMarkReconciliationReady(ctx); !errors.Is(err, ErrReconciliationPending) {
		t.Fatalf("expected ErrReconciliationPending, got %v", err)
	}
	pending, err := j.ReconciliationPending(ctx)
	if err != nil || len(pending.Workspaces) != 1 || len(pending.Runs) != 1 || len(pending.Commands) != 1 {
		t.Fatalf("unexpected pending snapshot: %+v err=%v", pending, err)
	}

	// Cannot release workspace while run is still active.
	if err := j.MarkWorkspaceReleased(ctx, "ws-1", "btrfs:0/270:removed"); !errors.Is(err, ErrJournalInvalidTransition) {
		t.Fatalf("expected ErrJournalInvalidTransition releasing workspace with active run, got %v", err)
	}

	// Terminal run requires terminationVerified=true and valid digest.
	badRun := run
	badRun.State = RunStateCancelled
	badRun.TerminationVerified = false
	badRun.ResultDigest = digest
	if err := j.UpsertRun(ctx, badRun); !errors.Is(err, ErrJournalInvalidTransition) {
		t.Fatalf("expected ErrJournalInvalidTransition without terminationVerified, got %v", err)
	}

	// Properly terminate run, then release workspace.
	run.State = RunStateCancelled
	run.TerminationVerified = true
	run.ResultDigest = digest
	run.ArtifactDisposition = "NOT_REQUIRED"
	run.FailureCode = "CANCELLED"
	if err := j.UpsertRun(ctx, run); err != nil {
		t.Fatalf("UpsertRun cancel: %v", err)
	}
	if err := j.MarkWorkspaceReleased(ctx, "ws-1", "btrfs:0/270:removed"); err != nil {
		t.Fatalf("MarkWorkspaceReleased: %v", err)
	}
	// Released workspace cannot reopen.
	ws.State = WorkspaceStateReady
	ws.StateVersion = 99
	if err := j.UpsertWorkspace(ctx, ws); !errors.Is(err, ErrJournalInvalidTransition) {
		t.Fatalf("expected ErrJournalInvalidTransition reopening RELEASED workspace, got %v", err)
	}

	// Local resources are clean so activation readiness unlocks even while command settlement resumes.
	if err := j.TryMarkReconciliationReady(ctx); err != nil {
		t.Fatalf("expected TryMarkReconciliationReady to unlock when resources are clean, got %v", err)
	}
	stillPending, err := j.ReconciliationPending(ctx)
	if err != nil || !stillPending.ResourcesClean() || stillPending.Clean() || len(stillPending.Commands) != 1 {
		t.Fatalf("expected ResourcesClean=true and 1 pending command, got %+v err=%v", stillPending, err)
	}

	cmd.State = CommandStateSettlementReported
	cmd.EvidenceDigestHex = digest
	cmd.EvidenceReference = "run:run-1"
	cmd.ResourceCleanupVerified = true
	if err := j.RecordCommand(ctx, cmd); err != nil {
		t.Fatalf("RecordCommand settlement: %v", err)
	}
	if err := j.TryMarkReconciliationReady(ctx); err != nil {
		t.Fatalf("TryMarkReconciliationReady after full cleanup: %v", err)
	}
}

func TestJournalCursorMonotonicAndConcurrentRace(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")

	j, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal: %v", err)
	}
	defer func() { _ = j.Close() }()

	if updated, err := j.AdvanceCommandCursor(ctx, "10"); err != nil || !updated {
		t.Fatalf("advance 10: updated=%v err=%v", updated, err)
	}
	if updated, err := j.AdvanceCommandCursor(ctx, "9"); err != nil || updated {
		t.Fatalf("expected 9 not to regress 10: updated=%v err=%v", updated, err)
	}
	cur, err := j.LastCommandCursor(ctx)
	if err != nil || cur != "10" {
		t.Fatalf("expected cursor 10, got %q err=%v", cur, err)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 16)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ws := JournalWorkspace{
				WorkspaceID:    fmt.Sprintf("ws-%d", idx),
				WorkerID:       "build-worker-01",
				ExecutionID:    fmt.Sprintf("exec-%d", idx),
				BuildAttemptID: fmt.Sprintf("att-%d", idx),
				Generation:     "1",
				WorkerBootID:   "boot-1",
				State:          WorkspaceStateReady,
				StateVersion:   1,
			}
			if err := j.UpsertWorkspace(ctx, ws); err != nil {
				errs <- err
				return
			}
			if _, err := j.AdvanceCommandCursor(ctx, fmt.Sprintf("%d", 20+idx)); err != nil {
				errs <- err
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent journal op failed: %v", err)
	}
	cur, err = j.LastCommandCursor(ctx)
	if err != nil || cur != "27" {
		t.Fatalf("expected cursor 27, got %q err=%v", cur, err)
	}
}
