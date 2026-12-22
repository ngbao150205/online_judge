package hostagent

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"regexp"
)

var (
	workerIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	uuidPattern     = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
)

// AgentIdentity separates provisioned host identity from a process instance
// and the operating-system boot identity. It is immutable outside this package.
type AgentIdentity struct {
	stableHostIdentity string
	instanceIdentity   string
	bootIdentity       string
}

func newAgentIdentity(stableHostIdentity, bootIdentity string) (AgentIdentity, error) {
	if !validStableHostIdentity(stableHostIdentity) || !uuidPattern.MatchString(bootIdentity) {
		return AgentIdentity{}, ErrInvalidConfiguration
	}
	instance, err := newUUID()
	if err != nil {
		return AgentIdentity{}, fmt.Errorf("HOST_AGENT_INSTANCE_ID_UNAVAILABLE")
	}
	return AgentIdentity{
		stableHostIdentity: stableHostIdentity,
		instanceIdentity:   instance,
		bootIdentity:       bootIdentity,
	}, nil
}

// NewAgentIdentityFromHost derives only the OS boot identity locally. The
// stable host identity remains provisioned configuration and is never inferred
// from a hostname or address.
func NewAgentIdentityFromHost(stableHostIdentity string) (AgentIdentity, error) {
	bootIdentity, err := readHostBootIdentity()
	if err != nil {
		return AgentIdentity{}, err
	}
	return newAgentIdentity(stableHostIdentity, bootIdentity)
}

func (i AgentIdentity) StableHostIdentity() string { return i.stableHostIdentity }
func (i AgentIdentity) InstanceIdentity() string   { return i.instanceIdentity }
func (i AgentIdentity) BootIdentity() string       { return i.bootIdentity }

func newUUID() (string, error) {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "", err
	}
	value[6] = (value[6] & 0x0f) | 0x40
	value[8] = (value[8] & 0x3f) | 0x80
	encoded := hex.EncodeToString(value[:])
	return encoded[:8] + "-" + encoded[8:12] + "-" + encoded[12:16] + "-" + encoded[16:20] + "-" + encoded[20:], nil
}

func validStableHostIdentity(value string) bool {
	return len(value) > 0 && len(value) <= 256 && opaqueIdentityPattern.MatchString(value)
}
