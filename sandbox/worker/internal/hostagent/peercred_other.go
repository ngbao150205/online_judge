//go:build !linux

package hostagent

import "net"

func readPeerCredentials(net.Conn) (peerCredentials, error) {
	return peerCredentials{}, ErrLinuxRequired
}

func isSocketNotListening(error) bool { return false }
