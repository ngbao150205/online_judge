package build

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReadCgroupV2StatsOOMGroupKill(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "memory.events"), []byte("low 0\nhigh 0\nmax 1\noom 1\noom_kill 0\noom_group_kill 2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "cpu.stat"), []byte("usage_usec 42900\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	oom, cpuMs := readCgroupV2Stats(dir)
	if !oom || cpuMs != 42 {
		t.Fatalf("readCgroupV2Stats = (oom=%v, cpuMs=%d), want (true, 42)", oom, cpuMs)
	}
}
