package build

import (
	"errors"
	"testing"
)

func TestParseBtrfsQgroupAccountingRejectsInconsistent(t *testing.T) {
	sample := "WARNING: qgroup data inconsistent, rescan recommended\n0/258 4096 4096 134217728 none\n"
	_, _, err := parseBtrfsQgroupAccounting(sample, "0/258")
	if !errors.Is(err, errBtrfsQgroupInconsistent) {
		t.Fatalf("expected errBtrfsQgroupInconsistent, got %v", err)
	}
}
