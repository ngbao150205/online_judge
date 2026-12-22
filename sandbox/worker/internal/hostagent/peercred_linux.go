//go:build linux

package hostagent

import (
	"errors"
	"net"
	"syscall"
)

func readPeerCredentials(conn net.Conn) (peerCredentials, error) {
	unixConn, ok := conn.(*net.UnixConn)
	if !ok {
		return peerCredentials{}, ErrPeerCredentials
	}
	raw, err := unixConn.SyscallConn()
	if err != nil {
		return peerCredentials{}, ErrPeerCredentials
	}
	var credentials *syscall.Ucred
	var controlErr error
	if err := raw.Control(func(fd uintptr) {
		credentials, controlErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil || controlErr != nil || credentials == nil || credentials.Pid <= 0 {
		return peerCredentials{}, ErrPeerCredentials
	}
	return peerCredentials{PID: credentials.Pid, UID: credentials.Uid, GID: credentials.Gid}, nil
}

func isSocketNotListening(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED)
}
