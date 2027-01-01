package hostagent

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

const (
	journalSchemaVersion = 2

	WorkspaceStateAcquiring   = "ACQUIRING"
	WorkspaceStateReady       = "READY"
	WorkspaceStateBuilding    = "BUILDING"
	WorkspaceStateResultReady = "RESULT_READY"
	WorkspaceStateReleasing   = "RELEASING"
	WorkspaceStateReleased    = "RELEASED"
	WorkspaceStateUnresolved  = "UNRESOLVED"

	RunStatePendingLaunch = "PENDING_LAUNCH"
	RunStateGrantConsumed = "GRANT_CONSUMED"
	RunStateRunning       = "RUNNING"
	RunStateSucceeded     = "SUCCEEDED"
	RunStateCompileError  = "COMPILE_ERROR"
	RunStateBuildTimeout  = "BUILD_TIMEOUT"
	RunStateSystemError   = "SYSTEM_ERROR"
	RunStateCancelled     = "CANCELLED"
	RunStateAborted       = "ABORTED"
	RunStateUnresolved    = "UNRESOLVED"

	CommandStateReceived           = "RECEIVED"
	CommandStateAcknowledged       = "ACKNOWLEDGED"
	CommandStateExecutionDone      = "EXECUTION_DONE"
	CommandStateSettlementReported = "SETTLEMENT_REPORTED"
)

var (
	ErrJournalLocked            = errors.New("JOURNAL_LOCKED")
	ErrJournalCorrupt           = errors.New("JOURNAL_CORRUPT")
	ErrJournalClosed            = errors.New("JOURNAL_CLOSED")
	ErrJournalNotFound          = errors.New("JOURNAL_NOT_FOUND")
	ErrJournalConflict          = errors.New("JOURNAL_CONFLICT")
	ErrJournalInvalidTransition = errors.New("JOURNAL_INVALID_TRANSITION")
	ErrReconciliationPending    = errors.New("RECONCILIATION_PENDING")
)

const journalSchemaSQL = `
CREATE TABLE IF NOT EXISTS journal_meta (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	schema_version INTEGER NOT NULL,
	stable_host_identity TEXT NOT NULL,
	last_command_cursor TEXT NOT NULL DEFAULT '0',
	last_activated_epoch TEXT NOT NULL DEFAULT '',
	reconciliation_ready INTEGER NOT NULL DEFAULT 0 CHECK (reconciliation_ready IN (0, 1)),
	reconciled_at_ns INTEGER,
	updated_at_ns INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_entries (
	workspace_id TEXT PRIMARY KEY,
	worker_id TEXT NOT NULL,
	execution_id TEXT NOT NULL,
	build_job_id TEXT NOT NULL DEFAULT '',
	build_attempt_id TEXT NOT NULL,
	generation TEXT NOT NULL,
	worker_boot_id TEXT NOT NULL,
	authorization_id TEXT NOT NULL DEFAULT '',
	local_path TEXT NOT NULL DEFAULT '',
	daemon_path TEXT NOT NULL DEFAULT '',
	worker_path TEXT NOT NULL DEFAULT '',
	quota_policy TEXT NOT NULL DEFAULT '',
	requested_limit_bytes TEXT NOT NULL DEFAULT '',
	toolchain_policy TEXT NOT NULL DEFAULT '',
	access_uid INTEGER NOT NULL DEFAULT 0 CHECK (access_uid >= 0),
	access_gid INTEGER NOT NULL DEFAULT 0 CHECK (access_gid >= 0),
	effective_limit_bytes TEXT NOT NULL DEFAULT '',
	quota_enforced INTEGER NOT NULL DEFAULT 0 CHECK (quota_enforced IN (0, 1)),
	scratch_subvolume_id INTEGER NOT NULL DEFAULT 0 CHECK (scratch_subvolume_id >= 0),
	scratch_qgroup TEXT NOT NULL DEFAULT '',
	state TEXT NOT NULL CHECK (state IN ('ACQUIRING','READY','BUILDING','RESULT_READY','RELEASING','RELEASED','UNRESOLVED')),
	state_version INTEGER NOT NULL CHECK (state_version >= 1),
	cleanup_verified INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_verified IN (0, 1)),
	cleanup_evidence_ref TEXT NOT NULL DEFAULT '',
	cleanup_verified_at_ns INTEGER,
	created_at_ns INTEGER NOT NULL,
	updated_at_ns INTEGER NOT NULL,
	UNIQUE(worker_id, execution_id, build_attempt_id, generation),
	CHECK (cleanup_verified = 0 OR (state = 'RELEASED' AND cleanup_evidence_ref <> ''))
);
CREATE INDEX IF NOT EXISTS idx_workspace_entries_state ON workspace_entries(state);

CREATE TABLE IF NOT EXISTS pregrant_cleanup_receipts (
	workspace_id TEXT PRIMARY KEY REFERENCES workspace_entries(workspace_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS run_entries (
	run_id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL REFERENCES workspace_entries(workspace_id) ON DELETE RESTRICT,
	worker_id TEXT NOT NULL,
	execution_id TEXT NOT NULL,
	build_attempt_id TEXT NOT NULL,
	generation TEXT NOT NULL,
	container_id TEXT NOT NULL DEFAULT '',
	state TEXT NOT NULL CHECK (state IN ('PENDING_LAUNCH','GRANT_CONSUMED','RUNNING','SUCCEEDED','COMPILE_ERROR','BUILD_TIMEOUT','SYSTEM_ERROR','CANCELLED','ABORTED','UNRESOLVED')),
	termination_verified INTEGER NOT NULL DEFAULT 0 CHECK (termination_verified IN (0, 1)),
	result_digest TEXT NOT NULL DEFAULT '',
	artifact_disposition TEXT NOT NULL DEFAULT '',
	failure_code TEXT NOT NULL DEFAULT '',
	grant_id TEXT NOT NULL DEFAULT '',
	created_at_ns INTEGER NOT NULL,
	updated_at_ns INTEGER NOT NULL,
	CHECK (state NOT IN ('SUCCEEDED','COMPILE_ERROR','BUILD_TIMEOUT','SYSTEM_ERROR','CANCELLED','ABORTED') OR (termination_verified = 1 AND result_digest <> ''))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_run_entries_non_aborted_owner
	ON run_entries(worker_id, execution_id, build_attempt_id, generation)
	WHERE state <> 'ABORTED';
CREATE INDEX IF NOT EXISTS idx_run_entries_state ON run_entries(state);
CREATE INDEX IF NOT EXISTS idx_run_entries_workspace ON run_entries(workspace_id);

CREATE TABLE IF NOT EXISTS command_entries (
	command_id TEXT PRIMARY KEY,
	command_cursor TEXT NOT NULL,
	command_type TEXT NOT NULL CHECK (command_type IN ('CANCEL_BUILD')),
	execution_id TEXT NOT NULL,
	build_job_id TEXT NOT NULL,
	build_attempt_id TEXT NOT NULL,
	generation TEXT NOT NULL,
	grant_id TEXT NOT NULL,
	cancellation_id TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('RECEIVED','ACKNOWLEDGED','EXECUTION_DONE','SETTLEMENT_REPORTED')),
	evidence_digest_hex TEXT NOT NULL DEFAULT '',
	evidence_reference TEXT NOT NULL DEFAULT '',
	resource_cleanup_verified INTEGER NOT NULL DEFAULT 0 CHECK (resource_cleanup_verified IN (0, 1)),
	last_error TEXT NOT NULL DEFAULT '',
	created_at_ns INTEGER NOT NULL,
	updated_at_ns INTEGER NOT NULL,
	CHECK (state NOT IN ('EXECUTION_DONE','SETTLEMENT_REPORTED') OR (evidence_digest_hex <> '' AND evidence_reference <> ''))
);
CREATE INDEX IF NOT EXISTS idx_command_entries_state ON command_entries(state);
`

type JournalConfig struct {
	Path               string
	StableHostIdentity string
	Now                func() time.Time
}

type JournalModeInfo struct {
	JournalMode   string
	Synchronous   int
	ForeignKeys   int
	SchemaVersion int
}

// JournalWorkspace stores non-secret durable workspace state.
// Plaintext lease tokens are intentionally never persisted.
type JournalWorkspace struct {
	WorkspaceID         string
	WorkerID            string
	ExecutionID         string
	BuildJobID          string
	BuildAttemptID      string
	Generation          string
	WorkerBootID        string
	AuthorizationID     string
	LocalPath           string
	DaemonPath          string
	WorkerPath          string
	QuotaPolicy         string
	RequestedLimitBytes string
	ToolchainPolicy     string
	AccessUID           uint32
	AccessGID           uint32
	EffectiveLimitBytes uint64
	QuotaEnforced       bool
	ScratchSubvolumeID  uint64
	ScratchQgroup       string
	State               string
	StateVersion        uint64
	CleanupVerified     bool
	CleanupEvidenceRef  string
	CleanupVerifiedAtNs int64
	CreatedAtNs         int64
	UpdatedAtNs         int64
}

type JournalRun struct {
	RunID               string
	WorkspaceID         string
	WorkerID            string
	ExecutionID         string
	BuildAttemptID      string
	Generation          string
	ContainerID         string
	State               string
	TerminationVerified bool
	ResultDigest        string
	ArtifactDisposition string
	FailureCode         string
	GrantID             string
	CreatedAtNs         int64
	UpdatedAtNs         int64
}

type JournalCommand struct {
	CommandID               string
	CommandCursor           string
	CommandType             string
	ExecutionID             string
	BuildJobID              string
	BuildAttemptID          string
	Generation              string
	GrantID                 string
	CancellationID          string
	State                   string
	EvidenceDigestHex       string
	EvidenceReference       string
	ResourceCleanupVerified bool
	LastError               string
	CreatedAtNs             int64
	UpdatedAtNs             int64
}

type PendingReconciliation struct {
	Workspaces []JournalWorkspace
	Runs       []JournalRun
	Commands   []JournalCommand
}

func (p PendingReconciliation) Clean() bool {
	return len(p.Workspaces) == 0 && len(p.Runs) == 0 && len(p.Commands) == 0
}

// ResourcesClean reports whether all local workspaces and runs are resolved,
// independent of pending command settlement reports that resume after activation.
func (p PendingReconciliation) ResourcesClean() bool {
	return len(p.Workspaces) == 0 && len(p.Runs) == 0
}

type Journal struct {
	mu                 sync.Mutex
	db                 *sql.DB
	lockFile           *os.File
	path               string
	stableHostIdentity string
	nowFn              func() time.Time
	mode               JournalModeInfo
}

// OpenJournal acquires an exclusive OFD file lock (flock on non-Linux), opens
// the SQLite journal in WAL + synchronous=FULL mode, validates schema and host
// identity, and forces reconciliation_ready=0 until startup reconciliation passes.
func OpenJournal(ctx context.Context, cfg JournalConfig) (*Journal, error) {
	if ctx == nil {
		return nil, ErrInvalidConfiguration
	}
	dbPath := strings.TrimSpace(cfg.Path)
	if dbPath == "" || !filepath.IsAbs(dbPath) || filepath.Clean(dbPath) != dbPath || strings.ContainsRune(dbPath, '\x00') {
		return nil, fmt.Errorf("%w: invalid journal path", ErrInvalidConfiguration)
	}
	hostID := strings.TrimSpace(cfg.StableHostIdentity)
	if !validStableHostIdentity(hostID) {
		return nil, fmt.Errorf("%w: invalid journal host identity", ErrInvalidConfiguration)
	}
	dir := filepath.Dir(dbPath)
	dirInfo, err := os.Lstat(dir)
	if err != nil {
		return nil, fmt.Errorf("stat journal dir: %w", err)
	}
	if !dirInfo.IsDir() || dirInfo.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%w: journal dir invalid or symlink", ErrInvalidConfiguration)
	}
	if dirInfo.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("%w: journal dir permissions must not expose group/other (%o)", ErrInvalidConfiguration, dirInfo.Mode().Perm())
	}
	if info, err := os.Lstat(dbPath); err == nil {
		if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("%w: journal db invalid or symlink", ErrJournalCorrupt)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("stat journal db: %w", err)
	}

	lockFile, err := openAndLockJournalFile(dbPath + ".lock")
	if err != nil {
		return nil, err
	}
	cleanupLock := true
	defer func() {
		if cleanupLock {
			_ = unlockAndCloseJournalFile(lockFile)
		}
	}()

	if err := syncDirNoFollow(dir); err != nil {
		return nil, err
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("open sqlite journal: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	cleanupDB := true
	defer func() {
		if cleanupDB {
			_ = db.Close()
		}
	}()

	modeInfo, err := configureAndVerifySQLite(ctx, db)
	if err != nil {
		return nil, err
	}
	if err := chmodJournalFiles(dbPath); err != nil {
		return nil, err
	}

	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	nowNs := nowFn().UTC().UnixNano()

	if err := bootstrapJournalSchema(ctx, db, hostID, nowNs); err != nil {
		return nil, err
	}
	if err := chmodJournalFiles(dbPath); err != nil {
		return nil, err
	}
	if err := syncDirNoFollow(dir); err != nil {
		return nil, err
	}

	cleanupDB = false
	cleanupLock = false
	return &Journal{
		db:                 db,
		lockFile:           lockFile,
		path:               dbPath,
		stableHostIdentity: hostID,
		nowFn:              nowFn,
		mode:               modeInfo,
	}, nil
}

func configureAndVerifySQLite(ctx context.Context, db *sql.DB) (JournalModeInfo, error) {
	if _, err := db.ExecContext(ctx, `PRAGMA busy_timeout = 5000`); err != nil {
		return JournalModeInfo{}, fmt.Errorf("set busy_timeout: %w", err)
	}
	if _, err := db.ExecContext(ctx, `PRAGMA foreign_keys = ON`); err != nil {
		return JournalModeInfo{}, fmt.Errorf("enable foreign_keys: %w", err)
	}
	if _, err := db.ExecContext(ctx, `PRAGMA trusted_schema = OFF`); err != nil {
		return JournalModeInfo{}, fmt.Errorf("disable trusted_schema: %w", err)
	}
	var journalMode string
	if err := db.QueryRowContext(ctx, `PRAGMA journal_mode = WAL`).Scan(&journalMode); err != nil {
		return JournalModeInfo{}, fmt.Errorf("enable WAL mode: %w", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		return JournalModeInfo{}, fmt.Errorf("%w: journal_mode is %q, want wal", ErrJournalCorrupt, journalMode)
	}
	if _, err := db.ExecContext(ctx, `PRAGMA synchronous = FULL`); err != nil {
		return JournalModeInfo{}, fmt.Errorf("set synchronous=FULL: %w", err)
	}
	var syncMode int
	if err := db.QueryRowContext(ctx, `PRAGMA synchronous`).Scan(&syncMode); err != nil {
		return JournalModeInfo{}, fmt.Errorf("verify synchronous mode: %w", err)
	}
	if syncMode != 2 {
		return JournalModeInfo{}, fmt.Errorf("%w: synchronous is %d, want 2 (FULL)", ErrJournalCorrupt, syncMode)
	}
	var fk int
	if err := db.QueryRowContext(ctx, `PRAGMA foreign_keys`).Scan(&fk); err != nil {
		return JournalModeInfo{}, fmt.Errorf("verify foreign_keys: %w", err)
	}
	if fk != 1 {
		return JournalModeInfo{}, fmt.Errorf("%w: foreign_keys is %d, want 1", ErrJournalCorrupt, fk)
	}
	var checkResult string
	if err := db.QueryRowContext(ctx, `PRAGMA quick_check(1)`).Scan(&checkResult); err != nil {
		return JournalModeInfo{}, fmt.Errorf("sqlite quick_check: %w", err)
	}
	if checkResult != "ok" {
		return JournalModeInfo{}, fmt.Errorf("%w: quick_check=%q", ErrJournalCorrupt, checkResult)
	}
	return JournalModeInfo{
		JournalMode:   strings.ToLower(journalMode),
		Synchronous:   syncMode,
		ForeignKeys:   fk,
		SchemaVersion: journalSchemaVersion,
	}, nil
}

func bootstrapJournalSchema(ctx context.Context, db *sql.DB, hostID string, nowNs int64) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin journal bootstrap tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, journalSchemaSQL); err != nil {
		return fmt.Errorf("init journal schema: %w", err)
	}

	var existingVersion int
	var existingHost string
	err = tx.QueryRowContext(ctx, `SELECT schema_version, stable_host_identity FROM journal_meta WHERE id = 1`).Scan(&existingVersion, &existingHost)
	if errors.Is(err, sql.ErrNoRows) {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO journal_meta (id, schema_version, stable_host_identity, last_command_cursor, last_activated_epoch, reconciliation_ready, reconciled_at_ns, updated_at_ns)
			VALUES (1, ?, ?, '0', '', 0, NULL, ?)
		`, journalSchemaVersion, hostID, nowNs); err != nil {
			return fmt.Errorf("insert journal_meta: %w", err)
		}
	} else if err != nil {
		return fmt.Errorf("read journal_meta: %w", err)
	} else {
		if existingVersion == 1 {
			if _, err := tx.ExecContext(ctx, `
				ALTER TABLE journal_meta ADD COLUMN last_activated_epoch TEXT NOT NULL DEFAULT ''
			`); err != nil {
				return fmt.Errorf("migrate journal_meta v1->v2 add last_activated_epoch: %w", err)
			}
			if _, err := tx.ExecContext(ctx, `
				UPDATE journal_meta SET schema_version = ?, updated_at_ns = ? WHERE id = 1
			`, journalSchemaVersion, nowNs); err != nil {
				return fmt.Errorf("migrate journal_meta v1->v2 bump schema_version: %w", err)
			}
			existingVersion = journalSchemaVersion
		}
		if existingVersion != journalSchemaVersion {
			return fmt.Errorf("%w: schema_version=%d, want %d", ErrJournalCorrupt, existingVersion, journalSchemaVersion)
		}
		if existingHost != hostID {
			return fmt.Errorf("%w: journal host %q does not match %q", ErrJournalConflict, existingHost, hostID)
		}
		// Always reset readiness to false on bootstrap until reconciliation succeeds.
		if _, err := tx.ExecContext(ctx, `
			UPDATE journal_meta
			SET reconciliation_ready = 0, reconciled_at_ns = NULL, updated_at_ns = ?
			WHERE id = 1
		`, nowNs); err != nil {
			return fmt.Errorf("reset reconciliation_ready: %w", err)
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit journal bootstrap tx: %w", err)
	}
	return nil
}

func chmodJournalFiles(dbPath string) error {
	for _, p := range []string{dbPath, dbPath + "-wal", dbPath + "-shm"} {
		info, err := os.Lstat(p)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return fmt.Errorf("stat %s: %w", p, err)
		}
		if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: %s is not a regular file", ErrJournalCorrupt, p)
		}
		if err := os.Chmod(p, 0o600); err != nil {
			return fmt.Errorf("chmod %s: %w", p, err)
		}
	}
	return nil
}

func (j *Journal) Mode() JournalModeInfo {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.mode
}

func (j *Journal) Close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	var dbErr, lockErr error
	if j.db != nil {
		dbErr = j.db.Close()
		j.db = nil
	}
	if j.lockFile != nil {
		lockErr = unlockAndCloseJournalFile(j.lockFile)
		j.lockFile = nil
	}
	return errors.Join(dbErr, lockErr)
}

func (j *Journal) nowNs() int64 {
	return j.nowFn().UTC().UnixNano()
}

func (j *Journal) ReconciliationReady(ctx context.Context) (bool, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return false, ErrJournalClosed
	}
	var ready int
	if err := j.db.QueryRowContext(ctx, `SELECT reconciliation_ready FROM journal_meta WHERE id = 1`).Scan(&ready); err != nil {
		return false, fmt.Errorf("read reconciliation_ready: %w", err)
	}
	return ready == 1, nil
}

func (j *Journal) MarkReconciliationNotReady(ctx context.Context) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return ErrJournalClosed
	}
	_, err := j.db.ExecContext(ctx, `
		UPDATE journal_meta SET reconciliation_ready = 0, reconciled_at_ns = NULL, updated_at_ns = ? WHERE id = 1
	`, j.nowNs())
	return err
}

func (j *Journal) ReconciliationPending(ctx context.Context) (PendingReconciliation, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return PendingReconciliation{}, ErrJournalClosed
	}
	return loadPendingLocked(ctx, j.db)
}

func loadPendingLocked(ctx context.Context, q interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}) (PendingReconciliation, error) {
	var pending PendingReconciliation

	wsRows, err := q.QueryContext(ctx, `
		SELECT workspace_id, worker_id, execution_id, build_job_id, build_attempt_id, generation,
		       worker_boot_id, authorization_id, local_path, daemon_path, worker_path,
		       quota_policy, requested_limit_bytes, toolchain_policy,
		       access_uid, access_gid, effective_limit_bytes, quota_enforced,
		       scratch_subvolume_id, scratch_qgroup, state, state_version, cleanup_verified, cleanup_evidence_ref,
		       COALESCE(cleanup_verified_at_ns, 0), created_at_ns, updated_at_ns
		FROM workspace_entries
		WHERE state <> 'RELEASED' OR cleanup_verified = 0
		ORDER BY created_at_ns ASC
	`)
	if err != nil {
		return PendingReconciliation{}, fmt.Errorf("query pending workspaces: %w", err)
	}
	for wsRows.Next() {
		ws, err := scanWorkspace(wsRows)
		if err != nil {
			_ = wsRows.Close()
			return PendingReconciliation{}, err
		}
		pending.Workspaces = append(pending.Workspaces, ws)
	}
	if err := wsRows.Err(); err != nil {
		_ = wsRows.Close()
		return PendingReconciliation{}, err
	}
	_ = wsRows.Close()

	runRows, err := q.QueryContext(ctx, `
		SELECT run_id, workspace_id, worker_id, execution_id, build_attempt_id, generation,
		       container_id, state, termination_verified, result_digest, artifact_disposition,
		       failure_code, grant_id, created_at_ns, updated_at_ns
		FROM run_entries
		WHERE state IN ('PENDING_LAUNCH','GRANT_CONSUMED','RUNNING','UNRESOLVED') OR termination_verified = 0
		ORDER BY created_at_ns ASC
	`)
	if err != nil {
		return PendingReconciliation{}, fmt.Errorf("query pending runs: %w", err)
	}
	for runRows.Next() {
		r, err := scanRun(runRows)
		if err != nil {
			_ = runRows.Close()
			return PendingReconciliation{}, err
		}
		pending.Runs = append(pending.Runs, r)
	}
	if err := runRows.Err(); err != nil {
		_ = runRows.Close()
		return PendingReconciliation{}, err
	}
	_ = runRows.Close()

	cmdRows, err := q.QueryContext(ctx, `
		SELECT command_id, command_cursor, command_type, execution_id, build_job_id,
		       build_attempt_id, generation, grant_id, cancellation_id, state,
		       evidence_digest_hex, evidence_reference, resource_cleanup_verified,
		       last_error, created_at_ns, updated_at_ns
		FROM command_entries
		WHERE state <> 'SETTLEMENT_REPORTED'
		ORDER BY created_at_ns ASC
	`)
	if err != nil {
		return PendingReconciliation{}, fmt.Errorf("query pending commands: %w", err)
	}
	for cmdRows.Next() {
		c, err := scanCommand(cmdRows)
		if err != nil {
			_ = cmdRows.Close()
			return PendingReconciliation{}, err
		}
		pending.Commands = append(pending.Commands, c)
	}
	if err := cmdRows.Err(); err != nil {
		_ = cmdRows.Close()
		return PendingReconciliation{}, err
	}
	_ = cmdRows.Close()

	return pending, nil
}

// TryMarkReconciliationReady transitions reconciliation_ready to 1 atomically
// once all local workspaces and runs are resolved. Pending command settlements
// are resumed by CommandLoop after backend activation.
func (j *Journal) TryMarkReconciliationReady(ctx context.Context) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return ErrJournalClosed
	}
	tx, err := j.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	pending, err := loadPendingLocked(ctx, tx)
	if err != nil {
		return err
	}
	if !pending.ResourcesClean() {
		return fmt.Errorf("%w: workspaces=%d runs=%d commands=%d",
			ErrReconciliationPending, len(pending.Workspaces), len(pending.Runs), len(pending.Commands))
	}
	nowNs := j.nowNs()
	if _, err := tx.ExecContext(ctx, `
		UPDATE journal_meta SET reconciliation_ready = 1, reconciled_at_ns = ?, updated_at_ns = ? WHERE id = 1
	`, nowNs, nowNs); err != nil {
		return err
	}
	return tx.Commit()
}

// LastActivatedEpoch returns the last fencing epoch durably persisted after Activate,
// or empty string if this journal has not activated against a Backend yet.
func (j *Journal) LastActivatedEpoch(ctx context.Context) (string, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return "", ErrJournalClosed
	}
	var epoch string
	if err := j.db.QueryRowContext(ctx, `SELECT last_activated_epoch FROM journal_meta WHERE id = 1`).Scan(&epoch); err != nil {
		return "", fmt.Errorf("read last_activated_epoch: %w", err)
	}
	return strings.TrimSpace(epoch), nil
}

// RecordActivatedEpoch persists the fencing epoch assigned by Backend Activate.
// It refuses invalid values and regressions below the previously persisted epoch.
func (j *Journal) RecordActivatedEpoch(ctx context.Context, epoch string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return ErrJournalClosed
	}
	epoch = strings.TrimSpace(epoch)
	if !canonicalPositiveDecimal(epoch) {
		return fmt.Errorf("%w: invalid activated fencing epoch %q", ErrInvalidConfiguration, epoch)
	}
	tx, err := j.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var current string
	if err := tx.QueryRowContext(ctx, `SELECT last_activated_epoch FROM journal_meta WHERE id = 1`).Scan(&current); err != nil {
		return fmt.Errorf("read current last_activated_epoch: %w", err)
	}
	current = strings.TrimSpace(current)
	if current != "" {
		if !canonicalPositiveDecimal(current) {
			return fmt.Errorf("%w: corrupt stored last_activated_epoch %q", ErrJournalCorrupt, current)
		}
		if compareCanonicalDecimal(epoch, current) < 0 {
			return fmt.Errorf("%w: activated epoch regressed from %s to %s", ErrJournalInvalidTransition, current, epoch)
		}
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE journal_meta SET last_activated_epoch = ?, updated_at_ns = ? WHERE id = 1
	`, epoch, j.nowNs()); err != nil {
		return fmt.Errorf("update last_activated_epoch: %w", err)
	}
	return tx.Commit()
}

// GetTerminalRunByAttempt returns the single verified terminal run matching an attempt
// tuple for post-restart CANCEL_BUILD settlement replay. Fails closed on ambiguity or
// non-terminal/unverified state.
func (j *Journal) GetTerminalRunByAttempt(ctx context.Context, executionID, buildAttemptID, generation string) (JournalRun, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return JournalRun{}, ErrJournalClosed
	}
	rows, err := j.db.QueryContext(ctx, `
		SELECT run_id, workspace_id, worker_id, execution_id, build_attempt_id, generation,
		       container_id, state, termination_verified, result_digest, artifact_disposition,
		       failure_code, grant_id, created_at_ns, updated_at_ns
		FROM run_entries
		WHERE execution_id = ? AND build_attempt_id = ? AND generation = ?
		ORDER BY updated_at_ns DESC
	`, executionID, buildAttemptID, generation)
	if err != nil {
		return JournalRun{}, fmt.Errorf("query run by attempt: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var nonAborted []JournalRun
	var aborted []JournalRun
	for rows.Next() {
		r, err := scanRun(rows)
		if err != nil {
			return JournalRun{}, err
		}
		if r.State == RunStateAborted {
			aborted = append(aborted, r)
		} else {
			nonAborted = append(nonAborted, r)
		}
	}
	if err := rows.Err(); err != nil {
		return JournalRun{}, err
	}

	var chosen JournalRun
	switch {
	case len(nonAborted) > 1:
		return JournalRun{}, fmt.Errorf("%w: ambiguous runs for attempt %s generation %s", ErrJournalConflict, buildAttemptID, generation)
	case len(nonAborted) == 1:
		chosen = nonAborted[0]
	case len(aborted) == 0:
		return JournalRun{}, ErrJournalNotFound
	default:
		worker := aborted[0].WorkerID
		for _, r := range aborted[1:] {
			if r.WorkerID != worker {
				return JournalRun{}, fmt.Errorf("%w: ambiguous aborted runs for attempt %s generation %s", ErrJournalConflict, buildAttemptID, generation)
			}
		}
		chosen = aborted[0]
	}
	switch chosen.State {
	case RunStateSucceeded, RunStateCompileError, RunStateBuildTimeout, RunStateSystemError, RunStateCancelled, RunStateAborted:
	default:
		return JournalRun{}, fmt.Errorf("%w: run %s in non-terminal state %s", ErrReconciliationPending, chosen.RunID, chosen.State)
	}
	if !chosen.TerminationVerified || chosen.ResultDigest == "" {
		return JournalRun{}, fmt.Errorf("%w: run %s missing verified termination digest", ErrReconciliationPending, chosen.RunID)
	}
	return chosen, nil
}

func (j *Journal) UpsertWorkspace(ctx context.Context, ws JournalWorkspace) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return ErrJournalClosed
	}
	if err := validateWorkspaceWrite(ws); err != nil {
		return err
	}
	if ws.State == WorkspaceStateReleased {
		return fmt.Errorf("%w: use MarkWorkspaceReleased to release workspace", ErrJournalInvalidTransition)
	}
	nowNs := j.nowNs()

	tx, err := j.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	existing, err := queryWorkspaceByID(ctx, tx, ws.WorkspaceID)
	if errors.Is(err, ErrJournalNotFound) {
		effectiveLimitStr := ""
		if ws.EffectiveLimitBytes > 0 {
			effectiveLimitStr = strconv.FormatUint(ws.EffectiveLimitBytes, 10)
		}
		quotaEnforcedInt := 0
		if ws.QuotaEnforced {
			quotaEnforcedInt = 1
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO workspace_entries (
				workspace_id, worker_id, execution_id, build_job_id, build_attempt_id, generation,
				worker_boot_id, authorization_id, local_path, daemon_path, worker_path,
				quota_policy, requested_limit_bytes, toolchain_policy,
				access_uid, access_gid, effective_limit_bytes, quota_enforced,
				scratch_subvolume_id, scratch_qgroup, state, state_version, cleanup_verified,
				cleanup_evidence_ref, cleanup_verified_at_ns, created_at_ns, updated_at_ns
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', NULL, ?, ?)
		`, ws.WorkspaceID, ws.WorkerID, ws.ExecutionID, ws.BuildJobID, ws.BuildAttemptID, ws.Generation,
			ws.WorkerBootID, ws.AuthorizationID, ws.LocalPath, ws.DaemonPath, ws.WorkerPath,
			ws.QuotaPolicy, ws.RequestedLimitBytes, ws.ToolchainPolicy,
			int64(ws.AccessUID), int64(ws.AccessGID), effectiveLimitStr, quotaEnforcedInt,
			ws.ScratchSubvolumeID, ws.ScratchQgroup, ws.State, ws.StateVersion, nowNs, nowNs); err != nil {
			return fmt.Errorf("insert workspace_entries: %w", err)
		}
	} else if err != nil {
		return err
	} else {
		if existing.WorkerID != ws.WorkerID || existing.ExecutionID != ws.ExecutionID ||
			existing.BuildAttemptID != ws.BuildAttemptID || existing.Generation != ws.Generation ||
			existing.WorkerBootID != ws.WorkerBootID {
			return fmt.Errorf("%w: workspace identity mismatch", ErrJournalConflict)
		}
		if err := checkImmutableString("build_job_id", existing.BuildJobID, ws.BuildJobID); err != nil {
			return err
		}
		if err := checkImmutableString("authorization_id", existing.AuthorizationID, ws.AuthorizationID); err != nil {
			return err
		}
		if err := checkImmutableString("local_path", existing.LocalPath, ws.LocalPath); err != nil {
			return err
		}
		if err := checkImmutableString("daemon_path", existing.DaemonPath, ws.DaemonPath); err != nil {
			return err
		}
		if err := checkImmutableString("worker_path", existing.WorkerPath, ws.WorkerPath); err != nil {
			return err
		}
		if err := checkImmutableString("scratch_qgroup", existing.ScratchQgroup, ws.ScratchQgroup); err != nil {
			return err
		}
		if existing.AccessUID != 0 && ws.AccessUID != 0 && existing.AccessUID != ws.AccessUID {
			return fmt.Errorf("%w: access_uid mismatch", ErrJournalConflict)
		}
		if existing.AccessGID != 0 && ws.AccessGID != 0 && existing.AccessGID != ws.AccessGID {
			return fmt.Errorf("%w: access_gid mismatch", ErrJournalConflict)
		}
		if existing.EffectiveLimitBytes != 0 && ws.EffectiveLimitBytes != 0 && existing.EffectiveLimitBytes != ws.EffectiveLimitBytes {
			return fmt.Errorf("%w: effective_limit_bytes mismatch", ErrJournalConflict)
		}
		if existing.ScratchSubvolumeID != 0 && ws.ScratchSubvolumeID != 0 && existing.ScratchSubvolumeID != ws.ScratchSubvolumeID {
			return fmt.Errorf("%w: scratch_subvolume_id mismatch", ErrJournalConflict)
		}
		if existing.State == WorkspaceStateReleased {
			return fmt.Errorf("%w: cannot reopen RELEASED workspace", ErrJournalInvalidTransition)
		}
		if existing.State == WorkspaceStateReleasing && ws.State != WorkspaceStateReleasing && ws.State != WorkspaceStateUnresolved {
			return fmt.Errorf("%w: cannot leave RELEASING to %s", ErrJournalInvalidTransition, ws.State)
		}
		if existing.State == WorkspaceStateUnresolved && ws.State != WorkspaceStateUnresolved && ws.State != WorkspaceStateReleasing {
			return fmt.Errorf("%w: cannot leave UNRESOLVED to %s", ErrJournalInvalidTransition, ws.State)
		}
		if ws.StateVersion < existing.StateVersion {
			return fmt.Errorf("%w: state_version regressed from %d to %d", ErrJournalInvalidTransition, existing.StateVersion, ws.StateVersion)
		}
		mergedJob := existing.BuildJobID
		if mergedJob == "" {
			mergedJob = ws.BuildJobID
		}
		mergedAuth := existing.AuthorizationID
		if mergedAuth == "" {
			mergedAuth = ws.AuthorizationID
		}
		mergedLocal := existing.LocalPath
		if mergedLocal == "" {
			mergedLocal = ws.LocalPath
		}
		mergedDaemon := existing.DaemonPath
		if mergedDaemon == "" {
			mergedDaemon = ws.DaemonPath
		}
		mergedWorker := existing.WorkerPath
		if mergedWorker == "" {
			mergedWorker = ws.WorkerPath
		}
		mergedQgroup := existing.ScratchQgroup
		if mergedQgroup == "" {
			mergedQgroup = ws.ScratchQgroup
		}
		mergedUID := existing.AccessUID
		if mergedUID == 0 {
			mergedUID = ws.AccessUID
		}
		mergedGID := existing.AccessGID
		if mergedGID == 0 {
			mergedGID = ws.AccessGID
		}
		mergedLimit := existing.EffectiveLimitBytes
		if mergedLimit == 0 {
			mergedLimit = ws.EffectiveLimitBytes
		}
		mergedLimitStr := ""
		if mergedLimit > 0 {
			mergedLimitStr = strconv.FormatUint(mergedLimit, 10)
		}
		mergedQuotaInt := 0
		if existing.QuotaEnforced || ws.QuotaEnforced {
			mergedQuotaInt = 1
		}
		mergedSubvol := existing.ScratchSubvolumeID
		if mergedSubvol == 0 {
			mergedSubvol = ws.ScratchSubvolumeID
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE workspace_entries
			SET build_job_id = ?, authorization_id = ?, local_path = ?, daemon_path = ?, worker_path = ?,
			    access_uid = ?, access_gid = ?, effective_limit_bytes = ?, quota_enforced = ?,
			    scratch_subvolume_id = ?, scratch_qgroup = ?, state = ?, state_version = ?, updated_at_ns = ?
			WHERE workspace_id = ?
		`, mergedJob, mergedAuth, mergedLocal, mergedDaemon, mergedWorker,
			int64(mergedUID), int64(mergedGID), mergedLimitStr, mergedQuotaInt,
			mergedSubvol, mergedQgroup, ws.State, ws.StateVersion, nowNs, ws.WorkspaceID); err != nil {
			return fmt.Errorf("update workspace_entries: %w", err)
		}
	}

	if ws.State == WorkspaceStateUnresolved {
		if _, err := tx.ExecContext(ctx, `
			UPDATE journal_meta SET reconciliation_ready = 0, reconciled_at_ns = NULL, updated_at_ns = ? WHERE id = 1
		`, nowNs); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (j *Journal) MarkWorkspaceReleased(ctx context.Context, workspaceID, evidenceRef string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return ErrJournalClosed
	}
	workspaceID = strings.TrimSpace(workspaceID)
	evidenceRef = strings.TrimSpace(evidenceRef)
	if workspaceID == "" || evidenceRef == "" {
		return ErrInvalidConfiguration
	}
	nowNs := j.nowNs()

	tx, err := j.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	ws, err := queryWorkspaceByID(ctx, tx, workspaceID)
	if err != nil {
		return err
	}
	if ws.State == WorkspaceStateReleased && ws.CleanupVerified {
		if ws.CleanupEvidenceRef != evidenceRef {
			return fmt.Errorf("%w: workspace already released with different evidence", ErrJournalConflict)
		}
		return tx.Commit()
	}

	var activeRuns int
	if err := tx.QueryRowContext(ctx, `
		SELECT count(*) FROM run_entries
		WHERE workspace_id = ?
		  AND (state IN ('PENDING_LAUNCH','GRANT_CONSUMED','RUNNING','UNRESOLVED') OR termination_verified = 0)
	`, workspaceID).Scan(&activeRuns); err != nil {
		return err
	}
	if activeRuns > 0 {
		return fmt.Errorf("%w: workspace still has %d unverified/active runs", ErrJournalInvalidTransition, activeRuns)
	}

	if _, err := tx.ExecContext(ctx, `
		UPDATE workspace_entries
		SET state = 'RELEASED', state_version = state_version + 1,
		    cleanup_verified = 1, cleanup_evidence_ref = ?, cleanup_verified_at_ns = ?, updated_at_ns = ?
		WHERE workspace_id = ?
	`, evidenceRef, nowNs, nowNs, workspaceID); err != nil {
		return fmt.Errorf("mark workspace released: %w", err)
	}
	return tx.Commit()
}

func (j *Journal) GetWorkspace(ctx context.Context, workspaceID string) (JournalWorkspace, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return JournalWorkspace{}, ErrJournalClosed
	}
	return queryWorkspaceByID(ctx, j.db, strings.TrimSpace(workspaceID))
}

func (j *Journal) UpsertRun(ctx context.Context, run JournalRun) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return ErrJournalClosed
	}
	run.ResultDigest = strings.ToLower(strings.TrimSpace(run.ResultDigest))
	if err := validateRunWrite(run); err != nil {
		return err
	}
	nowNs := j.nowNs()

	tx, err := j.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	existing, err := queryRunByID(ctx, tx, run.RunID)
	if errors.Is(err, ErrJournalNotFound) {
		termInt := 0
		if run.TerminationVerified {
			termInt = 1
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO run_entries (
				run_id, workspace_id, worker_id, execution_id, build_attempt_id, generation,
				container_id, state, termination_verified, result_digest, artifact_disposition,
				failure_code, grant_id, created_at_ns, updated_at_ns
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, run.RunID, run.WorkspaceID, run.WorkerID, run.ExecutionID, run.BuildAttemptID, run.Generation,
			run.ContainerID, run.State, termInt, run.ResultDigest, run.ArtifactDisposition,
			run.FailureCode, run.GrantID, nowNs, nowNs); err != nil {
			return fmt.Errorf("insert run_entries: %w", err)
		}
	} else if err != nil {
		return err
	} else {
		if existing.WorkspaceID != run.WorkspaceID || existing.WorkerID != run.WorkerID ||
			existing.ExecutionID != run.ExecutionID || existing.BuildAttemptID != run.BuildAttemptID ||
			existing.Generation != run.Generation {
			return fmt.Errorf("%w: run identity mismatch", ErrJournalConflict)
		}
		if err := checkImmutableString("container_id", existing.ContainerID, run.ContainerID); err != nil {
			return err
		}
		if err := checkImmutableString("grant_id", existing.GrantID, run.GrantID); err != nil {
			return err
		}
		if isTerminalRunState(existing.State) {
			if existing.State == run.State && existing.ResultDigest == run.ResultDigest &&
				existing.ArtifactDisposition == run.ArtifactDisposition && existing.FailureCode == run.FailureCode &&
				existing.TerminationVerified == run.TerminationVerified {
				return tx.Commit()
			}
			return fmt.Errorf("%w: cannot mutate terminal run %s", ErrJournalInvalidTransition, existing.State)
		}
		if existing.State == RunStateUnresolved && run.State == RunStateRunning {
			return fmt.Errorf("%w: cannot return UNRESOLVED run to RUNNING", ErrJournalInvalidTransition)
		}
		if runStateRank(run.State) < runStateRank(existing.State) {
			return fmt.Errorf("%w: run state regressed from %s to %s", ErrJournalInvalidTransition, existing.State, run.State)
		}
		mergedContainer := existing.ContainerID
		if mergedContainer == "" {
			mergedContainer = run.ContainerID
		}
		mergedGrant := existing.GrantID
		if mergedGrant == "" {
			mergedGrant = run.GrantID
		}
		termInt := 0
		if run.TerminationVerified {
			termInt = 1
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE run_entries
			SET container_id = ?, grant_id = ?, state = ?, termination_verified = ?,
			    result_digest = ?, artifact_disposition = ?, failure_code = ?, updated_at_ns = ?
			WHERE run_id = ?
		`, mergedContainer, mergedGrant, run.State, termInt,
			run.ResultDigest, run.ArtifactDisposition, run.FailureCode, nowNs, run.RunID); err != nil {
			return fmt.Errorf("update run_entries: %w", err)
		}
	}

	if run.State == RunStateUnresolved {
		if _, err := tx.ExecContext(ctx, `
			UPDATE journal_meta SET reconciliation_ready = 0, reconciled_at_ns = NULL, updated_at_ns = ? WHERE id = 1
		`, nowNs); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (j *Journal) GetRun(ctx context.Context, runID string) (JournalRun, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return JournalRun{}, ErrJournalClosed
	}
	return queryRunByID(ctx, j.db, strings.TrimSpace(runID))
}

func (j *Journal) RecordCommand(ctx context.Context, cmd JournalCommand) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return ErrJournalClosed
	}
	cmd.EvidenceDigestHex = strings.ToLower(strings.TrimSpace(cmd.EvidenceDigestHex))
	cmd.EvidenceReference = strings.TrimSpace(cmd.EvidenceReference)
	if err := validateCommandWrite(cmd); err != nil {
		return err
	}
	nowNs := j.nowNs()

	tx, err := j.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	existing, err := queryCommandByID(ctx, tx, cmd.CommandID)
	cleanupInt := 0
	if cmd.ResourceCleanupVerified {
		cleanupInt = 1
	}
	if errors.Is(err, ErrJournalNotFound) {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO command_entries (
				command_id, command_cursor, command_type, execution_id, build_job_id,
				build_attempt_id, generation, grant_id, cancellation_id, state,
				evidence_digest_hex, evidence_reference, resource_cleanup_verified,
				last_error, created_at_ns, updated_at_ns
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, cmd.CommandID, cmd.CommandCursor, cmd.CommandType, cmd.ExecutionID, cmd.BuildJobID,
			cmd.BuildAttemptID, cmd.Generation, cmd.GrantID, cmd.CancellationID, cmd.State,
			cmd.EvidenceDigestHex, cmd.EvidenceReference, cleanupInt, cmd.LastError, nowNs, nowNs); err != nil {
			return fmt.Errorf("insert command_entries: %w", err)
		}
	} else if err != nil {
		return err
	} else {
		if existing.CommandType != cmd.CommandType || existing.ExecutionID != cmd.ExecutionID ||
			existing.BuildJobID != cmd.BuildJobID || existing.BuildAttemptID != cmd.BuildAttemptID ||
			existing.Generation != cmd.Generation || existing.GrantID != cmd.GrantID ||
			existing.CancellationID != cmd.CancellationID {
			return fmt.Errorf("%w: command identity mismatch", ErrJournalConflict)
		}
		if err := checkImmutableString("evidence_digest_hex", existing.EvidenceDigestHex, cmd.EvidenceDigestHex); err != nil {
			return err
		}
		if err := checkImmutableString("evidence_reference", existing.EvidenceReference, cmd.EvidenceReference); err != nil {
			return err
		}
		if commandStateRank(cmd.State) < commandStateRank(existing.State) {
			return fmt.Errorf("%w: command state regressed from %s to %s", ErrJournalInvalidTransition, existing.State, cmd.State)
		}
		mergedDigest := existing.EvidenceDigestHex
		if mergedDigest == "" {
			mergedDigest = cmd.EvidenceDigestHex
		}
		mergedRef := existing.EvidenceReference
		if mergedRef == "" {
			mergedRef = cmd.EvidenceReference
		}
		mergedCleanup := 0
		if existing.ResourceCleanupVerified || cmd.ResourceCleanupVerified {
			mergedCleanup = 1
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE command_entries
			SET state = ?, evidence_digest_hex = ?, evidence_reference = ?,
			    resource_cleanup_verified = ?, last_error = ?, updated_at_ns = ?
			WHERE command_id = ?
		`, cmd.State, mergedDigest, mergedRef, mergedCleanup, cmd.LastError, nowNs, cmd.CommandID); err != nil {
			return fmt.Errorf("update command_entries: %w", err)
		}
	}
	return tx.Commit()
}

func (j *Journal) GetCommand(ctx context.Context, commandID string) (JournalCommand, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return JournalCommand{}, ErrJournalClosed
	}
	return queryCommandByID(ctx, j.db, strings.TrimSpace(commandID))
}

func (j *Journal) LastCommandCursor(ctx context.Context) (string, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return "", ErrJournalClosed
	}
	var cursor string
	if err := j.db.QueryRowContext(ctx, `SELECT last_command_cursor FROM journal_meta WHERE id = 1`).Scan(&cursor); err != nil {
		return "", err
	}
	return cursor, nil
}

// AdvanceCommandCursor updates last_command_cursor only when cursor is strictly greater
// numerically than the stored value. Returns true if updated.
func (j *Journal) AdvanceCommandCursor(ctx context.Context, cursor string) (bool, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.db == nil {
		return false, ErrJournalClosed
	}
	cursor = strings.TrimSpace(cursor)
	if !canonicalNonNegativeDecimal(cursor) {
		return false, fmt.Errorf("%w: invalid command cursor %q", ErrInvalidConfiguration, cursor)
	}
	tx, err := j.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()

	var current string
	if err := tx.QueryRowContext(ctx, `SELECT last_command_cursor FROM journal_meta WHERE id = 1`).Scan(&current); err != nil {
		return false, err
	}
	if compareCanonicalDecimal(cursor, current) <= 0 {
		return false, tx.Commit()
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE journal_meta SET last_command_cursor = ?, updated_at_ns = ? WHERE id = 1
	`, cursor, j.nowNs()); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

type queryRower interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func queryWorkspaceByID(ctx context.Context, q queryRower, id string) (JournalWorkspace, error) {
	row := q.QueryRowContext(ctx, `
		SELECT workspace_id, worker_id, execution_id, build_job_id, build_attempt_id, generation,
		       worker_boot_id, authorization_id, local_path, daemon_path, worker_path,
		       quota_policy, requested_limit_bytes, toolchain_policy,
		       access_uid, access_gid, effective_limit_bytes, quota_enforced,
		       scratch_subvolume_id, scratch_qgroup, state, state_version, cleanup_verified, cleanup_evidence_ref,
		       COALESCE(cleanup_verified_at_ns, 0), created_at_ns, updated_at_ns
		FROM workspace_entries
		WHERE workspace_id = ?
	`, id)
	ws, err := scanWorkspace(row)
	if errors.Is(err, sql.ErrNoRows) {
		return JournalWorkspace{}, ErrJournalNotFound
	}
	return ws, err
}

func queryRunByID(ctx context.Context, q queryRower, id string) (JournalRun, error) {
	row := q.QueryRowContext(ctx, `
		SELECT run_id, workspace_id, worker_id, execution_id, build_attempt_id, generation,
		       container_id, state, termination_verified, result_digest, artifact_disposition,
		       failure_code, grant_id, created_at_ns, updated_at_ns
		FROM run_entries
		WHERE run_id = ?
	`, id)
	r, err := scanRun(row)
	if errors.Is(err, sql.ErrNoRows) {
		return JournalRun{}, ErrJournalNotFound
	}
	return r, err
}

func queryCommandByID(ctx context.Context, q queryRower, id string) (JournalCommand, error) {
	row := q.QueryRowContext(ctx, `
		SELECT command_id, command_cursor, command_type, execution_id, build_job_id,
		       build_attempt_id, generation, grant_id, cancellation_id, state,
		       evidence_digest_hex, evidence_reference, resource_cleanup_verified,
		       last_error, created_at_ns, updated_at_ns
		FROM command_entries
		WHERE command_id = ?
	`, id)
	c, err := scanCommand(row)
	if errors.Is(err, sql.ErrNoRows) {
		return JournalCommand{}, ErrJournalNotFound
	}
	return c, err
}

func scanWorkspace(s rowScanner) (JournalWorkspace, error) {
	var ws JournalWorkspace
	var accessUID, accessGID int64
	var effectiveLimitStr string
	var quotaEnforcedInt int
	var subvol int64
	var cleanupInt int
	err := s.Scan(
		&ws.WorkspaceID, &ws.WorkerID, &ws.ExecutionID, &ws.BuildJobID, &ws.BuildAttemptID, &ws.Generation,
		&ws.WorkerBootID, &ws.AuthorizationID, &ws.LocalPath, &ws.DaemonPath, &ws.WorkerPath,
		&ws.QuotaPolicy, &ws.RequestedLimitBytes, &ws.ToolchainPolicy,
		&accessUID, &accessGID, &effectiveLimitStr, &quotaEnforcedInt,
		&subvol, &ws.ScratchQgroup, &ws.State, &ws.StateVersion, &cleanupInt, &ws.CleanupEvidenceRef,
		&ws.CleanupVerifiedAtNs, &ws.CreatedAtNs, &ws.UpdatedAtNs,
	)
	if err != nil {
		return JournalWorkspace{}, err
	}
	if effectiveLimitStr != "" {
		v, parseErr := strconv.ParseUint(effectiveLimitStr, 10, 64)
		if parseErr != nil {
			return JournalWorkspace{}, fmt.Errorf("%w: invalid effective_limit_bytes %q", ErrJournalCorrupt, effectiveLimitStr)
		}
		ws.EffectiveLimitBytes = v
	}
	ws.AccessUID = uint32(accessUID)
	ws.AccessGID = uint32(accessGID)
	ws.QuotaEnforced = quotaEnforcedInt == 1
	ws.ScratchSubvolumeID = uint64(subvol)
	ws.CleanupVerified = cleanupInt == 1
	return ws, nil
}

func scanRun(s rowScanner) (JournalRun, error) {
	var r JournalRun
	var termInt int
	err := s.Scan(
		&r.RunID, &r.WorkspaceID, &r.WorkerID, &r.ExecutionID, &r.BuildAttemptID, &r.Generation,
		&r.ContainerID, &r.State, &termInt, &r.ResultDigest, &r.ArtifactDisposition,
		&r.FailureCode, &r.GrantID, &r.CreatedAtNs, &r.UpdatedAtNs,
	)
	if err != nil {
		return JournalRun{}, err
	}
	r.TerminationVerified = termInt == 1
	return r, nil
}

func scanCommand(s rowScanner) (JournalCommand, error) {
	var c JournalCommand
	var cleanupInt int
	err := s.Scan(
		&c.CommandID, &c.CommandCursor, &c.CommandType, &c.ExecutionID, &c.BuildJobID,
		&c.BuildAttemptID, &c.Generation, &c.GrantID, &c.CancellationID, &c.State,
		&c.EvidenceDigestHex, &c.EvidenceReference, &cleanupInt, &c.LastError,
		&c.CreatedAtNs, &c.UpdatedAtNs,
	)
	if err != nil {
		return JournalCommand{}, err
	}
	c.ResourceCleanupVerified = cleanupInt == 1
	return c, nil
}

func validateWorkspaceWrite(ws JournalWorkspace) error {
	if ws.WorkspaceID == "" || ws.WorkerID == "" || ws.ExecutionID == "" || ws.BuildAttemptID == "" ||
		ws.Generation == "" || ws.WorkerBootID == "" || ws.StateVersion == 0 {
		return fmt.Errorf("%w: missing required workspace fields", ErrInvalidConfiguration)
	}
	switch ws.State {
	case WorkspaceStateAcquiring, WorkspaceStateReady, WorkspaceStateBuilding,
		WorkspaceStateResultReady, WorkspaceStateReleasing, WorkspaceStateReleased, WorkspaceStateUnresolved:
		return nil
	default:
		return fmt.Errorf("%w: invalid workspace state %q", ErrInvalidConfiguration, ws.State)
	}
}

func validateRunWrite(r JournalRun) error {
	if r.RunID == "" || r.WorkspaceID == "" || r.WorkerID == "" || r.ExecutionID == "" ||
		r.BuildAttemptID == "" || r.Generation == "" {
		return fmt.Errorf("%w: missing required run fields", ErrInvalidConfiguration)
	}
	if !isValidRunState(r.State) {
		return fmt.Errorf("%w: invalid run state %q", ErrInvalidConfiguration, r.State)
	}
	if isTerminalRunState(r.State) {
		if !r.TerminationVerified || !jhlp2Digest.MatchString(r.ResultDigest) {
			return fmt.Errorf("%w: terminal run requires terminationVerified and 64-hex resultDigest", ErrJournalInvalidTransition)
		}
	}
	return nil
}

func validateCommandWrite(c JournalCommand) error {
	if c.CommandID == "" || !canonicalNonNegativeDecimal(c.CommandCursor) || c.CommandType != CommandTypeCancelBuild ||
		c.ExecutionID == "" || c.BuildJobID == "" || c.BuildAttemptID == "" || c.Generation == "" ||
		c.GrantID == "" || c.CancellationID == "" {
		return fmt.Errorf("%w: invalid command fields", ErrInvalidConfiguration)
	}
	if commandStateRank(c.State) == 0 {
		return fmt.Errorf("%w: invalid command state %q", ErrInvalidConfiguration, c.State)
	}
	if c.State == CommandStateExecutionDone || c.State == CommandStateSettlementReported {
		if !jhlp2Digest.MatchString(c.EvidenceDigestHex) || c.EvidenceReference == "" {
			return fmt.Errorf("%w: command %s requires valid evidence digest and reference", ErrJournalInvalidTransition, c.State)
		}
	}
	return nil
}

func checkImmutableString(field, existing, incoming string) error {
	if existing != "" && incoming != "" && existing != incoming {
		return fmt.Errorf("%w: %s mismatch", ErrJournalConflict, field)
	}
	return nil
}

func isValidRunState(s string) bool {
	return runStateRank(s) > 0
}

func isTerminalRunState(s string) bool {
	switch s {
	case RunStateSucceeded, RunStateCompileError, RunStateBuildTimeout,
		RunStateSystemError, RunStateCancelled, RunStateAborted:
		return true
	default:
		return false
	}
}

func runStateRank(s string) int {
	switch s {
	case RunStatePendingLaunch:
		return 1
	case RunStateGrantConsumed:
		return 2
	case RunStateRunning, RunStateUnresolved:
		return 3
	case RunStateSucceeded, RunStateCompileError, RunStateBuildTimeout,
		RunStateSystemError, RunStateCancelled, RunStateAborted:
		return 4
	default:
		return 0
	}
}

func commandStateRank(s string) int {
	switch s {
	case CommandStateReceived:
		return 1
	case CommandStateAcknowledged:
		return 2
	case CommandStateExecutionDone:
		return 3
	case CommandStateSettlementReported:
		return 4
	default:
		return 0
	}
}

func compareCanonicalDecimal(a, b string) int {
	if len(a) != len(b) {
		if len(a) < len(b) {
			return -1
		}
		return 1
	}
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	default:
		return 0
	}
}
