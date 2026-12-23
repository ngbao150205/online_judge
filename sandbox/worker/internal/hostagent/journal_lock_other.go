//go:build !linux

package hostagent

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

func openAndLockJournalFile(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open journal lock file: %w", err)
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, fmt.Errorf("%w: lock file is not a regular file", ErrJournalCorrupt)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("chmod journal lock file: %w", err)
	}

	raw, err := f.SyscallConn()
	if err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("journal lock syscall conn: %w", err)
	}
	var lockErr error
	if err := raw.Control(func(fd uintptr) {
		lockErr = syscall.Flock(int(fd), syscall.LOCK_EX|syscall.LOCK_NB)
	}); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("journal flock control: %w", err)
	}
	if lockErr != nil {
		_ = f.Close()
		if errors.Is(lockErr, syscall.EWOULDBLOCK) || errors.Is(lockErr, syscall.EAGAIN) {
			return nil, ErrJournalLocked
		}
		return nil, fmt.Errorf("acquire journal flock: %w", lockErr)
	}
	return f, nil
}

func unlockAndCloseJournalFile(f *os.File) error {
	if f == nil {
		return nil
	}
	if raw, err := f.SyscallConn(); err == nil {
		_ = raw.Control(func(fd uintptr) {
			_ = syscall.Flock(int(fd), syscall.LOCK_UN)
		})
	}
	return f.Close()
}

func syncDirNoFollow(dir string) error {
	d, err := os.OpenFile(dir, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return fmt.Errorf("open journal dir for sync: %w", err)
	}
	defer d.Close()
	if err := d.Sync(); err != nil {
		return fmt.Errorf("sync journal dir: %w", err)
	}
	return nil
}
