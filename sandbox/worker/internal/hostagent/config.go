package hostagent

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"unicode/utf8"
)

const (
	DefaultSocketPath = "/run/judge/build-host-agent.sock"
	socketGroupName   = "judge-build"
	maxConfigBytes    = 64 << 10
)

var opaqueIdentityPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$`)

type PeerMapping struct {
	UID                uint32 `json:"uid"`
	GID                uint32 `json:"gid"`
	WorkerID           string `json:"workerId"`
	StableHostIdentity string `json:"stableHostIdentity"`
	Pool               string `json:"pool"`
}

type BackendTLSFiles struct {
	TrustBundleFile       string `json:"trustBundleFile"`
	ClientCertificateFile string `json:"clientCertificateFile"`
	ClientPrivateKeyFile  string `json:"clientPrivateKeyFile"`
	BackendServerName     string `json:"backendServerName"`
	BackendServerURI      string `json:"backendServerURI"`
	AgentClientURI        string `json:"agentClientURI"`
}

// Config is loaded from a root-owned file. The peer map is the only local
// identity mapping authority; request payloads cannot add or replace entries.
type Config struct {
	SocketPath         string          `json:"socketPath"`
	StableHostIdentity string          `json:"stableHostIdentity"`
	Peers              []PeerMapping   `json:"peers"`
	BackendTLS         BackendTLSFiles `json:"backendTLS"`
}

func (c Config) Validate() error {
	if c.SocketPath != DefaultSocketPath || !filepath.IsAbs(c.SocketPath) || filepath.Clean(c.SocketPath) != c.SocketPath {
		return fmt.Errorf("%w: socket path", ErrInvalidConfiguration)
	}
	if !validStableHostIdentity(c.StableHostIdentity) || len(c.Peers) == 0 {
		return fmt.Errorf("%w: host identity or peer map", ErrInvalidConfiguration)
	}
	seenUID := make(map[uint32]struct{}, len(c.Peers))
	seenWorker := make(map[string]struct{}, len(c.Peers))
	for _, peer := range c.Peers {
		if peer.UID == 0 || peer.GID == 0 || !workerIDPattern.MatchString(peer.WorkerID) || peer.Pool != "BUILD" ||
			peer.StableHostIdentity != c.StableHostIdentity {
			return fmt.Errorf("%w: invalid Build Worker mapping", ErrInvalidConfiguration)
		}
		if _, exists := seenUID[peer.UID]; exists {
			return fmt.Errorf("%w: duplicate peer UID", ErrInvalidConfiguration)
		}
		if _, exists := seenWorker[peer.WorkerID]; exists {
			return fmt.Errorf("%w: duplicate worker identity", ErrInvalidConfiguration)
		}
		seenUID[peer.UID] = struct{}{}
		seenWorker[peer.WorkerID] = struct{}{}
	}
	if err := c.BackendTLS.validate(); err != nil {
		return err
	}
	return nil
}

func (b BackendTLSFiles) validate() error {
	if b.TrustBundleFile == "" || b.ClientCertificateFile == "" || b.ClientPrivateKeyFile == "" ||
		b.BackendServerName == "" || !validURIIdentity(b.BackendServerURI) || !validURIIdentity(b.AgentClientURI) {
		return fmt.Errorf("%w: Backend mTLS identity configuration", ErrInvalidConfiguration)
	}
	for _, path := range []string{b.TrustBundleFile, b.ClientCertificateFile, b.ClientPrivateKeyFile} {
		if !filepath.IsAbs(path) || filepath.Clean(path) != path {
			return fmt.Errorf("%w: mTLS file path", ErrInvalidConfiguration)
		}
	}
	return nil
}

func validURIIdentity(value string) bool {
	if len(value) == 0 || len(value) > 512 || strings.ContainsAny(value, "\r\n\x00") {
		return false
	}
	parsed, err := url.Parse(value)
	return err == nil && parsed.Scheme == "spiffe" && parsed.Host != "" && parsed.User == nil && parsed.RawQuery == "" && parsed.Fragment == ""
}

// LoadConfig reads a bounded, non-symlink, root-owned configuration file.
// It rejects group/other write permissions and malformed/duplicate JSON keys.
func LoadConfig(path string) (Config, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return Config{}, fmt.Errorf("%w: config path", ErrInvalidConfiguration)
	}
	if err := validateRootOwnedPathParents(path); err != nil {
		return Config{}, fmt.Errorf("%w: config path", ErrInvalidConfiguration)
	}
	data, err := readProtectedRootFile(path, false, maxConfigBytes)
	if err != nil || len(data) > maxConfigBytes {
		return Config{}, fmt.Errorf("%w: config file size", ErrInvalidConfiguration)
	}
	var config Config
	if err := strictUnmarshal(data, &config); err != nil {
		return Config{}, fmt.Errorf("%w: config file format", ErrInvalidConfiguration)
	}
	if err := config.Validate(); err != nil {
		return Config{}, err
	}
	return config, nil
}

func validateNoSymlinkComponents(path string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return ErrInvalidConfiguration
	}
	current := string(filepath.Separator)
	for _, component := range strings.Split(strings.TrimPrefix(path, current), current) {
		if component == "" {
			continue
		}
		current = filepath.Join(current, component)
		info, err := os.Lstat(current)
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			return ErrInvalidConfiguration
		}
	}
	return nil
}

func validateRootOwnedPathParents(path string) error {
	if err := validateNoSymlinkComponents(path); err != nil {
		return err
	}
	directory := filepath.Dir(path)
	for {
		info, err := os.Lstat(directory)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return ErrInvalidConfiguration
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || stat.Uid != 0 || info.Mode().Perm()&0o022 != 0 {
			return ErrInvalidConfiguration
		}
		if directory == string(filepath.Separator) {
			break
		}
		directory = filepath.Dir(directory)
	}
	return nil
}

func readProtectedRootFile(path string, private bool, maxBytes int64) ([]byte, error) {
	if err := validateRootOwnedPathParents(path); err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return nil, ErrInvalidConfiguration
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != 0 || info.Mode().Perm()&0o022 != 0 || (private && info.Mode().Perm()&0o077 != 0) || info.Size() <= 0 || info.Size() > maxBytes {
		return nil, ErrInvalidConfiguration
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), path)
	defer file.Close()
	var opened syscall.Stat_t
	if err := syscall.Fstat(fd, &opened); err != nil || opened.Uid != 0 || opened.Dev != stat.Dev || opened.Ino != stat.Ino || opened.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return nil, ErrInvalidConfiguration
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil || len(data) == 0 || int64(len(data)) > maxBytes {
		return nil, ErrInvalidConfiguration
	}
	return data, nil
}

func strictUnmarshal(data []byte, target any) error {
	if !validJSONBytes(data) || hasDuplicateJSONKeys(data) != nil {
		return ErrProtocolRequest
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return ErrProtocolRequest
	}
	return nil
}

func validJSONBytes(data []byte) bool {
	if len(data) == 0 || bytes.IndexByte(data, 0) >= 0 {
		return false
	}
	return utf8.Valid(data) && json.Valid(data)
}
