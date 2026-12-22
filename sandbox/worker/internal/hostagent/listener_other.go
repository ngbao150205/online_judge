//go:build !linux

package hostagent

import "net"

func requireLinux() error { return ErrLinuxRequired }

func listenSocketPlatform(string, uint32) (net.Listener, error) {
	return nil, ErrLinuxRequired
}
