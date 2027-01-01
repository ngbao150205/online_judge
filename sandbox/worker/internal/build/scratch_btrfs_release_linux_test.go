//go:build linux

package build

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestBtrfsReleaseHeavyWriteQuotaEnforcement(t *testing.T) {
	if os.Getenv("KLTN_BTRFS_STRESS") != "1" {
		t.Skip("set KLTN_BTRFS_STRESS=1 on a privileged Linux host with a real Btrfs qgroup mount")
	}
	root := os.Getenv("KLTN_BTRFS_ROOT")
	meta := os.Getenv("KLTN_BTRFS_META")
	if root == "" || meta == "" {
		t.Fatal("KLTN_BTRFS_ROOT and KLTN_BTRFS_META are required")
	}
	p := &BtrfsScratchWorkspaceProvider{
		Config: BtrfsScratchConfig{
			WorkerRoot:       root,
			DaemonRoot:       root,
			MetadataRoot:     meta,
			BtrfsExecutable:  "/usr/bin/btrfs",
			CommandTimeout:   30 * time.Second,
			VerifyPollPeriod: 50 * time.Millisecond,
		},
	}

	const mib = uint64(1024 * 1024)
	cases := []struct {
		name     string
		limitMiB uint64
	}{
		{name: "q32", limitMiB: 32},
		{name: "q64", limitMiB: 64},
	}
	buf := make([]byte, mib)
	for i := range buf {
		buf[i] = byte((i*31 + 17) & 0xff)
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			limitBytes := tc.limitMiB * mib
			identity := fmt.Sprintf("day2-btrfs-%s-%d", tc.name, time.Now().UnixNano())
			ctx := context.Background()
			ws, err := p.Acquire(ctx, identity, 1000, 1000, limitBytes)
			if err != nil {
				t.Fatalf("Acquire failed closed or failed to establish hard quota: %v", err)
			}
			released := false
			t.Cleanup(func() {
				if !released {
					if releaseErr := p.Release(context.Background(), ws); releaseErr != nil {
						t.Errorf("cleanup Release failed; scratch may remain unresolved: %v", releaseErr)
					}
				}
			})

			if !ws.QuotaEnforced || ws.EffectiveLimitBytes != limitBytes || ws.OwnerIdentity != identity {
				t.Fatalf("Acquire returned invalid quota proof: enforced=%v effective=%d requested=%d owner=%q",
					ws.QuotaEnforced, ws.EffectiveLimitBytes, limitBytes, ws.OwnerIdentity)
			}
			actualSubvolumeID, err := p.subvolumeID(ctx, ws.WorkerPath)
			if err != nil {
				t.Fatalf("read real subvolume ID: %v", err)
			}
			wantQgroup := fmt.Sprintf("0/%d", actualSubvolumeID)
			if ws.QgroupIdentity != wantQgroup {
				t.Fatalf("qgroup identity = %q, want actual subvolume qgroup %q", ws.QgroupIdentity, wantQgroup)
			}
			initialUsage, actualLimit, err := p.readQgroupAccounting(ctx, ws.WorkerPath, wantQgroup)
			if err != nil {
				t.Fatalf("read initial qgroup accounting: %v", err)
			}
			if actualLimit != limitBytes || initialUsage > actualLimit {
				t.Fatalf("initial qgroup state usage=%d limit=%d, requested limit=%d", initialUsage, actualLimit, limitBytes)
			}
			metadataPath := filepath.Join(meta, scratchIdentityKey(identity)+".json")
			if _, err := os.Stat(metadataPath); err != nil {
				t.Fatalf("provider did not persist verified ownership metadata: %v", err)
			}
			t.Logf("acquired subvolume=%d qgroup=%s initialUsageBytes=%d hardLimitBytes=%d",
				actualSubvolumeID, wantQgroup, initialUsage, actualLimit)

			// First prove a workload below the configured hard limit can complete.
			belowTarget := int(tc.limitMiB/2) * int(mib)
			filePath := filepath.Join(ws.WorkerPath, "quota-probe.bin")
			f, err := os.OpenFile(filePath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
			if err != nil {
				t.Fatalf("create below-limit probe: %v", err)
			}
			belowWritten, belowWriteErr := writeBytes(f, buf, belowTarget)
			belowSyncErr := f.Sync()
			belowCloseErr := f.Close()
			if belowWritten != belowTarget || belowWriteErr != nil || belowSyncErr != nil || belowCloseErr != nil {
				t.Fatalf("below-limit write failed: written=%d target=%d write=%v sync=%v close=%v",
					belowWritten, belowTarget, belowWriteErr, belowSyncErr, belowCloseErr)
			}
			belowUsage, err := p.ObservedUsage(ctx, ws)
			if err != nil {
				t.Fatalf("provider could not verify below-limit qgroup accounting: %v", err)
			}
			if belowUsage <= initialUsage || belowUsage >= limitBytes {
				t.Fatalf("below-limit qgroup usage=%d, initial=%d, limit=%d", belowUsage, initialUsage, limitBytes)
			}
			t.Logf("below-limit completed bytes=%d qgroupUsageBytes=%d hardLimitBytes=%d", belowWritten, belowUsage, limitBytes)

			// Attempt to write another full quota beyond the cap. A successful full
			// write, ENOSPC, or any unrelated error is not evidence of qgroup enforcement.
			extraTarget := int(tc.limitMiB) * int(mib)
			f, err = os.OpenFile(filePath, os.O_WRONLY|os.O_APPEND, 0)
			if err != nil {
				t.Fatalf("open above-limit probe: %v", err)
			}
			extraWritten := 0
			var writeErr error
			for extraWritten < extraTarget {
				n, err := f.Write(buf)
				extraWritten += n
				if err != nil {
					writeErr = err
					break
				}
				if n != len(buf) {
					writeErr = syscall.EIO
					break
				}
			}
			syncErr := f.Sync()
			closeErr := f.Close()
			quotaEvidence := errors.Is(writeErr, syscall.EDQUOT) || errors.Is(syncErr, syscall.EDQUOT) || errors.Is(closeErr, syscall.EDQUOT)
			if !quotaEvidence {
				if errors.Is(writeErr, syscall.ENOSPC) || errors.Is(syncErr, syscall.ENOSPC) || errors.Is(closeErr, syscall.ENOSPC) {
					t.Fatalf("filesystem ENOSPC is not qgroup proof: write=%v sync=%v close=%v", writeErr, syncErr, closeErr)
				}
				t.Fatalf("expected kernel EDQUOT from hard qgroup limit; bytes=%d/%d write=%v sync=%v close=%v",
					extraWritten, extraTarget, writeErr, syncErr, closeErr)
			}
			overUsage, err := p.ObservedUsage(ctx, ws)
			if err != nil {
				t.Fatalf("provider could not verify qgroup accounting after EDQUOT: %v", err)
			}
			if overUsage < belowUsage || overUsage > limitBytes {
				t.Fatalf("post-EDQUOT qgroup usage=%d, below usage=%d, hard limit=%d", overUsage, belowUsage, limitBytes)
			}
			t.Logf("EDQUOT confirmed extraWrittenBytes=%d/%d qgroupUsageBytes=%d hardLimitBytes=%d writeErr=%v syncErr=%v closeErr=%v",
				extraWritten, extraTarget, overUsage, limitBytes, writeErr, syncErr, closeErr)

			if err := p.Release(ctx, ws); err != nil {
				t.Fatalf("production provider Release failed: %v", err)
			}
			released = true
			if _, err := os.Lstat(ws.WorkerPath); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("scratch subvolume still exists after Release: err=%v", err)
			}
			if _, err := os.Lstat(metadataPath); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("ownership metadata still exists after Release: err=%v", err)
			}
			qgroupOutput, err := p.run(ctx, "qgroup", "show", "--sync", "--raw", "-r", root)
			if err != nil {
				t.Fatalf("read qgroup table after Release: %v", err)
			}
			_, _, present, err := parseBtrfsQgroupRow(string(qgroupOutput), wantQgroup)
			if err != nil || present {
				t.Fatalf("qgroup row remains after Release (present=%v err=%v)", present, err)
			}
			t.Logf("release verified subvolume absent, qgroup %s absent, metadata absent", wantQgroup)
		})
	}
}

func writeBytes(f *os.File, buf []byte, target int) (int, error) {
	written := 0
	for written < target {
		want := target - written
		if want > len(buf) {
			want = len(buf)
		}
		n, err := f.Write(buf[:want])
		written += n
		if err != nil {
			return written, err
		}
		if n != want {
			return written, syscall.EIO
		}
	}
	return written, nil
}
