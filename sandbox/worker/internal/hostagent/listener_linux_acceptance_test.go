//go:build linux

package hostagent

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestLinuxUDSConcurrentClientsPreserveKernelCredentials(t *testing.T) {
	const clientCount = 24

	dir := secureSocketTestDir(t)
	path := filepath.Join(dir, "concurrent.sock")

	listener, err := bindOwnedUnixSocket(
		path,
		uint32(os.Getuid()),
		uint32(os.Getgid()),
	)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	clients := make(chan net.Conn, clientCount)
	dialErrors := make(chan error, clientCount)

	var wg sync.WaitGroup

	for i := 0; i < clientCount; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()

			conn, err := net.Dial("unix", path)
			if err != nil {
				dialErrors <- err
				return
			}
			clients <- conn
		}()
	}

	wg.Wait()
	close(clients)
	close(dialErrors)

	for err := range dialErrors {
		t.Errorf("concurrent client dial failed: %v", err)
	}

	connected := 0
	for client := range clients {
		connected++

		serverConn, err := listener.Accept()
		if err != nil {
			_ = client.Close()
			t.Fatalf("accept client %d: %v", connected, err)
		}

		credentials, err := readPeerCredentials(serverConn)
		if err != nil {
			_ = serverConn.Close()
			_ = client.Close()
			t.Fatalf("read client %d credentials: %v", connected, err)
		}

		if credentials.PID != int32(os.Getpid()) ||
			credentials.UID != uint32(os.Getuid()) ||
			credentials.GID != uint32(os.Getgid()) {
			t.Errorf("client %d credentials mismatch: %+v", connected, credentials)
		}

		_ = serverConn.Close()
		_ = client.Close()
	}

	if connected != clientCount {
		t.Fatalf("connected clients = %d, want %d", connected, clientCount)
	}
}

func TestLinuxUDSConcurrentClosePreservesReplacementSocket(t *testing.T) {
	dir := secureSocketTestDir(t)
	path := filepath.Join(dir, "replacement.sock")
	parkedPath := filepath.Join(dir, "replacement.sock.old")

	first, err := bindOwnedUnixSocket(
		path,
		uint32(os.Getuid()),
		uint32(os.Getgid()),
	)
	if err != nil {
		t.Fatal(err)
	}

	oldIdentity, err := socketIdentityAt(path)
	if err != nil {
		t.Fatal(err)
	}

	// Preserve the original socket inode by renaming its pathname.
	if err := os.Rename(path, parkedPath); err != nil {
		_ = first.Close()
		t.Fatal(err)
	}

	second, err := bindOwnedUnixSocket(
		path,
		uint32(os.Getuid()),
		uint32(os.Getgid()),
	)
	if err != nil {
		_ = first.Close()
		_ = os.Remove(parkedPath)
		t.Fatalf("create replacement socket: %v", err)
	}

	defer second.Close()
	defer os.Remove(parkedPath)

	newIdentity, err := socketIdentityAt(path)
	if err != nil {
		t.Fatal(err)
	}

	if *oldIdentity == *newIdentity {
		t.Fatal("original and replacement socket unexpectedly share inode identity")
	}

	// Concurrent Close calls on the old listener must never remove
	// the replacement socket.
	const closeCount = 32
	var wg sync.WaitGroup
	closeErrors := make(chan error, closeCount)

	for i := 0; i < closeCount; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			closeErrors <- first.Close()
		}()
	}

	wg.Wait()
	close(closeErrors)

	for err := range closeErrors {
		if !errors.Is(err, ErrSocketPathConflict) {
			t.Errorf("old listener Close error = %v, want SOCKET_PATH_CONFLICT", err)
		}
	}

	currentIdentity, err := socketIdentityAt(path)
	if err != nil {
		t.Fatalf("replacement socket was removed: %v", err)
	}

	if *currentIdentity != *newIdentity {
		t.Fatal("old listener modified replacement socket identity")
	}

	// The original socket pathname was renamed, so clean up its
	// preserved filesystem entry after the original listener is closed.
	if err := os.Remove(parkedPath); err != nil {
		t.Fatalf("remove preserved original socket: %v", err)
	}
}
