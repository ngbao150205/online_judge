//go:build linux

package hostagent

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

func requireLinux() error { return nil }

func listenSocketPlatform(path string, groupID uint32) (net.Listener, error) {
	if os.Geteuid() != 0 {
		return nil, ErrRootRequired
	}
	if err := validateTrustedSocketParent(path); err != nil {
		return nil, err
	}
	return bindOwnedUnixSocket(path, 0, groupID)
}

// bindOwnedUnixSocket is shared by the real listener and Linux integration
// tests. Production reaches it only through the fixed /run/judge path guard.
func bindOwnedUnixSocket(path string, ownerUID, groupID uint32) (net.Listener, error) {
	if err := validateSocketParent(path, ownerUID); err != nil {
		return nil, err
	}
	if err := removeStaleOwnedSocket(path, ownerUID, groupID); err != nil {
		return nil, err
	}
	if err := validateSocketParent(path, ownerUID); err != nil {
		return nil, err
	}
	address := &net.UnixAddr{Name: path, Net: "unix"}
	listener, err := net.ListenUnix("unix", address)
	if err != nil {
		return nil, err
	}
	listener.SetUnlinkOnClose(false)
	createdIdentity, err := socketIdentityAt(path)
	if err != nil {
		_ = listener.Close()
		return nil, err
	}
	if err := os.Chown(path, int(ownerUID), int(groupID)); err != nil {
		_ = listener.Close()
		_ = removeSocketIfIdentity(path, createdIdentity)
		return nil, err
	}
	if err := os.Chmod(path, socketMode); err != nil {
		_ = listener.Close()
		_ = removeSocketIfIdentity(path, createdIdentity)
		return nil, err
	}
	identity, err := socketFileIdentity(path, ownerUID, groupID)
	if err != nil {
		_ = listener.Close()
		_ = removeSocketIfIdentity(path, createdIdentity)
		return nil, err
	}
	return &ownedUnixListener{UnixListener: listener, path: path, ownerUID: ownerUID, groupID: groupID, identity: identity}, nil
}

type socketIdentity struct {
	device uint64
	inode  uint64
}

type ownedUnixListener struct {
	*net.UnixListener
	path      string
	ownerUID  uint32
	groupID   uint32
	identity  *socketIdentity
	closeOnce sync.Once
	closeErr  error
}

func (l *ownedUnixListener) Close() error {
	l.closeOnce.Do(func() {
		closeErr := l.UnixListener.Close()
		removeErr := removeSocketIfOwned(
			l.path,
			l.ownerUID,
			l.groupID,
			l.identity,
		)
		l.closeErr = errors.Join(closeErr, removeErr)
	})

	return l.closeErr
}

func removeStaleOwnedSocket(path string, ownerUID, groupID uint32) error {
	identity, err := socketFileIdentity(path, ownerUID, groupID)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return ErrSocketPathConflict
	}
	conn, dialErr := net.DialTimeout("unix", path, 200*time.Millisecond)
	if dialErr == nil {
		_ = conn.Close()
		return ErrSocketPathConflict
	}
	if !isSocketNotListening(dialErr) {
		return ErrSocketPathConflict
	}
	return removeSocketIfOwned(path, ownerUID, groupID, identity)
}

func socketFileIdentity(path string, ownerUID, groupID uint32) (*socketIdentity, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeSocket == 0 || info.Mode().Perm() != socketMode {
		return nil, ErrSocketPathConflict
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != ownerUID || stat.Gid != groupID {
		return nil, ErrSocketPathConflict
	}
	return &socketIdentity{device: uint64(stat.Dev), inode: stat.Ino}, nil
}

func socketIdentityAt(path string) (*socketIdentity, error) {
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeSocket == 0 {
		return nil, ErrSocketPathConflict
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return nil, ErrSocketPathConflict
	}
	return &socketIdentity{device: uint64(stat.Dev), inode: stat.Ino}, nil
}

func removeSocketIfIdentity(path string, expected *socketIdentity) error {
	current, err := socketIdentityAt(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil || expected == nil || *current != *expected {
		return ErrSocketPathConflict
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func removeSocketIfOwned(path string, ownerUID, groupID uint32, expected *socketIdentity) error {
	current, err := socketFileIdentity(path, ownerUID, groupID)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return ErrSocketPathConflict
	}
	if expected != nil && *current != *expected {
		return ErrSocketPathConflict
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func validateSocketParent(path string, ownerUID uint32) error {
	parent := filepath.Dir(path)
	info, err := os.Lstat(parent)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return ErrSocketPathConflict
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != ownerUID || info.Mode().Perm()&0o022 != 0 {
		return ErrSocketPathConflict
	}
	return nil
}
