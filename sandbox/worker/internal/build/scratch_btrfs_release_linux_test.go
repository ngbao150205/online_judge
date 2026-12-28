//go:build linux

package build

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestBtrfsReleaseHeavyWriteAndCancelRegression(t *testing.T) {
	if os.Getenv("KLTN_BTRFS_STRESS") != "1" {
		t.Skip("set KLTN_BTRFS_STRESS=1 on Linux root with real Btrfs mount")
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
			CommandTimeout:   20 * time.Second,
			VerifyPollPeriod: 50 * time.Millisecond,
		},
	}

	cases := []struct {
		name     string
		limitMiB uint64
		writeMiB int
		rounds   int
	}{
		{"q32_overfill_3x", 32, 40, 3},
		{"q64_overfill_3x", 64, 72, 3},
	}
	buf := make([]byte, 1024*1024)
	for i := range buf {
		buf[i] = byte((i*31 + 17) & 0xff)
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for r := 0; r < tc.rounds; r++ {
				id := fmt.Sprintf("day1-stress-%s-r%d-%d", tc.name, r, time.Now().UnixNano())
				ws, err := p.Acquire(context.Background(), id, 1000, 1000, tc.limitMiB*1024*1024)
				if err != nil {
					t.Fatalf("Acquire failed: %v", err)
				}
				f, err := os.Create(filepath.Join(ws.WorkerPath, "blob.bin"))
				if err != nil {
					_ = p.Release(context.Background(), ws)
					t.Fatalf("create blob failed: %v", err)
				}
				written := 0
				for i := 0; i < tc.writeMiB; i++ {
					n, wErr := f.Write(buf)
					written += n
					if wErr != nil {
						t.Logf("round=%d quota hit at %d bytes (%v)", r, written, wErr)
						break
					}
				}
				_ = f.Sync()
				_ = f.Close()

				if err := p.Release(context.Background(), ws); err != nil {
					t.Fatalf("Release failed (round %d): %v", r, err)
				}
			}
		})
	}
}
