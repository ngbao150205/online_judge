package build

import "testing"

func TestParseQgroupSubvolumeID(t *testing.T) {
	valid := map[string]uint64{"0/348": 348, " 0/5 ": 5, "0/1024": 1024}
	for in, want := range valid {
		got, err := parseQgroupSubvolumeID(in)
		if err != nil || got != want {
			t.Fatalf("parseQgroupSubvolumeID(%q) = (%d, %v), want (%d, nil)", in, got, err, want)
		}
	}
	invalid := []string{"", "0/0", "1/10", "0/-1", "0/abc", "0/", "348"}
	for _, in := range invalid {
		if got, err := parseQgroupSubvolumeID(in); err == nil {
			t.Fatalf("parseQgroupSubvolumeID(%q) unexpectedly succeeded with %d", in, got)
		}
	}
}

func TestShouldClassifyScratchQuotaExceeded(t *testing.T) {
	cases := []struct {
		name     string
		enforced bool
		qgroup   string
		exitCode int
		ev       ScratchQuotaEvidence
		want     bool
	}{
		{
			name: "cpp_or_c_data_and_meta_edquot", enforced: true, qgroup: "0/348", exitCode: 1,
			ev:   ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 1, BtrfsDataEDQUOT: 1, BtrfsMetaEDQUOT: 4},
			want: true,
		},
		{
			name: "python_mkdir_meta_only_edquot", enforced: true, qgroup: "0/350", exitCode: 1,
			ev:   ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 1, BtrfsMetaEDQUOT: 5},
			want: true,
		},
		{
			name: "ts_mkdir_meta_only_exit2", enforced: true, qgroup: "0/351", exitCode: 2,
			ev:   ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 2, BtrfsMetaEDQUOT: 5},
			want: true,
		},
		{
			name: "js_readonly_nearfull_exit0_meta_retry", enforced: true, qgroup: "0/353", exitCode: 0,
			ev:   ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 0, BtrfsMetaEDQUOT: 1},
			want: false,
		},
		{
			name: "meta_retry_without_sys_edquot_even_on_nonzero_exit", enforced: true, qgroup: "0/353", exitCode: 1,
			ev:   ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 0, BtrfsMetaEDQUOT: 1},
			want: false,
		},
		{
			name: "sys_edquot_without_matching_btrfs_subvol", enforced: true, qgroup: "0/353", exitCode: 1,
			ev:   ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 1},
			want: false,
		},
		{
			name: "ambiguous_enospc_from_tmpfs", enforced: true, qgroup: "0/348", exitCode: 1,
			ev:   ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 1, SysENOSPC: 1, BtrfsDataEDQUOT: 1},
			want: false,
		},
		{
			name: "spoofed_stderr_no_kernel_events", enforced: true, qgroup: "0/348", exitCode: 1,
			ev:   ScratchQuotaEvidence{Active: true, ObservationOK: true},
			want: false,
		},
		{
			name: "observer_unhealthy_fail_closed", enforced: true, qgroup: "0/348", exitCode: 1,
			ev:   ScratchQuotaEvidence{Active: true, ObservationOK: false, SysEDQUOT: 1, BtrfsDataEDQUOT: 1, ObserverError: "attach failed"},
			want: false,
		},
		{
			name: "quota_not_enforced", enforced: false, qgroup: "0/348", exitCode: 1,
			ev:   ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 1, BtrfsDataEDQUOT: 1},
			want: false,
		},
		{
			name: "invalid_qgroup_id", enforced: true, qgroup: "1/348", exitCode: 1,
			ev:   ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 1, BtrfsDataEDQUOT: 1},
			want: false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := shouldClassifyScratchQuotaExceeded(tc.enforced, tc.qgroup, tc.exitCode, tc.ev)
			if got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}