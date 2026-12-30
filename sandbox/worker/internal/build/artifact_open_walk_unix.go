//go:build linux || darwin

package build

import (
	"errors"
	"fmt"
	"strings"

	"golang.org/x/sys/unix"
)

func openArtifactWalkOpenat(wsFD int, slashRel string) (int, error) {
	parts := strings.Split(slashRel, "/")
	if len(parts) == 0 {
		return -1, fmt.Errorf("%w: invalid artifact path", errArtifactUnsafe)
	}
	dirFD := wsFD
	ownsDirFD := false
	defer func() {
		if ownsDirFD {
			_ = unix.Close(dirFD)
		}
	}()

	for _, seg := range parts[:len(parts)-1] {
		if seg == "" || seg == "." || seg == ".." {
			return -1, fmt.Errorf("%w: invalid artifact parent segment", errArtifactUnsafe)
		}
		nextFD, err := unix.Openat(dirFD, seg, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) {
				return -1, fmt.Errorf("%w: artifact parent directory is symlink or invalid", errArtifactUnsafe)
			}
			return -1, err
		}
		if ownsDirFD {
			_ = unix.Close(dirFD)
		}
		dirFD = nextFD
		ownsDirFD = true
	}

	leaf := parts[len(parts)-1]
	if leaf == "" || leaf == "." || leaf == ".." {
		return -1, fmt.Errorf("%w: invalid artifact filename", errArtifactUnsafe)
	}
	fd, err := unix.Openat(dirFD, leaf, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, unix.ELOOP) {
			return -1, fmt.Errorf("%w: symlink artifact rejected", errArtifactUnsafe)
		}
		return -1, err
	}
	return fd, nil
}
