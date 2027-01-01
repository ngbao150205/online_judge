//go:build linux

package build

import (
	"errors"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/asm"
	"github.com/cilium/ebpf/btf"
	"github.com/cilium/ebpf/link"
)

const (
	// BTRFS_IOC_FS_INFO = _IOR(0x94, 31, struct btrfs_ioctl_fs_info_args)
	btrfsIOCFSInfo              = 0x8400941f
	btrfsIOCFSInfoSize          = 1024
	btrfsIOCFSInfoFSIDOffset    = 16
	btrfsIOCFSInfoFSIDEnd       = 32
	scratchQuotaMapMaxEntries   = 1024
	scratchQuotaMapValueSize    = 56
	scratchQuotaMapSubvolOffset = 16
	scratchQuotaMapEDQUOTOffset = 24
	scratchQuotaMapENOSPCOffset = 32
	scratchQuotaMapDataOffset   = 40
	scratchQuotaMapMetaOffset   = 48
	errnoEDQUOT                 = -122
	errnoENOSPC                 = -28
)

type scratchQuotaMapValue struct {
	ExpectedFSID     [16]byte
	ExpectedSubvolID uint64
	SysEDQUOT        uint64
	SysENOSPC        uint64
	BtrfsDataEDQUOT  uint64
	BtrfsMetaEDQUOT  uint64
}

type btrfsQuotaOffsets struct {
	inodeRoot       uint32
	rootKeyObjectID uint32
	rootFSInfo      uint32
	fsInfoFSDevices uint32
	fsDevicesFSID   uint32
}

type kernelScratchQuotaObserver struct {
	trackedMap *ebpf.Map
	progs      []*ebpf.Program
	links      []link.Link
}

type kernelScratchQuotaHandle struct {
	trackedMap *ebpf.Map
	cgroupID   uint64
	once       sync.Once
	evidence   ScratchQuotaEvidence
}

func resolveScratchQuotaTarget(workspaceDir string, quotaEnforced bool, qgroupID string) (ScratchQuotaTarget, error) {
	if !quotaEnforced {
		return ScratchQuotaTarget{}, nil
	}
	subvolID, err := parseQgroupSubvolumeID(qgroupID)
	if err != nil {
		return ScratchQuotaTarget{}, err
	}
	workspaceDir = strings.TrimSpace(workspaceDir)
	if workspaceDir == "" {
		return ScratchQuotaTarget{}, errors.New("workspace directory is empty")
	}
	f, err := os.Open(workspaceDir)
	if err != nil {
		return ScratchQuotaTarget{}, fmt.Errorf("open workspace dir for btrfs fsid: %w", err)
	}
	defer f.Close()

	var args [btrfsIOCFSInfoSize]byte
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), uintptr(btrfsIOCFSInfo), uintptr(unsafe.Pointer(&args[0])))
	if errno != 0 {
		return ScratchQuotaTarget{}, fmt.Errorf("BTRFS_IOC_FS_INFO failed on %s: %w", workspaceDir, errno)
	}
	var fsid [16]byte
	copy(fsid[:], args[btrfsIOCFSInfoFSIDOffset:btrfsIOCFSInfoFSIDEnd])
	if fsid == ([16]byte{}) {
		return ScratchQuotaTarget{}, errors.New("BTRFS_IOC_FS_INFO returned zero fsid")
	}
	return ScratchQuotaTarget{
		Enabled:     true,
		FSID:        fsid,
		SubvolumeID: subvolID,
	}, nil
}

func cgroupIDForDir(cgroupDir string) (uint64, error) {
	info, err := os.Stat(cgroupDir)
	if err != nil {
		return 0, fmt.Errorf("stat cgroup dir %s: %w", cgroupDir, err)
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st.Ino == 0 {
		return 0, fmt.Errorf("cgroup dir %s did not expose a valid inode id", cgroupDir)
	}
	return st.Ino, nil
}

func newKernelScratchQuotaObserver() (ScratchQuotaObserver, error) {
	if unsafe.Sizeof(scratchQuotaMapValue{}) != scratchQuotaMapValueSize {
		return nil, fmt.Errorf("unexpected scratchQuotaMapValue size %d", unsafe.Sizeof(scratchQuotaMapValue{}))
	}
	retOffset, err := parseSysExitRetOffset()
	if err != nil {
		return nil, fmt.Errorf("resolve raw_syscalls:sys_exit ret offset: %w", err)
	}
	offsets, err := resolveBtrfsOffsets()
	if err != nil {
		return nil, fmt.Errorf("resolve btrfs BTF offsets: %w", err)
	}

	trackedMap, err := ebpf.NewMap(&ebpf.MapSpec{
		Name:       "sq_cgroups",
		Type:       ebpf.Hash,
		KeySize:    8,
		ValueSize:  scratchQuotaMapValueSize,
		MaxEntries: scratchQuotaMapMaxEntries,
	})
	if err != nil {
		return nil, fmt.Errorf("create scratch quota BPF map: %w", err)
	}

	obs := &kernelScratchQuotaObserver{trackedMap: trackedMap}
	closeOnErr := true
	defer func() {
		if closeOnErr {
			_ = obs.Close()
		}
	}()

	sysExitProg, err := ebpf.NewProgramWithOptions(&ebpf.ProgramSpec{
		Name:         "sq_sys_exit",
		Type:         ebpf.TracePoint,
		License:      "GPL",
		Instructions: buildSysExitProg(trackedMap.FD(), retOffset),
	}, ebpf.ProgramOptions{})
	if err != nil {
		return nil, fmt.Errorf("load sq_sys_exit program: %w", err)
	}
	obs.progs = append(obs.progs, sysExitProg)

	sysExitLink, err := link.Tracepoint("raw_syscalls", "sys_exit", sysExitProg, nil)
	if err != nil {
		return nil, fmt.Errorf("attach tracepoint raw_syscalls:sys_exit: %w", err)
	}
	obs.links = append(obs.links, sysExitLink)

	dataProg, err := ebpf.NewProgramWithOptions(&ebpf.ProgramSpec{
		Name:         "sq_btrfs_data",
		Type:         ebpf.Tracing,
		AttachType:   ebpf.AttachTraceFExit,
		AttachTo:     "btrfs_qgroup_reserve_data",
		License:      "GPL",
		Instructions: buildBtrfsEDQUOTProg(trackedMap.FD(), offsets, true),
	}, ebpf.ProgramOptions{})
	if err != nil {
		return nil, fmt.Errorf("load sq_btrfs_data program: %w", err)
	}
	obs.progs = append(obs.progs, dataProg)

	dataLink, err := link.AttachTracing(link.TracingOptions{Program: dataProg, AttachType: ebpf.AttachTraceFExit})
	if err != nil {
		return nil, fmt.Errorf("attach fexit btrfs_qgroup_reserve_data: %w", err)
	}
	obs.links = append(obs.links, dataLink)

	metaProg, err := ebpf.NewProgramWithOptions(&ebpf.ProgramSpec{
		Name:         "sq_btrfs_meta",
		Type:         ebpf.Tracing,
		AttachType:   ebpf.AttachTraceFExit,
		AttachTo:     "btrfs_qgroup_reserve_meta",
		License:      "GPL",
		Instructions: buildBtrfsEDQUOTProg(trackedMap.FD(), offsets, false),
	}, ebpf.ProgramOptions{})
	if err != nil {
		return nil, fmt.Errorf("load sq_btrfs_meta program: %w", err)
	}
	obs.progs = append(obs.progs, metaProg)

	metaLink, err := link.AttachTracing(link.TracingOptions{Program: metaProg, AttachType: ebpf.AttachTraceFExit})
	if err != nil {
		return nil, fmt.Errorf("attach fexit btrfs_qgroup_reserve_meta: %w", err)
	}
	obs.links = append(obs.links, metaLink)

	closeOnErr = false
	return obs, nil
}

func (o *kernelScratchQuotaObserver) Begin(cgroupID uint64, target ScratchQuotaTarget) (ScratchQuotaHandle, error) {
	if o == nil || o.trackedMap == nil {
		return nil, errors.New("scratch quota observer is closed")
	}
	if !target.Enabled || target.SubvolumeID == 0 || target.FSID == ([16]byte{}) || cgroupID == 0 {
		return nil, errors.New("invalid scratch quota observation target")
	}
	val := scratchQuotaMapValue{
		ExpectedFSID:     target.FSID,
		ExpectedSubvolID: target.SubvolumeID,
	}
	if err := o.trackedMap.Update(cgroupID, val, ebpf.UpdateNoExist); err != nil {
		return nil, fmt.Errorf("register cgroup %d in scratch quota map: %w", cgroupID, err)
	}
	return &kernelScratchQuotaHandle{
		trackedMap: o.trackedMap,
		cgroupID:   cgroupID,
	}, nil
}

func (h *kernelScratchQuotaHandle) Finish() ScratchQuotaEvidence {
	h.once.Do(func() {
		var val scratchQuotaMapValue
		lookupErr := h.trackedMap.Lookup(h.cgroupID, &val)
		delErr := h.trackedMap.Delete(h.cgroupID)
		if lookupErr != nil {
			h.evidence = ScratchQuotaEvidence{
				Active:        true,
				ObservationOK: false,
				ObserverError: fmt.Sprintf("lookup cgroup %d: %v", h.cgroupID, lookupErr),
			}
			return
		}
		ev := ScratchQuotaEvidence{
			Active:          true,
			ObservationOK:   delErr == nil,
			SysEDQUOT:       val.SysEDQUOT,
			SysENOSPC:       val.SysENOSPC,
			BtrfsDataEDQUOT: val.BtrfsDataEDQUOT,
			BtrfsMetaEDQUOT: val.BtrfsMetaEDQUOT,
		}
		if delErr != nil {
			ev.ObserverError = fmt.Sprintf("delete cgroup %d: %v", h.cgroupID, delErr)
		}
		h.evidence = ev
	})
	return h.evidence
}

func (o *kernelScratchQuotaObserver) Close() error {
	if o == nil {
		return nil
	}
	var errs []error
	for i := len(o.links) - 1; i >= 0; i-- {
		if o.links[i] != nil {
			errs = append(errs, o.links[i].Close())
		}
	}
	o.links = nil
	for i := len(o.progs) - 1; i >= 0; i-- {
		if o.progs[i] != nil {
			errs = append(errs, o.progs[i].Close())
		}
	}
	o.progs = nil
	if o.trackedMap != nil {
		errs = append(errs, o.trackedMap.Close())
		o.trackedMap = nil
	}
	return errors.Join(errs...)
}

func buildSysExitProg(mapFD int, retOffset int16) asm.Instructions {
	return asm.Instructions{
		asm.LoadMem(asm.R6, asm.R1, retOffset, asm.DWord),
		asm.JEq.Imm(asm.R6, errnoEDQUOT, "lookup"),
		asm.JNE.Imm(asm.R6, errnoENOSPC, "done"),

		asm.FnGetCurrentCgroupId.Call().WithSymbol("lookup"),
		asm.StoreMem(asm.RFP, -8, asm.R0, asm.DWord),
		asm.LoadMapPtr(asm.R1, mapFD),
		asm.Mov.Reg(asm.R2, asm.RFP),
		asm.Add.Imm(asm.R2, -8),
		asm.FnMapLookupElem.Call(),
		asm.JEq.Imm(asm.R0, 0, "done"),

		asm.Mov.Imm(asm.R8, 1),
		asm.JEq.Imm(asm.R6, errnoEDQUOT, "inc_edquot"),
		asm.Add.Imm(asm.R0, scratchQuotaMapENOSPCOffset),
		asm.StoreXAdd(asm.R0, asm.R8, asm.DWord),
		asm.Mov.Imm(asm.R0, 0),
		asm.Return(),

		asm.Add.Imm(asm.R0, scratchQuotaMapEDQUOTOffset).WithSymbol("inc_edquot"),
		asm.StoreXAdd(asm.R0, asm.R8, asm.DWord),

		asm.Mov.Imm(asm.R0, 0).WithSymbol("done"),
		asm.Return(),
	}
}

func buildBtrfsEDQUOTProg(mapFD int, offs btrfsQuotaOffsets, isData bool) asm.Instructions {
	counterOff := int32(scratchQuotaMapMetaOffset)
	if isData {
		counterOff = int32(scratchQuotaMapDataOffset)
	}
	insns := asm.Instructions{
		// ctx[4] holds the int return value; compare 32-bit to ignore sign/zero extension.
		asm.LoadMem(asm.R6, asm.R1, 32, asm.DWord),
		asm.JNE.Imm32(asm.R6, errnoEDQUOT, "done"),
		asm.LoadMem(asm.R7, asm.R1, 0, asm.DWord),
		asm.JEq.Imm(asm.R7, 0, "done"),

		asm.FnGetCurrentCgroupId.Call(),
		asm.StoreMem(asm.RFP, -8, asm.R0, asm.DWord),
		asm.LoadMapPtr(asm.R1, mapFD),
		asm.Mov.Reg(asm.R2, asm.RFP),
		asm.Add.Imm(asm.R2, -8),
		asm.FnMapLookupElem.Call(),
		asm.JEq.Imm(asm.R0, 0, "done"),
		asm.Mov.Reg(asm.R8, asm.R0),
	}
	if isData {
		insns = append(insns,
			asm.Mov.Reg(asm.R1, asm.RFP),
			asm.Add.Imm(asm.R1, -16),
			asm.Mov.Imm(asm.R2, 8),
			asm.Mov.Reg(asm.R3, asm.R7),
		)
		if offs.inodeRoot != 0 {
			insns = append(insns, asm.Add.Imm(asm.R3, int32(offs.inodeRoot)))
		}
		insns = append(insns,
			asm.FnProbeReadKernel.Call(),
			asm.JNE.Imm(asm.R0, 0, "done"),
			asm.LoadMem(asm.R7, asm.RFP, -16, asm.DWord),
			asm.JEq.Imm(asm.R7, 0, "done"),
		)
	}
	insns = append(insns,
		// root->root_key.objectid may be unaligned (offset 503 on 6.8); copy to aligned stack slot.
		asm.Mov.Reg(asm.R1, asm.RFP),
		asm.Add.Imm(asm.R1, -16),
		asm.Mov.Imm(asm.R2, 8),
		asm.Mov.Reg(asm.R3, asm.R7),
	)
	if offs.rootKeyObjectID != 0 {
		insns = append(insns, asm.Add.Imm(asm.R3, int32(offs.rootKeyObjectID)))
	}
	insns = append(insns,
		asm.FnProbeReadKernel.Call(),
		asm.JNE.Imm(asm.R0, 0, "done"),
		asm.LoadMem(asm.R6, asm.RFP, -16, asm.DWord),
		asm.LoadMem(asm.R9, asm.R8, scratchQuotaMapSubvolOffset, asm.DWord),
		asm.JNE.Reg(asm.R6, asm.R9, "done"),

		// fs_info = root->fs_info
		asm.Mov.Reg(asm.R1, asm.RFP),
		asm.Add.Imm(asm.R1, -16),
		asm.Mov.Imm(asm.R2, 8),
		asm.Mov.Reg(asm.R3, asm.R7),
	)
	if offs.rootFSInfo != 0 {
		insns = append(insns, asm.Add.Imm(asm.R3, int32(offs.rootFSInfo)))
	}
	insns = append(insns,
		asm.FnProbeReadKernel.Call(),
		asm.JNE.Imm(asm.R0, 0, "done"),
		asm.LoadMem(asm.R6, asm.RFP, -16, asm.DWord),
		asm.JEq.Imm(asm.R6, 0, "done"),

		// fs_devices = fs_info->fs_devices
		asm.Mov.Reg(asm.R1, asm.RFP),
		asm.Add.Imm(asm.R1, -16),
		asm.Mov.Imm(asm.R2, 8),
		asm.Mov.Reg(asm.R3, asm.R6),
	)
	if offs.fsInfoFSDevices != 0 {
		insns = append(insns, asm.Add.Imm(asm.R3, int32(offs.fsInfoFSDevices)))
	}
	insns = append(insns,
		asm.FnProbeReadKernel.Call(),
		asm.JNE.Imm(asm.R0, 0, "done"),
		asm.LoadMem(asm.R6, asm.RFP, -16, asm.DWord),
		asm.JEq.Imm(asm.R6, 0, "done"),

		// fsid[16] = fs_devices->fsid
		asm.Mov.Reg(asm.R1, asm.RFP),
		asm.Add.Imm(asm.R1, -32),
		asm.Mov.Imm(asm.R2, 16),
		asm.Mov.Reg(asm.R3, asm.R6),
	)
	if offs.fsDevicesFSID != 0 {
		insns = append(insns, asm.Add.Imm(asm.R3, int32(offs.fsDevicesFSID)))
	}
	insns = append(insns,
		asm.FnProbeReadKernel.Call(),
		asm.JNE.Imm(asm.R0, 0, "done"),
		asm.LoadMem(asm.R6, asm.RFP, -32, asm.DWord),
		asm.LoadMem(asm.R9, asm.R8, 0, asm.DWord),
		asm.JNE.Reg(asm.R6, asm.R9, "done"),
		asm.LoadMem(asm.R6, asm.RFP, -24, asm.DWord),
		asm.LoadMem(asm.R9, asm.R8, 8, asm.DWord),
		asm.JNE.Reg(asm.R6, asm.R9, "done"),

		asm.Add.Imm(asm.R8, counterOff),
		asm.Mov.Imm(asm.R6, 1),
		asm.StoreXAdd(asm.R8, asm.R6, asm.DWord),

		asm.Mov.Imm(asm.R0, 0).WithSymbol("done"),
		asm.Return(),
	)
	return insns
}

func parseSysExitRetOffset() (int16, error) {
	paths := []string{
		"/sys/kernel/tracing/events/raw_syscalls/sys_exit/format",
		"/sys/kernel/debug/tracing/events/raw_syscalls/sys_exit/format",
	}
	var lastErr error
	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			lastErr = err
			continue
		}
		for _, line := range strings.Split(string(data), "\n") {
			trimmed := strings.TrimSpace(line)
			if !strings.Contains(trimmed, " ret;") {
				continue
			}
			var offset, size, signed int
			var haveOff, haveSize, haveSigned bool
			for _, part := range strings.Split(trimmed, ";") {
				kv := strings.TrimSpace(part)
				switch {
				case strings.HasPrefix(kv, "offset:"):
					v, err := strconv.Atoi(strings.TrimPrefix(kv, "offset:"))
					if err != nil {
						return 0, fmt.Errorf("parse offset in %s: %w", trimmed, err)
					}
					offset, haveOff = v, true
				case strings.HasPrefix(kv, "size:"):
					v, err := strconv.Atoi(strings.TrimPrefix(kv, "size:"))
					if err != nil {
						return 0, fmt.Errorf("parse size in %s: %w", trimmed, err)
					}
					size, haveSize = v, true
				case strings.HasPrefix(kv, "signed:"):
					v, err := strconv.Atoi(strings.TrimPrefix(kv, "signed:"))
					if err != nil {
						return 0, fmt.Errorf("parse signed in %s: %w", trimmed, err)
					}
					signed, haveSigned = v, true
				}
			}
			if !haveOff || !haveSize || !haveSigned || size != 8 || signed != 1 || offset < 0 || offset > math.MaxInt16 {
				return 0, fmt.Errorf("unexpected sys_exit ret format line: %q", trimmed)
			}
			return int16(offset), nil
		}
		return 0, fmt.Errorf("ret field not found in %s", path)
	}
	return 0, fmt.Errorf("sys_exit tracefs format unavailable: %w", lastErr)
}

func resolveBtrfsOffsets() (btrfsQuotaOffsets, error) {
	spec, err := btf.LoadKernelModuleSpec("btrfs")
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return btrfsQuotaOffsets{}, fmt.Errorf("load btrfs module BTF: %w", err)
		}
		spec, err = btf.LoadKernelSpec()
		if err != nil {
			return btrfsQuotaOffsets{}, fmt.Errorf("load vmlinux BTF: %w", err)
		}
	}
	lookupStruct := func(name string) (*btf.Struct, error) {
		t, err := spec.AnyTypeByName(name)
		if err != nil {
			return nil, fmt.Errorf("BTF struct %s not found: %w", name, err)
		}
		s, ok := unwrapBTFType(t).(*btf.Struct)
		if !ok {
			return nil, fmt.Errorf("BTF type %s is %T, expected *btf.Struct", name, t)
		}
		return s, nil
	}

	btrfsInode, err := lookupStruct("btrfs_inode")
	if err != nil {
		return btrfsQuotaOffsets{}, err
	}
	btrfsRoot, err := lookupStruct("btrfs_root")
	if err != nil {
		return btrfsQuotaOffsets{}, err
	}
	btrfsKey, err := lookupStruct("btrfs_key")
	if err != nil {
		return btrfsQuotaOffsets{}, err
	}
	btrfsFSInfo, err := lookupStruct("btrfs_fs_info")
	if err != nil {
		return btrfsQuotaOffsets{}, err
	}
	btrfsFSDevices, err := lookupStruct("btrfs_fs_devices")
	if err != nil {
		return btrfsQuotaOffsets{}, err
	}

	inodeRootOff, inodeRootType, err := memberOffsetBytes(btrfsInode, "root")
	if err != nil {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_inode.root: %w", err)
	}
	if _, ok := unwrapBTFType(inodeRootType).(*btf.Pointer); !ok {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_inode.root is %T, expected pointer", inodeRootType)
	}

	rootKeyOff, rootKeyType, err := memberOffsetBytes(btrfsRoot, "root_key")
	if err != nil {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_root.root_key: %w", err)
	}
	if _, ok := unwrapBTFType(rootKeyType).(*btf.Struct); !ok {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_root.root_key is %T, expected struct", rootKeyType)
	}

	objIDOff, objIDType, err := memberOffsetBytes(btrfsKey, "objectid")
	if err != nil {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_key.objectid: %w", err)
	}
	if intT, ok := unwrapBTFType(objIDType).(*btf.Int); !ok || intT.Size != 8 {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_key.objectid is %T, expected 8-byte int", objIDType)
	}

	rootFSInfoOff, rootFSInfoType, err := memberOffsetBytes(btrfsRoot, "fs_info")
	if err != nil {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_root.fs_info: %w", err)
	}
	if _, ok := unwrapBTFType(rootFSInfoType).(*btf.Pointer); !ok {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_root.fs_info is %T, expected pointer", rootFSInfoType)
	}

	fsDevicesOff, fsDevicesType, err := memberOffsetBytes(btrfsFSInfo, "fs_devices")
	if err != nil {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_fs_info.fs_devices: %w", err)
	}
	if _, ok := unwrapBTFType(fsDevicesType).(*btf.Pointer); !ok {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_fs_info.fs_devices is %T, expected pointer", fsDevicesType)
	}

	fsidOff, fsidType, err := memberOffsetBytes(btrfsFSDevices, "fsid")
	if err != nil {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_fs_devices.fsid: %w", err)
	}
	arr, ok := unwrapBTFType(fsidType).(*btf.Array)
	if !ok || arr.Nelems != 16 {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_fs_devices.fsid is %T, expected [16]u8", fsidType)
	}
	elem, ok := unwrapBTFType(arr.Type).(*btf.Int)
	if !ok || elem.Size != 1 {
		return btrfsQuotaOffsets{}, fmt.Errorf("btrfs_fs_devices.fsid element is %T, expected 1-byte int", arr.Type)
	}

	offs := btrfsQuotaOffsets{
		inodeRoot:       inodeRootOff,
		rootKeyObjectID: rootKeyOff + objIDOff,
		rootFSInfo:      rootFSInfoOff,
		fsInfoFSDevices: fsDevicesOff,
		fsDevicesFSID:   fsidOff,
	}
	for _, v := range []uint32{offs.inodeRoot, offs.rootKeyObjectID, offs.rootFSInfo, offs.fsInfoFSDevices, offs.fsDevicesFSID} {
		if v > math.MaxInt32 {
			return btrfsQuotaOffsets{}, fmt.Errorf("BTF offset %d overflows int32", v)
		}
	}
	return offs, nil
}

func memberOffsetBytes(s *btf.Struct, name string) (uint32, btf.Type, error) {
	for _, m := range s.Members {
		if m.Name == name {
			if m.Offset%8 != 0 {
				return 0, nil, fmt.Errorf("member %s is bitfield at bit offset %d", name, m.Offset)
			}
			return m.Offset.Bytes(), m.Type, nil
		}
	}
	return 0, nil, fmt.Errorf("member %s not found", name)
}

func unwrapBTFType(t btf.Type) btf.Type {
	for {
		switch v := t.(type) {
		case *btf.Typedef:
			t = v.Type
		case *btf.Const:
			t = v.Type
		case *btf.Volatile:
			t = v.Type
		case *btf.Restrict:
			t = v.Type
		default:
			return t
		}
	}
}