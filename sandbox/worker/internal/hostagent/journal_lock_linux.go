//go:build linux

package hostagent

import (
	"errors"
	"fmt"
	"io"
	"os"

	"golang.org/x/sys/unix"
)

func openAndLockJournalFile(path string) (*os.File, error) {
	f, err := os.OpenFile(path, unix.O_CREAT|unix.O_RDWR|unix.O_NOFOLLOW, 0o600)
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
	fl := unix.Flock_t{
		Type:   unix.F_WRLCK,
		Whence: io.SeekStart,
		Start:  0,
		Len:    0,
	}
	var lockErr error
	if err := raw.Control(func(fd uintptr) {
		lockErr = unix.FcntlFlock(fd, unix.F_OFD_SETLK, &fl)
	}); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("journal OFD lock control: %w", err)
	}
	if lockErr != nil {
		_ = f.Close()
		if errors.Is(lockErr, unix.EAGAIN) || errors.Is(lockErr, unix.EACCES) || errors.Is(lockErr, unix.EWOULDBLOCK) {
			return nil, ErrJournalLocked
		}
		return nil, fmt.Errorf("acquire journal OFD lock: %w", lockErr)
	}
	return f, nil
}

func unlockAndCloseJournalFile(f *os.File) error {
	if f == nil {
		return nil
	}
	if raw, err := f.SyscallConn(); err == nil {
		fl := unix.Flock_t{
			Type:   unix.F_UNLCK,
			Whence: io.SeekStart,
			Start:  0,
			Len:    0,
		}
		_ = raw.Control(func(fd uintptr) {
			_ = unix.FcntlFlock(fd, unix.F_OFD_SETLK, &fl)
		})
	}
	return f.Close()
}

func syncDirNoFollow(dir string) error {
	d, err := os.OpenFile(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return fmt.Errorf("open journal dir for sync: %w", err)
	}
	defer d.Close()
	if err := d.Sync(); err != nil {
		return fmt.Errorf("sync journal dir: %w", err)
	}
	return nil
}
