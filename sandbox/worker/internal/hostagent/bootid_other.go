//go:build !linux

package hostagent

func readHostBootIdentity() (string, error) { return "", ErrLinuxRequired }
