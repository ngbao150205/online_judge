package hostagent

import (
	"context"
	"path/filepath"
	"testing"
)

func TestVerifiedPregrantCleanupSurvivesJournalRestart(t *testing.T) {
	ctx := context.Background()
	cfg := JournalConfig{Path: filepath.Join(newTestJournalDir(t), "state.db"), StableHostIdentity: "build-host-01"}
	j, err := OpenJournal(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = j.Close() }()
	ws := JournalWorkspace{WorkspaceID: "ws-1", WorkerID: "worker-1", ExecutionID: "exec-1", BuildJobID: "job-1",
		BuildAttemptID: "att-1", Generation: "1", WorkerBootID: "boot-1", AuthorizationID: "auth-1",
		State: WorkspaceStateReady, StateVersion: 1}
	if err := j.UpsertWorkspace(ctx, ws); err != nil {
		t.Fatal(err)
	}
	assertPending := func(want int) {
		t.Helper()
		pending, err := j.pendingPregrantCleanup(ctx, "")
		if err != nil || len(pending) != want {
			t.Fatalf("pending=%v want %d: %v", pending, want, err)
		}
		if want == 1 && (pending[0].AuthorizationID != ws.AuthorizationID || pending[0].CleanupEvidenceRef != "dir:ws-1:removed") {
			t.Fatalf("lost durable evidence binding: %+v", pending[0])
		}
	}
	reopen := func() {
		t.Helper()
		if err := j.Close(); err != nil {
			t.Fatal(err)
		}
		j, err = OpenJournal(ctx, cfg)
		if err != nil {
			t.Fatal(err)
		}
	}
	assertPending(0)
	if err := j.MarkWorkspaceReleased(ctx, ws.WorkspaceID, "dir:ws-1:removed"); err != nil {
		t.Fatal(err)
	}
	assertPending(1)
	// A lost HTTP acknowledgement leaves the row pending on restart.
	reopen()
	assertPending(1)
	if err := j.acknowledgePregrantCleanup(ctx, ws.WorkspaceID); err != nil {
		t.Fatal(err)
	}
	reopen()
	assertPending(0)
}
