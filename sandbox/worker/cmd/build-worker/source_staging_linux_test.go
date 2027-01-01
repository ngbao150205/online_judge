//go:build linux

package main

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

func TestStageSourceWithRealScratchQuota(t *testing.T) {
	if os.Getenv("JUDGE_SPV2_QUOTA_INTEGRATION") != "true" {
		t.Skip("requires a privileged Linux Btrfs qgroup host")
	}
	root, meta := os.Getenv("KLTN_BTRFS_ROOT"), os.Getenv("KLTN_BTRFS_META")
	if root == "" || meta == "" {
		t.Fatal("configure KLTN_BTRFS_ROOT and KLTN_BTRFS_META with isolated test directories")
	}
	identity, err := newUUIDv4()
	if err != nil {
		t.Fatal(err)
	}
	const limit = 32 << 20
	provider := &build.BtrfsScratchWorkspaceProvider{Config: build.BtrfsScratchConfig{
		WorkerRoot: root, DaemonRoot: root, MetadataRoot: meta,
		BtrfsExecutable: "/usr/bin/btrfs", CommandTimeout: 30 * time.Second,
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	ws, err := provider.Acquire(ctx, "source-staging-"+identity, 1000, 1000, limit)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := provider.Release(context.Background(), ws); err != nil {
			t.Errorf("release %s: %v", ws.QgroupIdentity, err)
			return
		}
		if _, err := os.Lstat(ws.WorkerPath); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("workspace removal not verified: %v", err)
		}
	})
	// Leave less than 64 KiB of headroom. Use incompressible data and sync
	// the prefill so this exercises the kernel quota on the real staging path.
	prefill := make([]byte, limit-(32<<10))
	if _, err := rand.Read(prefill); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(filepath.Join(ws.WorkerPath, "prefill"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	n, writeErr := f.Write(prefill)
	syncErr, closeErr := f.Sync(), f.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil || n != len(prefill) {
		t.Fatalf("prefill write %d/%d: %v", n, len(prefill), err)
	}
	usage, err := provider.ObservedUsage(ctx, ws)
	if err != nil || usage >= limit || limit-usage >= 64<<10 {
		t.Fatalf("prefill quota accounting: usage=%d err=%v", usage, err)
	}
	source := make([]byte, 64<<10)
	if _, err := rand.Read(source); err != nil {
		t.Fatal(err)
	}
	err = classifyWorkspaceSourceError(stageSourceFile(ws.WorkerPath, "main.js", source), workspaceQuotaEvidence{
		Verified: ws.QuotaEnforced, EffectiveBytes: strconv.FormatUint(ws.EffectiveLimitBytes, 10), QgroupIdentity: ws.QgroupIdentity,
	})
	var quotaErr *scratchQuotaExceededError
	if !errors.As(err, &quotaErr) || !errors.Is(err, syscall.EDQUOT) || errors.Is(err, syscall.ENOSPC) {
		t.Fatalf("expected trusted staging EDQUOT: %v", err)
	}
	t.Logf("verified %s qgroup=%s usage=%d limit=%d", buildScratchQuotaExceeded, ws.QgroupIdentity, usage, limit)
}
