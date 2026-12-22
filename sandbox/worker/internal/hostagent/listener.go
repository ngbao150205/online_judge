package hostagent

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

const socketMode os.FileMode = 0o660

// Serve owns the private UDS and HTTP server lifecycle. It deliberately does
// not start until the caller supplies the later-milestone operation handlers.
// No TCP listener or Docker endpoint is created here.
func Serve(ctx context.Context, config Config, identity AgentIdentity, handler http.Handler) error {
	if err := requireLinux(); err != nil {
		return err
	}
	if ctx == nil || handler == nil || config.Validate() != nil || identity.StableHostIdentity() != config.StableHostIdentity {
		return ErrInvalidConfiguration
	}
	if _, err := LoadBackendTLSConfig(config.BackendTLS); err != nil {
		return err
	}
	group, err := user.LookupGroup(socketGroupName)
	if err != nil {
		return fmt.Errorf("%w: required socket group unavailable", ErrInvalidConfiguration)
	}
	groupID, err := strconv.ParseUint(group.Gid, 10, 32)
	if err != nil {
		return fmt.Errorf("%w: invalid socket group", ErrInvalidConfiguration)
	}
	listener, err := listenPrivateSocket(config.SocketPath, uint32(groupID))
	if err != nil {
		return err
	}
	authenticator, err := NewAuthenticator(config, identity)
	if err != nil {
		_ = listener.Close()
		return err
	}
	return serveHTTP(ctx, listener, authenticator, handler)
}

func serveHTTP(ctx context.Context, listener net.Listener, authenticator *Authenticator, handler http.Handler) error {
	if ctx == nil || listener == nil || authenticator == nil || handler == nil {
		return ErrInvalidConfiguration
	}
	secured := authenticator.WrapListener(listener)
	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    8 << 10,
		ConnContext: func(ctx context.Context, conn net.Conn) context.Context {
			authenticated, ok := conn.(*authenticatedConn)
			if !ok {
				return ctx
			}
			return context.WithValue(ctx, peerContextKey{}, authenticated.peer)
		},
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- server.Serve(secured) }()

	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		shutdownErr := server.Shutdown(shutdownCtx)
		if shutdownErr != nil {
			_ = server.Close()
		}
		serveResult := <-serveErr
		closeErr := listener.Close()
		if shutdownErr != nil {
			return errors.Join(ctx.Err(), shutdownErr, closeErr, normalizeServeError(serveResult))
		}
		return errors.Join(closeErr, normalizeServeError(serveResult))
	case err := <-serveErr:
		_ = server.Close()
		_ = listener.Close()
		return normalizeServeError(err)
	}
}

func normalizeServeError(err error) error {
	if err == nil || errors.Is(err, http.ErrServerClosed) || errors.Is(err, net.ErrClosed) {
		return nil
	}
	return err
}

// listenPrivateSocket is Linux-only at the public entry point. The helper is
// isolated in a platform file so macOS cannot silently substitute another
// peer-authentication mechanism.
func listenPrivateSocket(path string, groupID uint32) (net.Listener, error) {
	return listenSocketPlatform(path, groupID)
}

func socketParent(path string) (string, error) {
	if path != DefaultSocketPath || !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return "", ErrSocketPathConflict
	}
	parent := filepath.Dir(path)
	if parent != "/run/judge" {
		return "", ErrSocketPathConflict
	}
	return parent, nil
}

func validateTrustedSocketParent(path string) error {
	parent, err := socketParent(path)
	if err != nil {
		return err
	}
	for _, directory := range []string{"/run", parent} {
		info, statErr := os.Lstat(directory)
		if statErr != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return ErrSocketPathConflict
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || stat.Uid != 0 || info.Mode().Perm()&0o022 != 0 {
			return ErrSocketPathConflict
		}
	}
	return nil
}
