//go:build linux

package hostagent

import (
	"os"
	"strings"
)

const linuxBootIDPath = "/proc/sys/kernel/random/boot_id"

func readHostBootIdentity() (string, error) {
	data, err := os.ReadFile(linuxBootIDPath)
	if err != nil {
		return "", ErrLinuxRequired
	}
	value := strings.TrimSpace(string(data))
	if !uuidPattern.MatchString(value) {
		return "", ErrInvalidConfiguration
	}
	return strings.ToLower(value), nil
}
