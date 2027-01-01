package build

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

var (
	errBtrfsQgroupNotFound     = errors.New("Btrfs qgroup row not found")
	errBtrfsQgroupInconsistent = errors.New("Btrfs qgroup accounting is inconsistent; rescan required")
)

// BtrfsScratchConfig describes two paths to the same host Btrfs directory:
// WorkerRoot is visible in this process and DaemonRoot is the path visible to
// the Docker daemon. Deployments must bind the host directory at WorkerRoot in
// the Worker and configure DaemonRoot as its host path.
type BtrfsScratchConfig struct {
	WorkerRoot       string
	DaemonRoot       string
	MetadataRoot     string
	BtrfsExecutable  string
	CommandTimeout   time.Duration
	VerifyPollPeriod time.Duration
}

// BtrfsScratchWorkspaceProvider implements a hard per-subvolume qgroup limit.
// It invokes filesystem administration operations and therefore belongs in a
// dedicated host-side provisioner, never in the ordinary Worker container.
// It refuses non-Linux systems and filesystems without enabled, verifiable
// qgroups. tmpfs is not used as a disk-quota substitute.
type BtrfsScratchWorkspaceProvider struct {
	Config BtrfsScratchConfig
	mu     sync.Mutex
}

type btrfsScratchMetadata struct {
	Version       int    `json:"version"`
	OwnerIdentity string `json:"ownerIdentity"`
	SubvolumeID   uint64 `json:"subvolumeId"`
	WorkerPath    string `json:"workerPath"`
	DaemonPath    string `json:"daemonPath"`
	UID           uint32 `json:"uid"`
	GID           uint32 `json:"gid"`
	LimitBytes    uint64 `json:"limitBytes"`
	Verified      bool   `json:"verified"`
}

func (p *BtrfsScratchWorkspaceProvider) Acquire(ctx context.Context, identity string, uid, gid uint32, limitBytes uint64) (ScratchWorkspace, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.validateConfig(); err != nil {
		return ScratchWorkspace{}, err
	}
	if identity == "" || uid == 0 || gid == 0 || limitBytes == 0 {
		return ScratchWorkspace{}, errors.New("invalid scratch ownership or quota request")
	}
	unlock, err := p.lockIdentity(identity)
	if err != nil {
		return ScratchWorkspace{}, err
	}
	defer unlock()
	ctx, cancel := context.WithTimeout(ctx, p.commandTimeout())
	defer cancel()
	key := scratchIdentityKey(identity)
	workerPath := filepath.Join(p.Config.WorkerRoot, key)
	daemonPath := filepath.Join(p.Config.DaemonRoot, key)
	metadataPath := filepath.Join(p.Config.MetadataRoot, key+".json")
	meta, err := p.readMetadata(metadataPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return ScratchWorkspace{}, err
	}
	if errors.Is(err, os.ErrNotExist) {
		if _, statErr := os.Lstat(workerPath); statErr == nil {
			return ScratchWorkspace{}, errors.New("refusing to adopt an unowned existing scratch subvolume")
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return ScratchWorkspace{}, statErr
		}
		if _, err := p.run(ctx, "subvolume", "create", workerPath); err != nil {
			return ScratchWorkspace{}, fmt.Errorf("create scratch subvolume: %w", err)
		}
		id, err := p.subvolumeID(ctx, workerPath)
		if err != nil {
			return ScratchWorkspace{}, err
		}
		meta = btrfsScratchMetadata{Version: 1, OwnerIdentity: identity, SubvolumeID: id,
			WorkerPath: workerPath, DaemonPath: daemonPath, UID: uid, GID: gid, LimitBytes: limitBytes}
		if err := p.writeMetadata(metadataPath, meta); err != nil {
			return ScratchWorkspace{}, fmt.Errorf("persist scratch ownership before quota setup: %w", err)
		}
	} else if meta.Version != 1 || meta.OwnerIdentity != identity || meta.SubvolumeID == 0 ||
		meta.WorkerPath != workerPath || meta.DaemonPath != daemonPath || meta.UID != uid || meta.GID != gid || meta.LimitBytes != limitBytes {
		return ScratchWorkspace{}, errors.New("scratch ownership or immutable quota metadata mismatch")
	}
	if err := p.verifySubvolume(ctx, workerPath, meta.SubvolumeID); err != nil {
		return ScratchWorkspace{}, err
	}
	if err := os.Chown(workerPath, int(uid), int(gid)); err != nil {
		return ScratchWorkspace{}, fmt.Errorf("set scratch uid/gid: %w", err)
	}
	if err := os.Chmod(workerPath, 0700); err != nil {
		return ScratchWorkspace{}, fmt.Errorf("set scratch permissions: %w", err)
	}
	info, err := os.Stat(workerPath)
	if err != nil {
		return ScratchWorkspace{}, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uid || stat.Gid != gid || info.Mode().Perm() != 0700 {
		return ScratchWorkspace{}, errors.New("scratch owner or mode verification failed")
	}
	qgroup := "0/" + strconv.FormatUint(meta.SubvolumeID, 10)
	if _, err := p.run(ctx, "qgroup", "limit", strconv.FormatUint(limitBytes, 10), qgroup, workerPath); err != nil {
		return ScratchWorkspace{}, fmt.Errorf("set hard Btrfs qgroup limit: %w", err)
	}
	observedUsage, effective, err := p.readQgroupAccounting(ctx, workerPath, qgroup)
	if err != nil {
		return ScratchWorkspace{}, err
	}
	if effective != limitBytes {
		return ScratchWorkspace{}, errors.New("Btrfs qgroup limit does not match requested hard limit")
	}
	if observedUsage > effective {
		return ScratchWorkspace{}, errors.New("Btrfs qgroup usage exceeds its hard limit")
	}
	meta.Verified = true
	if err := p.writeMetadata(metadataPath, meta); err != nil {
		return ScratchWorkspace{}, fmt.Errorf("persist verified scratch metadata: %w", err)
	}
	return ScratchWorkspace{Path: daemonPath, WorkerPath: workerPath, OwnerIdentity: identity, AccessUID: uid,
		AccessGID: gid, QuotaEnforced: true, EffectiveLimitBytes: effective, QgroupIdentity: qgroup,
		ObservedUsageBytes: observedUsage}, nil
}

func (p *BtrfsScratchWorkspaceProvider) Release(ctx context.Context, workspace ScratchWorkspace) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.validateConfig(); err != nil {
		return err
	}
	if workspace.OwnerIdentity == "" || workspace.Path == "" || workspace.WorkerPath == "" {
		return errors.New("scratch release requires complete ownership identity")
	}
	unlock, err := p.lockIdentity(workspace.OwnerIdentity)
	if err != nil {
		return err
	}
	defer unlock()
	key := scratchIdentityKey(workspace.OwnerIdentity)
	wantWorker := filepath.Join(p.Config.WorkerRoot, key)
	wantDaemon := filepath.Join(p.Config.DaemonRoot, key)
	if workspace.WorkerPath != wantWorker || workspace.Path != wantDaemon {
		return errors.New("refusing scratch cleanup outside the attempt-owned paths")
	}
	metadataPath := filepath.Join(p.Config.MetadataRoot, key+".json")
	meta, err := p.readMetadata(metadataPath)
	if err != nil {
		return err
	}
	wantQgroup := "0/" + strconv.FormatUint(meta.SubvolumeID, 10)
	if !meta.Verified || meta.OwnerIdentity != workspace.OwnerIdentity || meta.WorkerPath != wantWorker ||
		meta.DaemonPath != wantDaemon || meta.UID != workspace.AccessUID || meta.GID != workspace.AccessGID ||
		meta.LimitBytes != workspace.EffectiveLimitBytes || workspace.QgroupIdentity != wantQgroup || !workspace.QuotaEnforced {
		return errors.New("refusing scratch cleanup after ownership or verified quota mismatch")
	}
	ctx, cancel := context.WithTimeout(ctx, p.commandTimeout())
	defer cancel()
	qgroup := wantQgroup
	fsRoot, err := p.filesystemRoot()
	if err != nil {
		return err
	}
	_, initialStatErr := os.Lstat(wantWorker)
	if initialStatErr == nil {
		if err := p.verifySubvolume(ctx, wantWorker, meta.SubvolumeID); err != nil {
			return err
		}
		if _, err := p.readQgroupLimit(ctx, wantWorker, qgroup); err != nil {
			return fmt.Errorf("scratch quota no longer verifiable; refusing cleanup: %w", err)
		}
		if _, err := p.run(ctx, "subvolume", "delete", "--commit-after", wantWorker); err != nil {
			return fmt.Errorf("delete owned scratch subvolume: %w", err)
		}
	} else if !errors.Is(initialStatErr, os.ErrNotExist) {
		return fmt.Errorf("stat owned scratch subvolume: %w", initialStatErr)
	}
	subvolIDStr := strconv.FormatUint(meta.SubvolumeID, 10)
	deadline := time.Now().Add(p.commandTimeout())
	subvolSynced := false
	var lastDestroyErr error
	var lastZeroWaitErr error
	for {
		_, statErr := os.Lstat(wantWorker)
		if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
			return fmt.Errorf("verify scratch path removal: %w", statErr)
		}
		if errors.Is(statErr, os.ErrNotExist) && !subvolSynced {
			if _, err := p.run(ctx, "subvolume", "sync", fsRoot, subvolIDStr); err != nil {
				return fmt.Errorf("sync deleted scratch subvolume %s: %w", subvolIDStr, err)
			}
			subvolSynced = true
		}
		qgroupOutput, qgroupShowErr := p.run(ctx, "qgroup", "show", "--sync", "--raw", "-r", fsRoot)
		if qgroupShowErr != nil {
			return fmt.Errorf("verify scratch qgroup removal: %w", qgroupShowErr)
		}
		rfer, excl, qgroupPresent, parseErr := parseBtrfsQgroupRow(string(qgroupOutput), qgroup)
		if parseErr != nil {
			return fmt.Errorf("verify scratch qgroup accounting: %w", parseErr)
		}
		if errors.Is(statErr, os.ErrNotExist) && !qgroupPresent {
			break
		}
		if errors.Is(statErr, os.ErrNotExist) && qgroupPresent {
			if rfer == 0 && excl == 0 {
				_, lastDestroyErr = p.run(ctx, "qgroup", "destroy", qgroup, fsRoot)
				lastZeroWaitErr = nil
			} else {
				// Never destroy a qgroup while kernel cleaner still tracks non-zero extents.
				lastZeroWaitErr = fmt.Errorf("qgroup %s still has non-zero accounting (rfer=%d excl=%d)", qgroup, rfer, excl)
				subvolSynced = false
			}
		}
		if time.Now().After(deadline) {
			if lastDestroyErr != nil {
				return fmt.Errorf("scratch subvolume or qgroup remains after delete; cleanup unresolved (last qgroup destroy error: %w)", lastDestroyErr)
			}
			if lastZeroWaitErr != nil {
				return fmt.Errorf("scratch qgroup remains non-zero after delete; refusing qgroup destroy (%w)", lastZeroWaitErr)
			}
			return errors.New("scratch subvolume or qgroup remains after delete; cleanup unresolved")
		}
		select {
		case <-ctx.Done():
			if lastDestroyErr != nil {
				return fmt.Errorf("%w (last qgroup destroy error: %v)", ctx.Err(), lastDestroyErr)
			}
			if lastZeroWaitErr != nil {
				return fmt.Errorf("%w (%v)", ctx.Err(), lastZeroWaitErr)
			}
			return ctx.Err()
		case <-time.After(p.verifyPollPeriod()):
		}
	}
	if err := os.Remove(metadataPath); err != nil {
		return fmt.Errorf("remove scratch ownership metadata: %w", err)
	}
	return nil
}

// ConfirmReleased is used only with a previously verified, durable workspace
// record after an interrupted release. It never deletes or adopts resources.
func (p *BtrfsScratchWorkspaceProvider) ConfirmReleased(ctx context.Context, workspace ScratchWorkspace) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.validateConfig(); err != nil {
		return err
	}
	key := scratchIdentityKey(workspace.OwnerIdentity)
	id, parseErr := strconv.ParseUint(strings.TrimPrefix(workspace.QgroupIdentity, "0/"), 10, 64)
	if workspace.OwnerIdentity == "" || !workspace.QuotaEnforced || workspace.EffectiveLimitBytes == 0 ||
		parseErr != nil || id == 0 || workspace.QgroupIdentity != "0/"+strconv.FormatUint(id, 10) ||
		workspace.WorkerPath != filepath.Join(p.Config.WorkerRoot, key) ||
		workspace.Path != filepath.Join(p.Config.DaemonRoot, key) {
		return errors.New("cannot verify release outside the recorded attempt workspace")
	}
	unlock, err := p.lockIdentity(workspace.OwnerIdentity)
	if err != nil {
		return err
	}
	defer unlock()
	for _, path := range []string{workspace.WorkerPath, workspace.Path, filepath.Join(p.Config.MetadataRoot, key+".json")} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			return errors.New("scratch path or ownership metadata is not verified absent")
		}
	}
	fsRoot, err := p.filesystemRoot()
	if err != nil {
		return err
	}
	output, err := p.run(ctx, "qgroup", "show", "--sync", "--raw", "-r", fsRoot)
	if err != nil {
		return err
	}
	_, _, present, err := parseBtrfsQgroupRow(string(output), workspace.QgroupIdentity)
	if err != nil || present {
		return errors.New("scratch qgroup is not verified absent")
	}
	return nil
}

func (p *BtrfsScratchWorkspaceProvider) validateConfig() error {
	if runtime.GOOS != "linux" || os.Geteuid() != 0 {
		return errors.New("Btrfs scratch quotas require a privileged Linux host-side provisioner; do not grant SYS_ADMIN to the Worker container")
	}
	if !filepath.IsAbs(p.Config.WorkerRoot) || !filepath.IsAbs(p.Config.DaemonRoot) || !filepath.IsAbs(p.Config.MetadataRoot) ||
		!filepath.IsAbs(p.Config.BtrfsExecutable) || filepath.Clean(p.Config.WorkerRoot) != p.Config.WorkerRoot ||
		filepath.Clean(p.Config.DaemonRoot) != p.Config.DaemonRoot || filepath.Clean(p.Config.MetadataRoot) != p.Config.MetadataRoot ||
		p.Config.WorkerRoot == p.Config.MetadataRoot || p.Config.CommandTimeout < 0 {
		return errors.New("invalid Btrfs scratch provider configuration")
	}
	for _, path := range []string{p.Config.WorkerRoot, p.Config.DaemonRoot, p.Config.MetadataRoot} {
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("scratch provider root is not an existing physical directory: %s", path)
		}
	}
	metaInfo, err := os.Stat(p.Config.MetadataRoot)
	metaStat, ok := func() (*syscall.Stat_t, bool) {
		if metaInfo == nil {
			return nil, false
		}
		value, valid := metaInfo.Sys().(*syscall.Stat_t)
		return value, valid
	}()
	if err != nil || !ok || metaStat.Uid != 0 || metaInfo.Mode().Perm() != 0700 {
		return errors.New("scratch metadata root must be private (mode 0700 or stricter)")
	}
	fsRoot, err := p.filesystemRoot()
	if err != nil {
		return err
	}
	fsShow, err := p.run(context.Background(), "filesystem", "show", "--raw", fsRoot)
	if err != nil {
		return fmt.Errorf("Btrfs filesystem unavailable: %w", err)
	}
	if _, err := p.run(context.Background(), "quota", "rescan", "--wait-norescan", fsRoot); err != nil {
		return fmt.Errorf("Btrfs quota rescan did not reach a verified complete state: %w", err)
	}
	quotaStatus, err := p.run(context.Background(), "quota", "status", fsRoot)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unknown token 'status'") {
			uuid, uuidErr := parseBtrfsFilesystemUUID(string(fsShow))
			if uuidErr != nil {
				return fmt.Errorf("Btrfs quota status unavailable and filesystem UUID missing: %w", uuidErr)
			}
			if sysfsErr := checkBtrfsSysfsQuotaStatus(uuid); sysfsErr != nil {
				return sysfsErr
			}
		} else {
			return fmt.Errorf("Btrfs quota status unavailable: %w", err)
		}
	} else if err := parseBtrfsQuotaStatus(string(quotaStatus)); err != nil {
		return err
	}
	if _, err := p.run(context.Background(), "qgroup", "show", "--sync", "--raw", "-r", fsRoot); err != nil {
		return fmt.Errorf("Btrfs qgroups unavailable or disabled: %w", err)
	}
	return nil
}

func parseBtrfsQuotaStatus(output string) error {
	values := make(map[string]string)
	for _, line := range strings.Split(output, "\n") {
		parts := strings.SplitN(strings.TrimSpace(line), ":", 2)
		if len(parts) == 2 {
			values[strings.ToLower(strings.TrimSpace(parts[0]))] = strings.ToLower(strings.TrimSpace(parts[1]))
		}
	}
	if values["enabled"] != "yes" || !strings.HasPrefix(values["mode"], "qgroup") || values["inconsistent"] != "no" {
		return errors.New("Btrfs quotas must be enabled in consistent qgroup mode")
	}
	return nil
}

func (p *BtrfsScratchWorkspaceProvider) subvolumeID(ctx context.Context, path string) (uint64, error) {
	output, err := p.run(ctx, "subvolume", "show", "--raw", path)
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(output), "\n") {
		fields := strings.SplitN(strings.TrimSpace(line), ":", 2)
		if len(fields) == 2 && strings.TrimSpace(fields[0]) == "Subvolume ID" {
			id, parseErr := strconv.ParseUint(strings.TrimSpace(fields[1]), 10, 64)
			if parseErr == nil && id > 0 {
				return id, nil
			}
		}
	}
	return 0, errors.New("Btrfs did not provide a valid subvolume ID")
}

func (p *BtrfsScratchWorkspaceProvider) verifySubvolume(ctx context.Context, path string, id uint64) error {
	actual, err := p.subvolumeID(ctx, path)
	if err != nil {
		return err
	}
	if actual != id {
		return errors.New("scratch subvolume identity changed")
	}
	return nil
}

func (p *BtrfsScratchWorkspaceProvider) readQgroupLimit(ctx context.Context, path, qgroup string) (uint64, error) {
	_, limit, err := p.readQgroupAccounting(ctx, path, qgroup)
	return limit, err
}

func (p *BtrfsScratchWorkspaceProvider) readQgroupAccounting(ctx context.Context, path, qgroup string) (uint64, uint64, error) {
	output, err := p.run(ctx, "qgroup", "show", "--sync", "--raw", "-r", path)
	if err != nil {
		return 0, 0, fmt.Errorf("read Btrfs qgroup state: %w", err)
	}
	return parseBtrfsQgroupAccounting(string(output), qgroup)
}

func parseBtrfsQgroupLimit(output, qgroup string) (uint64, error) {
	_, limit, err := parseBtrfsQgroupAccounting(output, qgroup)
	return limit, err
}

func parseBtrfsQgroupAccounting(output, qgroup string) (uint64, uint64, error) {
	if strings.Contains(strings.ToLower(output), "inconsistent") {
		return 0, 0, errBtrfsQgroupInconsistent
	}
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 || fields[0] != qgroup {
			continue
		}
		usage, usageErr := strconv.ParseUint(fields[1], 10, 64)
		limit, parseErr := strconv.ParseUint(fields[3], 10, 64)
		if usageErr != nil || parseErr != nil || limit == 0 {
			return 0, 0, errors.New("Btrfs qgroup usage or finite referenced-byte limit is unavailable")
		}
		return usage, limit, nil
	}
	return 0, 0, errBtrfsQgroupNotFound
}

func (p *BtrfsScratchWorkspaceProvider) ObservedUsage(ctx context.Context, workspace ScratchWorkspace) (uint64, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.validateConfig(); err != nil {
		return 0, err
	}
	if workspace.OwnerIdentity == "" {
		return 0, errors.New("scratch usage request requires attempt identity")
	}
	unlock, err := p.lockIdentity(workspace.OwnerIdentity)
	if err != nil {
		return 0, err
	}
	defer unlock()
	key := scratchIdentityKey(workspace.OwnerIdentity)
	workerPath := filepath.Join(p.Config.WorkerRoot, key)
	daemonPath := filepath.Join(p.Config.DaemonRoot, key)
	if workspace.OwnerIdentity == "" || workspace.WorkerPath != workerPath || workspace.Path != daemonPath {
		return 0, errors.New("scratch usage request does not match attempt-owned paths")
	}
	meta, err := p.readMetadata(filepath.Join(p.Config.MetadataRoot, key+".json"))
	if err != nil {
		return 0, err
	}
	if !meta.Verified || meta.OwnerIdentity != workspace.OwnerIdentity || meta.WorkerPath != workerPath ||
		meta.DaemonPath != daemonPath || meta.SubvolumeID == 0 || meta.UID != workspace.AccessUID ||
		meta.GID != workspace.AccessGID || meta.LimitBytes != workspace.EffectiveLimitBytes || !workspace.QuotaEnforced ||
		workspace.QgroupIdentity != "0/"+strconv.FormatUint(meta.SubvolumeID, 10) {
		return 0, errors.New("scratch usage ownership or quota proof mismatch")
	}
	if err := p.verifySubvolume(ctx, workerPath, meta.SubvolumeID); err != nil {
		return 0, err
	}
	usage, limit, err := p.readQgroupAccounting(ctx, workerPath, "0/"+strconv.FormatUint(meta.SubvolumeID, 10))
	if err != nil {
		return 0, err
	}
	if limit != meta.LimitBytes || usage > limit {
		return 0, errors.New("scratch qgroup usage or hard limit is inconsistent")
	}
	return usage, nil
}

func (p *BtrfsScratchWorkspaceProvider) readMetadata(path string) (btrfsScratchMetadata, error) {
	var meta btrfsScratchMetadata
	info, err := os.Lstat(path)
	if err != nil {
		return meta, err
	}
	owner, ok := info.Sys().(*syscall.Stat_t)
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm() != 0600 || !ok || owner.Uid != 0 {
		return meta, errors.New("scratch ownership metadata is not a private regular file")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return meta, err
	}
	if err := json.Unmarshal(data, &meta); err != nil {
		return meta, err
	}
	return meta, nil
}

func (p *BtrfsScratchWorkspaceProvider) writeMetadata(path string, meta btrfsScratchMetadata) error {
	data, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	file, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0600)
	if errors.Is(err, os.ErrExist) {
		if removeErr := os.Remove(tmp); removeErr != nil {
			return removeErr
		}
		file, err = os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0600)
	}
	if err != nil {
		return err
	}
	if _, err := file.Write(data); err != nil {
		_ = file.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	dir, err := os.Open(filepath.Dir(path))
	if err == nil {
		defer dir.Close()
		err = dir.Sync()
	}
	return err
}

func (p *BtrfsScratchWorkspaceProvider) run(ctx context.Context, args ...string) ([]byte, error) {
	commandCtx, cancel := context.WithTimeout(ctx, p.commandTimeout())
	defer cancel()
	cmd := exec.CommandContext(commandCtx, p.Config.BtrfsExecutable, args...)
	output, err := cmd.CombinedOutput()
	if commandCtx.Err() != nil {
		return nil, commandCtx.Err()
	}
	if err != nil {
		return nil, fmt.Errorf("btrfs %s failed: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(output)))
	}
	return output, nil
}

func (p *BtrfsScratchWorkspaceProvider) lockIdentity(identity string) (func(), error) {
	path := filepath.Join(p.Config.MetadataRoot, scratchIdentityKey(identity)+".lock")
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		_ = file.Close()
		return nil, err
	}
	return func() {
		_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
		_ = file.Close()
	}, nil
}

func (p *BtrfsScratchWorkspaceProvider) commandTimeout() time.Duration {
	if p.Config.CommandTimeout <= 0 {
		return 10 * time.Second
	}
	return p.Config.CommandTimeout
}

func (p *BtrfsScratchWorkspaceProvider) verifyPollPeriod() time.Duration {
	if p.Config.VerifyPollPeriod <= 0 {
		return 100 * time.Millisecond
	}
	return p.Config.VerifyPollPeriod
}

func scratchIdentityKey(identity string) string {
	sum := sha256.Sum256([]byte(identity))
	return hex.EncodeToString(sum[:])
}

var _ ScratchWorkspaceProvider = (*BtrfsScratchWorkspaceProvider)(nil)
var _ ScratchWorkspaceUsageProvider = (*BtrfsScratchWorkspaceProvider)(nil)

var (
	btrfsUUIDLinePattern  = regexp.MustCompile(`(?i)\buuid:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b`)
	btrfsUUIDExactPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	mountInfoUnescaper    = strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
)

func (p *BtrfsScratchWorkspaceProvider) filesystemRoot() (string, error) {
	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return "", fmt.Errorf("read /proc/self/mountinfo: %w", err)
	}
	return parseBtrfsMountInfo(data, p.Config.WorkerRoot)
}

func parseBtrfsMountInfo(data []byte, target string) (string, error) {
	cleanTarget := filepath.Clean(target)
	if !filepath.IsAbs(cleanTarget) {
		return "", errors.New("Btrfs target path must be absolute")
	}
	bestMP := ""
	bestFS := ""
	bestLen := -1
	for _, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.SplitN(line, " - ", 2)
		if len(parts) != 2 {
			continue
		}
		pre := strings.Fields(parts[0])
		post := strings.Fields(parts[1])
		if len(pre) < 5 || len(post) < 1 {
			continue
		}
		mp := filepath.Clean(mountInfoUnescaper.Replace(pre[4]))
		matches := cleanTarget == mp ||
			(mp == "/" && strings.HasPrefix(cleanTarget, "/")) ||
			strings.HasPrefix(cleanTarget, mp+"/")
		if matches && len(mp) >= bestLen {
			bestLen = len(mp)
			bestMP = mp
			bestFS = post[0]
		}
	}
	if bestLen < 0 || bestFS != "btrfs" {
		return "", fmt.Errorf("path is not backed by a Btrfs mount: %s", cleanTarget)
	}
	return bestMP, nil
}

func parseBtrfsFilesystemUUID(output string) (string, error) {
	matches := btrfsUUIDLinePattern.FindAllStringSubmatch(output, -1)
	if len(matches) != 1 || len(matches[0]) != 2 {
		return "", errors.New("unable to parse unique Btrfs filesystem UUID")
	}
	uuid := strings.ToLower(matches[0][1])
	if !btrfsUUIDExactPattern.MatchString(uuid) {
		return "", errors.New("invalid Btrfs filesystem UUID")
	}
	return uuid, nil
}

func checkBtrfsSysfsQuotaStatus(uuid string) error {
	if !btrfsUUIDExactPattern.MatchString(uuid) {
		return errors.New("invalid Btrfs filesystem UUID")
	}
	base := filepath.Join("/sys/fs/btrfs", uuid, "qgroups")
	readVal := func(name string) (string, error) {
		raw, err := os.ReadFile(filepath.Join(base, name))
		if err != nil {
			return "", fmt.Errorf("read Btrfs sysfs qgroups/%s: %w", name, err)
		}
		return strings.TrimSpace(string(raw)), nil
	}
	enabled, err := readVal("enabled")
	if err != nil {
		return err
	}
	mode, err := readVal("mode")
	if err != nil {
		return err
	}
	inconsistent, err := readVal("inconsistent")
	if err != nil {
		return err
	}
	return parseBtrfsSysfsQuotaValues(enabled, mode, inconsistent)
}

func parseBtrfsSysfsQuotaValues(enabled, mode, inconsistent string) error {
	e := strings.ToLower(strings.TrimSpace(enabled))
	m := strings.ToLower(strings.TrimSpace(mode))
	i := strings.ToLower(strings.TrimSpace(inconsistent))
	if e != "1" || !strings.HasPrefix(m, "qgroup") || i != "0" {
		return errors.New("Btrfs quotas must be enabled in consistent qgroup mode")
	}
	return nil
}

func parseBtrfsQgroupRow(output, qgroup string) (rfer, excl uint64, present bool, err error) {
	isValidQgroupID := func(id string) bool {
		level, subvol, ok := strings.Cut(id, "/")
		if !ok || level == "" || subvol == "" || strings.Contains(subvol, "/") {
			return false
		}
		if _, parseErr := strconv.ParseUint(level, 10, 64); parseErr != nil {
			return false
		}
		if _, parseErr := strconv.ParseUint(subvol, 10, 64); parseErr != nil {
			return false
		}
		return true
	}

	if !isValidQgroupID(qgroup) {
		return 0, 0, false, fmt.Errorf("invalid btrfs qgroup id %q", qgroup)
	}

	for lineNum, rawLine := range strings.Split(output, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}

		lower := strings.ToLower(line)
		if strings.Contains(lower, "inconsistent") || strings.Contains(lower, "rescan is running") {
			return 0, 0, false, fmt.Errorf("%w: %s", errBtrfsQgroupInconsistent, line)
		}
		if strings.HasPrefix(lower, "warning:") || strings.HasPrefix(lower, "error:") {
			return 0, 0, false, fmt.Errorf("btrfs qgroup output line %d reported message: %s", lineNum+1, line)
		}

		fields := strings.Fields(line)
		if strings.EqualFold(fields[0], "qgroupid") {
			continue
		}
		hasDash := false
		isRule := true
		for _, r := range line {
			switch r {
			case '-':
				hasDash = true
			case ' ', '\t':
			default:
				isRule = false
			}
		}
		if hasDash && isRule {
			continue
		}

		if !isValidQgroupID(fields[0]) {
			return 0, 0, false, fmt.Errorf("invalid btrfs qgroup row at line %d: %q", lineNum+1, line)
		}
		if len(fields) < 3 {
			return 0, 0, fields[0] == qgroup, fmt.Errorf("incomplete btrfs qgroup row at line %d: %q", lineNum+1, line)
		}
		if fields[0] != qgroup {
			continue
		}
		if present {
			return 0, 0, true, fmt.Errorf("duplicate btrfs qgroup row for %q at line %d", qgroup, lineNum+1)
		}

		rfer, err = strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			return 0, 0, true, fmt.Errorf("invalid btrfs qgroup referenced value for %q at line %d: %w", qgroup, lineNum+1, err)
		}
		excl, err = strconv.ParseUint(fields[2], 10, 64)
		if err != nil {
			return 0, 0, true, fmt.Errorf("invalid btrfs qgroup exclusive value for %q at line %d: %w", qgroup, lineNum+1, err)
		}
		present = true
	}

	return rfer, excl, present, nil
}

func btrfsQgroupRowPresent(output, qgroup string) bool {
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 1 && fields[0] == qgroup {
			return true
		}
	}
	return false
}
