//go:build darwin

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

	fd, err := openArtifactWalkOpenat(wsFD, filepath.ToSlash(relPath))
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), filepath.Join(cleanWS, relPath)), nil
}
