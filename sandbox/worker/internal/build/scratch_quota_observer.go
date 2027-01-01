package build

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

const scratchQuotaExceededCode = "BUILD_SCRATCH_QUOTA_EXCEEDED"

var errScratchQuotaUnsupported = errors.New("scratch quota eBPF observer requires linux")

// ScratchQuotaTarget identifies the exact Btrfs subvolume and filesystem UUID
// backing a container's /workspace bind mount.
type ScratchQuotaTarget struct {
	Enabled     bool
	FSID        [16]byte
	SubvolumeID uint64
}

// ScratchQuotaEvidence captures kernel-level quota/ENOSPC signals scoped to a
// single container cgroup v2 directory.
type ScratchQuotaEvidence struct {
	Active          bool
	ObservationOK   bool
	SysEDQUOT       uint64
	SysENOSPC       uint64
	BtrfsDataEDQUOT uint64
	BtrfsMetaEDQUOT uint64
	ObserverError   string
}

// ScratchQuotaHandle tracks one running container task and must be finished
// after task exit and before task/cgroup deletion.
type ScratchQuotaHandle interface {
	Finish() ScratchQuotaEvidence
}

// ScratchQuotaObserver attaches kernel probes once at process startup and
// tracks active container cgroups in O(1) via a BPF hash map.
type ScratchQuotaObserver interface {
	Begin(cgroupID uint64, target ScratchQuotaTarget) (ScratchQuotaHandle, error)
	Close() error
}

func parseQgroupSubvolumeID(qgroupID string) (uint64, error) {
	trimmed := strings.TrimSpace(qgroupID)
	if !strings.HasPrefix(trimmed, "0/") {
		return 0, fmt.Errorf("unsupported qgroup id %q: expected 0/<subvol-id>", qgroupID)
	}
	idStr := strings.TrimPrefix(trimmed, "0/")
	if idStr == "" {
		return 0, errors.New("empty qgroup subvolume id")
	}
	id, err := strconv.ParseUint(idStr, 10, 64)
	if err != nil || id == 0 {
		return 0, fmt.Errorf("invalid qgroup subvolume id %q", qgroupID)
	}
	return id, nil
}

// shouldClassifyScratchQuotaExceeded enforces the strict fail-closed rule:
// caller must run this ONLY after checking output cap, OOM, CPU limit, wall
// timeout, and cancellation.
func shouldClassifyScratchQuotaExceeded(quotaEnforced bool, qgroupID string, exitCode int, ev ScratchQuotaEvidence) bool {
	if !quotaEnforced || exitCode == 0 {
		return false
	}
	if _, err := parseQgroupSubvolumeID(qgroupID); err != nil {
		return false
	}
	if !ev.Active || !ev.ObservationOK {
		return false
	}
	if ev.SysENOSPC != 0 {
		return false
	}
	return ev.SysEDQUOT > 0 && (ev.BtrfsDataEDQUOT > 0 || ev.BtrfsMetaEDQUOT > 0)
}