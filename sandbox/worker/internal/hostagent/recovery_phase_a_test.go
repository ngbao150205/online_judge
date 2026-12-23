package hostagent

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"path/filepath"
	"testing"

	"kltn-worker/internal/build"
)

type phaseAFakeCleaner struct {
	removed []string
}

func (f *phaseAFakeCleaner) EnsureContainerAbsent(_ context.Context, containerID string) error {
	f.removed = append(f.removed, containerID)
	return nil
}

type phaseAFakeScratch struct {
	build.ScratchWorkspaceProvider
	released []string
}

func (f *phaseAFakeScratch) Release(_ context.Context, ws build.ScratchWorkspace) error {
	f.released = append(f.released, ws.QgroupIdentity)
	return nil
}

type phaseAControlClient struct {
	backendEpoch string
	lastExpected string
	acked        []string
	settled      []CommandSettlementReportRequest
	settledIDs   []string
}

func (c *phaseAControlClient) Register(_ context.Context, _ string) (HostAgentRegistrationResponse, error) {
	return HostAgentRegistrationResponse{State: "REGISTERED"}, nil
}

func (c *phaseAControlClient) Activate(_ context.Context, _ string, expected string, _ bool) (HostAgentActivationResponse, error) {
	c.lastExpected = expected
	if c.backendEpoch != expected {
		return HostAgentActivationResponse{}, &BackendControlError{HTTPStatus: 409, Code: "FENCING_EPOCH_MISMATCH"}
	}
	return HostAgentActivationResponse{State: "ACTIVE", FencingEpoch: expected}, nil
}

func (c *phaseAControlClient) Heartbeat(_ context.Context, _, _ string) (HostAgentHeartbeatResponse, error) {
	return HostAgentHeartbeatResponse{}, nil
}

func (c *phaseAControlClient) PollCommands(_ context.Context, _ CommandsPollRequest) (CommandsPollResponse, error) {
	return CommandsPollResponse{}, nil
}

func (c *phaseAControlClient) AckCommand(_ context.Context, commandID string, _ CommandAckRequest) (CommandAckResponse, error) {
	c.acked = append(c.acked, commandID)
	return CommandAckResponse{}, nil
}

func (c *phaseAControlClient) ReportCommandSettlement(_ context.Context, commandID string, req CommandSettlementReportRequest) (CommandSettlementReportResponse, error) {
	c.settledIDs = append(c.settledIDs, commandID)
	c.settled = append(c.settled, req)
	return CommandSettlementReportResponse{}, nil
}

type phaseAIdentityClient struct {
	inner *phaseAControlClient
	id    AgentIdentity
	seq   func(expected string) string
}

func (c *phaseAIdentityClient) Register(_ context.Context, _ string) (HostAgentRegistrationResponse, error) {
	return HostAgentRegistrationResponse{
		AgentInstanceID: c.id.InstanceIdentity(),
		HostBootID:      c.id.BootIdentity(),
		State:           "REGISTERED",
	}, nil
}

func (c *phaseAIdentityClient) Activate(ctx context.Context, reqID, expected string, ready bool) (HostAgentActivationResponse, error) {
	c.inner.lastExpected = expected
	if c.inner.backendEpoch != expected {
		return HostAgentActivationResponse{}, &BackendControlError{HTTPStatus: 409, Code: "FENCING_EPOCH_MISMATCH"}
	}
	next := c.seq(expected)
	c.inner.backendEpoch = next
	return HostAgentActivationResponse{
		AgentInstanceID: c.id.InstanceIdentity(),
		HostBootID:      c.id.BootIdentity(),
		FencingEpoch:    next,
		State:           "ACTIVE",
	}, nil
}

func (c *phaseAIdentityClient) Heartbeat(ctx context.Context, e, s string) (HostAgentHeartbeatResponse, error) {
	return c.inner.Heartbeat(ctx, e, s)
}
func (c *phaseAIdentityClient) PollCommands(ctx context.Context, r CommandsPollRequest) (CommandsPollResponse, error) {
	return c.inner.PollCommands(ctx, r)
}
func (c *phaseAIdentityClient) AckCommand(ctx context.Context, id string, r CommandAckRequest) (CommandAckResponse, error) {
	return c.inner.AckCommand(ctx, id, r)
}
func (c *phaseAIdentityClient) ReportCommandSettlement(ctx context.Context, id string, r CommandSettlementReportRequest) (CommandSettlementReportResponse, error) {
	return c.inner.ReportCommandSettlement(ctx, id, r)
}

func TestJournalMigratesV1ToV2AndPersistsActivatedEpoch(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")

	raw, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open raw v1 db: %v", err)
	}
	if _, err := raw.Exec(`
		CREATE TABLE journal_meta (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			schema_version INTEGER NOT NULL,
			stable_host_identity TEXT NOT NULL,
			last_command_cursor TEXT NOT NULL DEFAULT '0',
			reconciliation_ready INTEGER NOT NULL DEFAULT 0 CHECK (reconciliation_ready IN (0, 1)),
			reconciled_at_ns INTEGER,
			updated_at_ns INTEGER NOT NULL
		);
		INSERT INTO journal_meta (id, schema_version, stable_host_identity, last_command_cursor, reconciliation_ready, reconciled_at_ns, updated_at_ns)
		VALUES (1, 1, 'build-host-01', '7', 1, 100, 100);
	`); err != nil {
		_ = raw.Close()
		t.Fatalf("seed v1 schema: %v", err)
	}
	_ = raw.Close()

	j, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal migrate v1->v2: %v", err)
	}
	if cur, err := j.LastCommandCursor(ctx); err != nil || cur != "7" {
		t.Fatalf("cursor after migration = (%q, %v), want 7", cur, err)
	}
	if ready, err := j.ReconciliationReady(ctx); err != nil || ready {
		t.Fatalf("expected reconciliation_ready reset to false on open, got (%v, %v)", ready, err)
	}
	if ep, err := j.LastActivatedEpoch(ctx); err != nil || ep != "" {
		t.Fatalf("expected empty initial activated epoch, got (%q, %v)", ep, err)
	}
	if err := j.RecordActivatedEpoch(ctx, "6"); err != nil {
		t.Fatalf("RecordActivatedEpoch(6): %v", err)
	}
	if err := j.RecordActivatedEpoch(ctx, "5"); !errors.Is(err, ErrJournalInvalidTransition) {
		t.Fatalf("expected ErrJournalInvalidTransition on epoch regression, got %v", err)
	}
	if err := j.RecordActivatedEpoch(ctx, "7"); err != nil {
		t.Fatalf("RecordActivatedEpoch(7): %v", err)
	}
	_ = j.Close()

	j2, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("reopen v2: %v", err)
	}
	defer func() { _ = j2.Close() }()
	if ep, err := j2.LastActivatedEpoch(ctx); err != nil || ep != "7" {
		t.Fatalf("persisted epoch after reopen = (%q, %v), want 7", ep, err)
	}
}

func TestControlLifecyclePersistsEpochAcrossRestartsAndFailsClosed(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")
	j, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal: %v", err)
	}
	defer func() { _ = j.Close() }()
	if err := j.TryMarkReconciliationReady(ctx); err != nil {
		t.Fatalf("TryMarkReconciliationReady: %v", err)
	}

	inner := &phaseAControlClient{backendEpoch: "6"}
	bump := func(expected string) string {
		switch expected {
		case "6":
			return "7"
		case "7":
			return "8"
		case "12":
			return "13"
		default:
			return "99"
		}
	}

	boot := func(flagEpoch string) (string, error) {
		id := testIdentity(t, "build-host-01")
		lc, err := NewControlLifecycle(ControlLifecycleConfig{
			Client:               &phaseAIdentityClient{inner: inner, id: id, seq: bump},
			Identity:             id,
			ExpectedFencingEpoch: flagEpoch,
			ReconciliationReady:  true,
			Journal:              j,
		})
		if err != nil {
			t.Fatalf("NewControlLifecycle: %v", err)
		}
		return lc.Bootstrap(ctx)
	}

	if ep, err := boot("6"); err != nil || ep != "7" || inner.lastExpected != "6" {
		t.Fatalf("run1 = (%q, %v) expected=%q", ep, err, inner.lastExpected)
	}
	// Second restart with stale flag "6" must automatically use persisted "7".
	if ep, err := boot("6"); err != nil || ep != "8" || inner.lastExpected != "7" {
		t.Fatalf("run2 = (%q, %v) expected=%q", ep, err, inner.lastExpected)
	}
	// Unexpected backend jump to 12 must still fail closed.
	inner.backendEpoch = "12"
	if _, err := boot("6"); err == nil || inner.lastExpected != "8" {
		t.Fatalf("run3 expected mismatch error with expected=8, got err=%v expected=%q", err, inner.lastExpected)
	}
	// Explicit operator bump to 12 succeeds and persists 13.
	if ep, err := boot("12"); err != nil || ep != "13" || inner.lastExpected != "12" {
		t.Fatalf("run4 = (%q, %v) expected=%q", ep, err, inner.lastExpected)
	}
	if stored, err := j.LastActivatedEpoch(ctx); err != nil || stored != "13" {
		t.Fatalf("stored epoch = (%q, %v), want 13", stored, err)
	}
}

func TestReconcileAllowsActivationAndResumesPendingCommands(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")
	j, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal: %v", err)
	}
	defer func() { _ = j.Close() }()

	if err := j.UpsertWorkspace(ctx, JournalWorkspace{
		WorkspaceID: "ws-p1", WorkerID: "build-worker-01", ExecutionID: "exec-p1",
		BuildJobID: "job-p1", BuildAttemptID: "att-p1", Generation: "1", WorkerBootID: "boot-p1",
		LocalPath: "/mnt/btrfs-lab/ws-p1", DaemonPath: "/mnt/btrfs-lab/ws-p1",
		AccessUID: 1000, AccessGID: 1000, EffectiveLimitBytes: 67108864, QuotaEnforced: true,
		QuotaPolicy: "BTRFS_QGROUP", ScratchQgroup: "0/280", State: WorkspaceStateUnresolved, StateVersion: 2,
	}); err != nil {
		t.Fatalf("seed ws: %v", err)
	}
	if err := j.UpsertRun(ctx, JournalRun{
		RunID: "run-p1", WorkspaceID: "ws-p1", WorkerID: "build-worker-01",
		ExecutionID: "exec-p1", BuildAttemptID: "att-p1", Generation: "1",
		ContainerID: "build-att-p1-g1", State: RunStateUnresolved,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	execDoneSum := sha256.Sum256([]byte("precomputed-settlement"))
	execDoneDigest := hex.EncodeToString(execDoneSum[:])
	for _, cmd := range []JournalCommand{
		{
			CommandID: "cmd-1", CommandCursor: "1", CommandType: CommandTypeCancelBuild,
			ExecutionID: "exec-p1", BuildJobID: "job-p1", BuildAttemptID: "att-p1",
			Generation: "1", GrantID: "grant-p1", CancellationID: "cancel-1", State: CommandStateReceived,
		},
		{
			CommandID: "cmd-2", CommandCursor: "2", CommandType: CommandTypeCancelBuild,
			ExecutionID: "exec-p1", BuildJobID: "job-p1", BuildAttemptID: "att-p1",
			Generation: "1", GrantID: "grant-p1", CancellationID: "cancel-2", State: CommandStateAcknowledged,
		},
		{
			CommandID: "cmd-3", CommandCursor: "3", CommandType: CommandTypeCancelBuild,
			ExecutionID: "exec-p1", BuildJobID: "job-p1", BuildAttemptID: "att-p1",
			Generation: "1", GrantID: "grant-p1", CancellationID: "cancel-3", State: CommandStateExecutionDone,
			EvidenceDigestHex: execDoneDigest, EvidenceReference: "run:run-p1", ResourceCleanupVerified: true,
		},
	} {
		if err := j.RecordCommand(ctx, cmd); err != nil {
			t.Fatalf("seed %s: %v", cmd.CommandID, err)
		}
	}

	cleaner := &phaseAFakeCleaner{}
	scratch := &phaseAFakeScratch{}
	pending, err := ReconcileStartup(ctx, j, ReconcileConfig{ContainerCleaner: cleaner, ScratchProvider: scratch})
	if err != nil {
		t.Fatalf("ReconcileStartup should succeed with pending commands, got %v", err)
	}
	if !pending.ResourcesClean() || len(pending.Commands) != 3 {
		t.Fatalf("unexpected pending snapshot after reconcile: %+v", pending)
	}
	if ready, err := j.ReconciliationReady(ctx); err != nil || !ready {
		t.Fatalf("expected reconciliation_ready=true, got (%v, %v)", ready, err)
	}

	inner := &phaseAControlClient{backendEpoch: "6"}
	id := testIdentity(t, "build-host-01")
	lc, err := NewControlLifecycle(ControlLifecycleConfig{
		Client:               &phaseAIdentityClient{inner: inner, id: id, seq: func(string) string { return "7" }},
		Identity:             id,
		ExpectedFencingEpoch: "6",
		ReconciliationReady:  true,
		Journal:              j,
	})
	if err != nil {
		t.Fatalf("NewControlLifecycle: %v", err)
	}
	epoch, err := lc.Bootstrap(ctx)
	if err != nil || epoch != "7" {
		t.Fatalf("Bootstrap = (%q, %v), want 7", epoch, err)
	}

	store, err := NewBuildSessionStore(BuildSessionConfig{
		WorkspaceRoot: t.TempDir(),
		Journal:       j,
		Runner: fakeJournalRunner{fn: func(_ context.Context, _ build.Input) build.SandboxResult {
			t.Fatalf("runner must not execute during settlement replay")
			return build.SandboxResult{}
		}},
		Resolve: func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, req RunBuildRequest) (build.Input, error) {
			return build.Input{}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewBuildSessionStore: %v", err)
	}

	loop, err := NewCommandLoop(CommandLoopConfig{
		Client:       inner,
		FencingEpoch: epoch,
		Handler:      NewCancelBuildCommandHandler(store),
		Journal:      j,
	})
	if err != nil {
		t.Fatalf("NewCommandLoop: %v", err)
	}
	processed, err := loop.RunOnce(ctx)
	if err != nil || processed != 3 || loop.Cursor() != "3" {
		t.Fatalf("RunOnce = (%d, %v) cursor=%q, want (3, nil) cursor=3", processed, err, loop.Cursor())
	}
	if len(inner.acked) != 1 || inner.acked[0] != "cmd-1" {
		t.Fatalf("acked = %v, want [cmd-1]", inner.acked)
	}
	if len(inner.settledIDs) != 3 || inner.settledIDs[0] != "cmd-1" || inner.settledIDs[1] != "cmd-2" || inner.settledIDs[2] != "cmd-3" {
		t.Fatalf("settledIDs = %v, want [cmd-1 cmd-2 cmd-3]", inner.settledIDs)
	}
	if inner.settled[2].EvidenceDigestHex != execDoneDigest || inner.settled[2].EvidenceReference != "run:run-p1" {
		t.Fatalf("cmd-3 settlement mismatch: %+v", inner.settled[2])
	}
	if cur, err := j.LastCommandCursor(ctx); err != nil || cur != "3" {
		t.Fatalf("journal cursor = (%q, %v), want 3", cur, err)
	}
	rem, err := j.ReconciliationPending(ctx)
	if err != nil || !rem.Clean() {
		t.Fatalf("expected completely clean journal after replay, got %+v err=%v", rem, err)
	}
}
