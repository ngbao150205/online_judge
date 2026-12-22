//go:build linux

package hostagent

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestLinuxUDSUsesKernelPeerCredentialsAndOwnedSocketLifecycle(t *testing.T) {
	dir := secureSocketTestDir(t)
	path := filepath.Join(dir, "host-agent.sock")
	listener, err := bindOwnedUnixSocket(path, uint32(os.Getuid()), uint32(os.Getgid()))
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != socketMode || info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("socket mode/type = %v", info.Mode())
	}
	client, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	serverConn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	credentials, err := readPeerCredentials(serverConn)
	if err != nil {
		t.Fatal(err)
	}
	if credentials.PID != int32(os.Getpid()) || credentials.UID != uint32(os.Getuid()) || credentials.GID != uint32(os.Getgid()) {
		t.Fatalf("kernel peer credentials = %+v; process pid=%d uid=%d gid=%d", credentials, os.Getpid(), os.Getuid(), os.Getgid())
	}
	_ = client.Close()
	_ = serverConn.Close()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("owned socket was not removed on shutdown: %v", err)
	}
}

func TestLinuxUDSRejectsSymlinkAndSocketCollision(t *testing.T) {
	dir := secureSocketTestDir(t)
	target := filepath.Join(dir, "target")
	if err := os.WriteFile(target, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	symlink := filepath.Join(dir, "agent.sock")
	if err := os.Symlink(target, symlink); err != nil {
		t.Fatal(err)
	}
	if _, err := bindOwnedUnixSocket(symlink, uint32(os.Getuid()), uint32(os.Getgid())); !errors.Is(err, ErrSocketPathConflict) {
		t.Fatalf("symlink path should be rejected, got %v", err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "keep" {
		t.Fatalf("symlink target was modified: data=%q err=%v", data, err)
	}
	regular := filepath.Join(dir, "occupied")
	if err := os.WriteFile(regular, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := bindOwnedUnixSocket(regular, uint32(os.Getuid()), uint32(os.Getgid())); !errors.Is(err, ErrSocketPathConflict) {
		t.Fatalf("regular file collision should be rejected, got %v", err)
	}
}

func TestLinuxUDSRecoversOnlyOwnedStaleSocket(t *testing.T) {
	dir := secureSocketTestDir(t)
	path := filepath.Join(dir, "stale.sock")
	stale, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	stale.SetUnlinkOnClose(false)
	if err := os.Chmod(path, socketMode); err != nil {
		t.Fatal(err)
	}
	if err := stale.Close(); err != nil {
		t.Fatal(err)
	}
	listener, err := bindOwnedUnixSocket(path, uint32(os.Getuid()), uint32(os.Getgid()))
	if err != nil {
		t.Fatalf("owned stale socket was not safely recovered: %v", err)
	}
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestLinuxUDSAuthorizationUsesKernelUIDAndGID(t *testing.T) {
	dir := secureSocketTestDir(t)
	path := filepath.Join(dir, "auth.sock")
	listener, err := bindOwnedUnixSocket(path, uint32(os.Getuid()), uint32(os.Getgid()))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	config := validTestConfig()
	if os.Getuid() == 0 {
		config.Peers[0].UID = 1001
		config.Peers[0].GID = 2001
	} else {
		config.Peers[0].UID = uint32(os.Getuid())
		config.Peers[0].GID = uint32(os.Getgid())
	}
	auth, err := NewAuthenticator(config, testIdentity(t, config.StableHostIdentity))
	if err != nil {
		t.Fatal(err)
	}
	secured := auth.WrapListener(listener)
	client, err := net.DialTimeout("unix", path, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	accepted := make(chan net.Conn, 1)
	acceptErr := make(chan error, 1)
	go func() {
		conn, err := secured.Accept()
		if err != nil {
			acceptErr <- err
			return
		}
		accepted <- conn
	}()
	if os.Getuid() != 0 {
		select {
		case conn := <-accepted:
			peer, ok := conn.(*authenticatedConn)
			if !ok || peer.peer.UID() != uint32(os.Getuid()) || peer.peer.GID() != uint32(os.Getgid()) || peer.peer.PID() != int32(os.Getpid()) {
				t.Fatalf("wrong authenticated kernel peer: %#v", conn)
			}
			_ = conn.Close()
		case err := <-acceptErr:
			t.Fatalf("allowed Build Worker rejected: %v", err)
		case <-time.After(2 * time.Second):
			t.Fatal("accept timed out")
		}
		return
	}
	_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
	buffer := make([]byte, 1)
	if _, err := client.Read(buffer); err == nil {
		t.Fatal("root/unmapped peer was not rejected")
	}
	_ = secured.Close()
	select {
	case err := <-acceptErr:
		if err == nil {
			t.Fatal("expected listener close after denying peer")
		}
	case conn := <-accepted:
		_ = conn.Close()
		t.Fatal("unmapped peer reached authenticated listener")
	case <-time.After(2 * time.Second):
		t.Fatal("unauthorized connection handling did not finish")
	}
}

func TestLinuxUDSRejectsRealUnauthorizedUID(t *testing.T) {
	if os.Getenv("HOSTAGENT_UDS_UNAUTHORIZED_HELPER") == "1" {
		path := os.Getenv("HOSTAGENT_UDS_PATH")
		conn, err := net.DialTimeout("unix", path, 2*time.Second)
		if err != nil {
			t.Fatalf("connect to permitted socket group: %v", err)
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		data := make([]byte, 1)
		n, err := conn.Read(data)
		if n != 0 || err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
			t.Fatalf("unauthorized peer was not promptly rejected: n=%d err=%v", n, err)
		}
		return
	}
	if os.Geteuid() != 0 {
		t.Skip("spawning a second kernel UID requires root on the Linux integration host")
	}
	dir := secureUnauthorizedSocketTestDir(t)
	path := filepath.Join(dir, "unauthorized.sock")
	listener, err := bindOwnedUnixSocket(path, 0, 2001)
	if err != nil {
		t.Fatal(err)
	}
	config := validTestConfig()
	config.Peers[0].UID = 1001
	config.Peers[0].GID = 2001
	auth, err := NewAuthenticator(config, testIdentity(t, config.StableHostIdentity))
	if err != nil {
		t.Fatal(err)
	}
	secured := auth.WrapListener(listener)
	acceptErr := make(chan error, 1)
	go func() {
		conn, err := secured.Accept()
		if conn != nil {
			_ = conn.Close()
			acceptErr <- errors.New("unauthorized kernel UID reached authenticated listener")
			return
		}
		acceptErr <- err
	}()
	command := exec.Command(os.Args[0], "-test.run=^TestLinuxUDSRejectsRealUnauthorizedUID$")
	command.Env = append(os.Environ(), "HOSTAGENT_UDS_UNAUTHORIZED_HELPER=1", "HOSTAGENT_UDS_PATH="+path)
	command.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1002, Gid: 2001, NoSetGroups: true}}
	if output, err := command.CombinedOutput(); err != nil {
		_ = secured.Close()
		t.Fatalf("unauthorized peer subprocess: %v; output=%s", err, output)
	}
	_ = secured.Close()
	if err := <-acceptErr; !errors.Is(err, net.ErrClosed) {
		t.Fatalf("unexpected accept result after denied peer: %v", err)
	}
}

func secureUnauthorizedSocketTestDir(t *testing.T) string {
	t.Helper()

	dir, err := os.MkdirTemp("", "hostagent-uds-unauthorized-")
	if err != nil {
		t.Fatal(err)
	}

	if err := os.Chown(dir, 0, 2001); err != nil {
		_ = os.RemoveAll(dir)
		t.Fatal(err)
	}

	if err := os.Chmod(dir, 0o710); err != nil {
		_ = os.RemoveAll(dir)
		t.Fatal(err)
	}

	t.Cleanup(func() {
		_ = os.RemoveAll(dir)
	})

	return dir
}

func TestLinuxHTTPServerCarriesPeerContextAndShutsDownCleanly(t *testing.T) {
	dir := secureSocketTestDir(t)
	path := filepath.Join(dir, "serve.sock")
	listener, err := bindOwnedUnixSocket(path, uint32(os.Getuid()), uint32(os.Getgid()))
	if err != nil {
		t.Fatal(err)
	}
	identity := testIdentity(t, "build-host-01")
	peerMapping := PeerMapping{UID: uint32(os.Getuid()), GID: uint32(os.Getgid()), WorkerID: "linux-test-worker", StableHostIdentity: "build-host-01", Pool: "BUILD"}
	auth := &Authenticator{
		mappings: map[peerKey]PeerMapping{{uid: peerMapping.UID, gid: peerMapping.GID}: peerMapping},
		identity: identity,
	}
	if os.Getuid() != 0 {
		config := validTestConfig()
		config.Peers = []PeerMapping{peerMapping}
		auth, err = NewAuthenticator(config, identity)
		if err != nil {
			t.Fatal(err)
		}
	}
	api := NewProtocolHandler(map[string]OperationHandler{
		"InspectWorkspace": func(_ context.Context, peer AuthenticatedPeer, _ RequestEnvelope, _ []byte) (OperationResult, error) {
			return OperationResult{Data: map[string]string{"worker": peer.WorkerID(), "host": peer.StableHostIdentity()}}, nil
		},
	})
	ctx, cancel := context.WithCancel(context.Background())
	serveResult := make(chan error, 1)
	go func() { serveResult <- serveHTTP(ctx, listener, auth, api) }()
	transport := &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) {
		return net.Dial("unix", path)
	}}
	client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
	body := `{"apiVersion":1,"requestId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","operation":"InspectWorkspace","workerId":"linux-test-worker","executionId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","buildAttemptId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","generation":"1","workspaceId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65"}`
	response, err := client.Post("http://unix/v1", "application/json", strings.NewReader(body))
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	responseBody, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if readErr != nil || response.StatusCode != http.StatusOK || !strings.Contains(string(responseBody), "linux-test-worker") {
		cancel()
		t.Fatalf("HTTP response status=%d body=%s err=%v", response.StatusCode, responseBody, readErr)
	}
	cancel()
	select {
	case err := <-serveResult:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("graceful server shutdown timed out")
	}
	transport.CloseIdleConnections()
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("shutdown left socket path behind: %v", err)
	}
}

func secureSocketTestDir(t *testing.T) string {
	t.Helper()

	dir := t.TempDir()

	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}

	return dir
}
