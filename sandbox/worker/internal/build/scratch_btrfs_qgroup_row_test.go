package build

import (
	"errors"
	"testing"
)

func TestParseBtrfsQgroupRowStrictCases(t *testing.T) {
	tests := []struct {
		name        string
		output      string
		qgroup      string
		wantRfer    uint64
		wantExcl    uint64
		wantPresent bool
		wantErr     bool
		wantErrIs   error
	}{
		{
			name: "found with extra columns",
			output: "Qgroupid    Referenced    Exclusive   Max referenced   Max exclusive\n" +
				"--------    ----------    ---------   --------------   -------------\n" +
				"0/5              16384        16384             none            none\n" +
				"0/2570           32768         4096             none            none\n" +
				"0/257            65536         8192         67108864            none\n",
			qgroup:      "0/257",
			wantRfer:    65536,
			wantExcl:    8192,
			wantPresent: true,
		},
		{
			name: "lowercase header and absent prefix match",
			output: "qgroupid         rfer         excl     max_rfer\n" +
				"--------         ----         ----     --------\n" +
				"0/2570          32768         4096         none\n",
			qgroup:      "0/257",
			wantPresent: false,
		},
		{
			name:        "zero values present with crlf",
			output:      "Qgroupid Referenced Exclusive\r\n0/257 0 0\r\n",
			qgroup:      "0/257",
			wantPresent: true,
		},
		{
			name: "inconsistent warning after target row rejected",
			output: "Qgroupid Referenced Exclusive\n" +
				"0/257 0 0\n" +
				"WARNING: Qgroup data inconsistent, rescan recommended.\n",
			qgroup:    "0/257",
			wantErr:   true,
			wantErrIs: errBtrfsQgroupInconsistent,
		},
		{
			name: "rescan running warning rejected",
			output: "WARNING: Rescan is running, qgroup data may be incorrect.\n" +
				"Qgroupid Referenced Exclusive\n0/257 0 0\n",
			qgroup:    "0/257",
			wantErr:   true,
			wantErrIs: errBtrfsQgroupInconsistent,
		},
		{
			name:    "generic warning rejected",
			output:  "WARNING: could not verify quota metadata\n0/257 0 0\n",
			qgroup:  "0/257",
			wantErr: true,
		},
		{
			name:    "truncated row rejected",
			output:  "Qgroupid Referenced Exclusive\n0/257 16384\n",
			qgroup:  "0/257",
			wantErr: true,
		},
		{
			name:    "non-numeric referenced rejected",
			output:  "Qgroupid Referenced Exclusive\n0/257 abc 0\n",
			qgroup:  "0/257",
			wantErr: true,
		},
		{
			name:    "negative exclusive rejected",
			output:  "Qgroupid Referenced Exclusive\n0/257 0 -1\n",
			qgroup:  "0/257",
			wantErr: true,
		},
		{
			name:    "duplicate target row rejected",
			output:  "Qgroupid Referenced Exclusive\n0/257 10 20\n0/257 30 40\n",
			qgroup:  "0/257",
			wantErr: true,
		},
		{
			name:    "garbage line rejected",
			output:  "unexpected output\n",
			qgroup:  "0/257",
			wantErr: true,
		},
		{
			name:    "invalid target qgroup id rejected",
			output:  "0/257 0 0\n",
			qgroup:  "257",
			wantErr: true,
		},
		{
			name:    "signed qgroup id rejected",
			output:  "0/257 0 0\n",
			qgroup:  "0/+257",
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotRfer, gotExcl, gotPresent, err := parseBtrfsQgroupRow(tc.output, tc.qgroup)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error, got rfer=%d excl=%d present=%v", gotRfer, gotExcl, gotPresent)
				}
				if tc.wantErrIs != nil && !errors.Is(err, tc.wantErrIs) {
					t.Fatalf("got error %v, want errors.Is(..., %v)", err, tc.wantErrIs)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if gotPresent != tc.wantPresent || gotRfer != tc.wantRfer || gotExcl != tc.wantExcl {
				t.Fatalf("got (%d, %d, %v), want (%d, %d, %v)",
					gotRfer, gotExcl, gotPresent, tc.wantRfer, tc.wantExcl, tc.wantPresent)
			}
		})
	}
}
