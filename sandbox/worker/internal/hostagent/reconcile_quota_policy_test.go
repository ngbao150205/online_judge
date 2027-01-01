package hostagent

import "testing"

func TestIsRecoverableBtrfsScratchWorkspace(t *testing.T) {
	base := JournalWorkspace{
		QuotaPolicy:         "default",
		LocalPath:           "/mnt/btrfs-lab/workspaces/abc",
		DaemonPath:          "/mnt/btrfs-lab/workspaces/abc",
		ScratchQgroup:       "0/279",
		QuotaEnforced:       true,
		EffectiveLimitBytes: 134217728,
	}

	cases := []struct {
		name string
		mod  func(*JournalWorkspace)
		want bool
	}{
		{name: "default policy allowed", mod: func(w *JournalWorkspace) {}, want: true},
		{name: "BTRFS_QGROUP policy allowed", mod: func(w *JournalWorkspace) { w.QuotaPolicy = "BTRFS_QGROUP" }, want: true},
		{name: "unknown policy rejected", mod: func(w *JournalWorkspace) { w.QuotaPolicy = "TMPFS" }, want: false},
		{name: "empty policy rejected", mod: func(w *JournalWorkspace) { w.QuotaPolicy = "" }, want: false},
		{name: "missing qgroup rejected", mod: func(w *JournalWorkspace) { w.ScratchQgroup = "" }, want: false},
		{name: "unenforced quota rejected", mod: func(w *JournalWorkspace) { w.QuotaEnforced = false }, want: false},
		{name: "zero limit rejected", mod: func(w *JournalWorkspace) { w.EffectiveLimitBytes = 0 }, want: false},
		{name: "missing local path rejected", mod: func(w *JournalWorkspace) { w.LocalPath = "" }, want: false},
		{name: "missing daemon path rejected", mod: func(w *JournalWorkspace) { w.DaemonPath = "" }, want: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ws := base
			tc.mod(&ws)
			if got := isRecoverableBtrfsScratchWorkspace(ws); got != tc.want {
				t.Fatalf("got %v, want %v (ws=%+v)", got, tc.want, ws)
			}
		})
	}
}
