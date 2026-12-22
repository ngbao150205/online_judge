package build

import "testing"

func TestParseBtrfsMountInfo(t *testing.T) {
	sample := []byte(
		"29 1 252:0 / / rw,relatime shared:1 - ext4 /dev/mapper/ubuntu--vg-ubuntu--lv rw\n" +
			"120 29 0:48 / /mnt/btrfs-lab rw,relatime shared:77 - btrfs /dev/loop15 rw,space_cache=v2\n" +
			"121 120 0:49 / /mnt/btrfs-lab/workspaces/tmp rw,relatime - tmpfs tmpfs rw\n" +
			"122 29 0:50 / /mnt/space\\040dir rw,relatime - btrfs /dev/loop16 rw\n",
	)

	got, err := parseBtrfsMountInfo(sample, "/mnt/btrfs-lab/workspaces")
	if err != nil || got != "/mnt/btrfs-lab" {
		t.Fatalf("parseBtrfsMountInfo subdir = (%q, %v), want (/mnt/btrfs-lab, nil)", got, err)
	}
	got, err = parseBtrfsMountInfo(sample, "/mnt/btrfs-lab")
	if err != nil || got != "/mnt/btrfs-lab" {
		t.Fatalf("parseBtrfsMountInfo root = (%q, %v), want (/mnt/btrfs-lab, nil)", got, err)
	}
	got, err = parseBtrfsMountInfo(sample, "/mnt/space dir/workspaces")
	if err != nil || got != "/mnt/space dir" {
		t.Fatalf("parseBtrfsMountInfo escaped space = (%q, %v), want (/mnt/space dir, nil)", got, err)
	}
	if _, err := parseBtrfsMountInfo(sample, "/mnt/btrfs-lab/workspaces/tmp/sub"); err == nil {
		t.Fatalf("expected tmpfs overmount under btrfs to be rejected")
	}
	if _, err := parseBtrfsMountInfo(sample, "/var/lib/judge/workspaces"); err == nil {
		t.Fatalf("expected ext4 path to be rejected")
	}
}

func TestParseBtrfsFilesystemUUID(t *testing.T) {
	sample := "Label: 'kltn-btrfs-lab'  uuid: 0b37854b-6290-4a49-b534-4fafbabae2cf\n\tTotal devices 1 FS bytes used 163840\n"
	got, err := parseBtrfsFilesystemUUID(sample)
	if err != nil || got != "0b37854b-6290-4a49-b534-4fafbabae2cf" {
		t.Fatalf("parseBtrfsFilesystemUUID = (%q, %v)", got, err)
	}
	if _, err := parseBtrfsFilesystemUUID("no uuid here"); err == nil {
		t.Fatalf("expected missing uuid error")
	}
	dup := sample + "uuid: 11111111-1111-4111-8111-111111111111\n"
	if _, err := parseBtrfsFilesystemUUID(dup); err == nil {
		t.Fatalf("expected ambiguous multiple uuid error")
	}
}

func TestParseBtrfsSysfsQuotaValues(t *testing.T) {
	if err := parseBtrfsSysfsQuotaValues("1", "qgroup", "0"); err != nil {
		t.Fatalf("expected valid sysfs qgroup status to pass: %v", err)
	}
	for _, tc := range [][3]string{
		{"0", "qgroup", "0"},
		{"1", "squota", "0"},
		{"1", "qgroup", "1"},
		{"", "qgroup", "0"},
	} {
		if err := parseBtrfsSysfsQuotaValues(tc[0], tc[1], tc[2]); err == nil {
			t.Fatalf("expected sysfs values %v to fail closed", tc)
		}
	}
}

func TestBtrfsQgroupRowPresent(t *testing.T) {
	out := "" +
		"Qgroupid    Referenced    Exclusive  Max referenced   Path\n" +
		"--------    ----------    ---------  --------------   ----\n" +
		"0/5              16384        16384            none   <toplevel>\n" +
		"0/257                0            0        16777216   <stale>\n" +
		"0/2570           16384        16384            none   workspaces/other\n"
	if !btrfsQgroupRowPresent(out, "0/257") {
		t.Fatalf("expected 0/257 stale row to be detected")
	}
	if btrfsQgroupRowPresent(out, "0/256") {
		t.Fatalf("expected 0/256 to be absent")
	}
	if btrfsQgroupRowPresent("0/2570 16384 16384 none workspaces/other\n", "0/257") {
		t.Fatalf("0/2570 must not match 0/257")
	}
}
