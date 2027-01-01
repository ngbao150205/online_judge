//go:build !linux

package build

import "errors"

func newKernelScratchQuotaObserver() (ScratchQuotaObserver, error) {
	return nil, errors.New("scratch quota eBPF observer requires linux")
}

func resolveScratchQuotaTarget(_ string, _ bool, _ string) (ScratchQuotaTarget, error) {
	return ScratchQuotaTarget{}, errors.New("btrfs scratch quota target requires linux")
}

func cgroupIDForDir(_ string) (uint64, error) {
	return 0, errors.New("cgroup v2 id lookup requires linux")
}