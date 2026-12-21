//go:build !linux

package build

import (
	"context"
	"errors"
)

// NewNativeContainerdClient is only supported on Linux hosts running containerd.
func NewNativeContainerdClient(_ context.Context, _, _ string) (ContainerdClient, error) {
	return nil, errors.New("native containerd client requires linux")
}
