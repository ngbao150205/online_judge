package build

import (
	"errors"
	"testing"
)

func TestParseBtrfsQgroupRow(t *testing.T) {
	t.Run("zeroed_row_ready_to_destroy", func(t *testing.T) {
		out := "Qgroupid    Referenced    Exclusive   Max referenced\n--------    ----------    ---------   --------------\n0/5              16384        16384             none\n0/290                0            0         33554432\n"
		rfer, excl, present, err := parseBtrfsQgroupRow(out, "0/290")
		if err != nil || !present || rfer != 0 || excl != 0 {
			t.Fatalf("got rfer=%d excl=%d present=%v err=%v", rfer, excl, present, err)
		}
	})

	t.Run("stale_nonzero_row_blocks_destroy", func(t *testing.T) {
		out := "0/290 33456128 33456128 33554432 <stale>\n"
		rfer, excl, present, err := parseBtrfsQgroupRow(out, "0/290")
		if err != nil || !present || rfer != 33456128 || excl != 33456128 {
			t.Fatalf("got rfer=%d excl=%d present=%v err=%v", rfer, excl, present, err)
		}
	})

	t.Run("short_row_without_max_rfer", func(t *testing.T) {
		rfer, excl, present, err := parseBtrfsQgroupRow("0/290 0 0\n", "0/290")
		if err != nil || !present || rfer != 0 || excl != 0 {
			t.Fatalf("got rfer=%d excl=%d present=%v err=%v", rfer, excl, present, err)
		}
	})

	t.Run("absent_row", func(t *testing.T) {
		_, _, present, err := parseBtrfsQgroupRow("0/5 16384 16384 none\n", "0/290")
		if err != nil || present {
			t.Fatalf("expected absent with nil err, got present=%v err=%v", present, err)
		}
	})

	t.Run("inconsistent_fails_closed", func(t *testing.T) {
		out := "WARNING: qgroup data inconsistent, rescan recommended\n0/290 0 0 33554432\n"
		_, _, _, err := parseBtrfsQgroupRow(out, "0/290")
		if !errors.Is(err, errBtrfsQgroupInconsistent) {
			t.Fatalf("expected errBtrfsQgroupInconsistent, got %v", err)
		}
	})

	t.Run("malformed_numbers_rejected", func(t *testing.T) {
		_, _, present, err := parseBtrfsQgroupRow("0/290 abc 0 33554432\n", "0/290")
		if err == nil || !present {
			t.Fatalf("expected parse error with present=true, got present=%v err=%v", present, err)
		}
	})
}
