//go:build linux

package build

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

func openArtifactNoFollow(cleanWS, relPath string) (*os.File, error) {
	wsFD, err := unix.Open(cleanWS, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) {
			return nil, fmt.Errorf("%w: workspace root is symlink or not a directory", errArtifactUnsafe)
		}
		return nil, err
	}
	defer func() { _ = unix.Close(wsFD) }()

	slashRel := filepath.ToSlash(relPath)
	how := &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_NONBLOCK | unix.O_CLOEXEC | unix.O_NOFOLLOW,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS,
	}
	fd, err := unix.Openat2(wsFD, slashRel, how)
	if err != nil {
		switch {
		case errors.Is(err, unix.ENOSYS):
			fd, err = openArtifactWalkOpenat(wsFD, slashRel)
			if err != nil {
				return nil, err
			}
		case errors.Is(err, unix.ELOOP), errors.Is(err, unix.EXDEV):
			return nil, fmt.Errorf("%w: symlink or path escape rejected", errArtifactUnsafe)
		case errors.Is(err, unix.ENOTDIR):
			return nil, fmt.Errorf("%w: artifact parent directory is invalid", errArtifactUnsafe)
		default:
			return nil, err
		}
	}
	return os.NewFile(uintptr(fd), filepath.Join(cleanWS, relPath)), nil
}
