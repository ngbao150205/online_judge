package hostagent

import (
	"context"
	"fmt"
	"net"
)

type peerCredentials struct {
	PID int32
	UID uint32
	GID uint32
}

// AuthenticatedPeer is created only from kernel-provided credentials and the
// root-owned allowlist. Its fields cannot be overwritten by request JSON.
type AuthenticatedPeer struct {
	pid                int32
	uid                uint32
	gid                uint32
	workerID           string
	stableHostIdentity string
	pool               string
	instanceIdentity   string
	hostBootIdentity   string
}

func (p AuthenticatedPeer) PID() int32                    { return p.pid }
func (p AuthenticatedPeer) UID() uint32                   { return p.uid }
func (p AuthenticatedPeer) GID() uint32                   { return p.gid }
func (p AuthenticatedPeer) WorkerID() string              { return p.workerID }
func (p AuthenticatedPeer) StableHostIdentity() string    { return p.stableHostIdentity }
func (p AuthenticatedPeer) Pool() string                  { return p.pool }
func (p AuthenticatedPeer) AgentInstanceIdentity() string { return p.instanceIdentity }
func (p AuthenticatedPeer) HostBootIdentity() string      { return p.hostBootIdentity }

type peerKey struct{ uid, gid uint32 }

type Authenticator struct {
	mappings map[peerKey]PeerMapping
	identity AgentIdentity
}

func NewAuthenticator(config Config, identity AgentIdentity) (*Authenticator, error) {
	if err := config.Validate(); err != nil {
		return nil, err
	}
	if identity.StableHostIdentity() != config.StableHostIdentity || !uuidPattern.MatchString(identity.InstanceIdentity()) || !uuidPattern.MatchString(identity.BootIdentity()) {
		return nil, ErrInvalidConfiguration
	}
	mappings := make(map[peerKey]PeerMapping, len(config.Peers))
	for _, mapping := range config.Peers {
		key := peerKey{uid: mapping.UID, gid: mapping.GID}
		if _, exists := mappings[key]; exists {
			return nil, ErrInvalidConfiguration
		}
		mappings[key] = mapping
	}
	return &Authenticator{mappings: mappings, identity: identity}, nil
}

func (a *Authenticator) authenticate(credentials peerCredentials) (AuthenticatedPeer, error) {
	if a == nil || credentials.PID <= 0 {
		return AuthenticatedPeer{}, ErrPeerCredentials
	}
	mapping, ok := a.mappings[peerKey{uid: credentials.UID, gid: credentials.GID}]
	if !ok || mapping.Pool != "BUILD" || mapping.StableHostIdentity != a.identity.StableHostIdentity() {
		return AuthenticatedPeer{}, ErrUnauthorizedPeer
	}
	return AuthenticatedPeer{
		pid: credentials.PID, uid: credentials.UID, gid: credentials.GID,
		workerID: mapping.WorkerID, stableHostIdentity: mapping.StableHostIdentity,
		pool: mapping.Pool, instanceIdentity: a.identity.InstanceIdentity(),
		hostBootIdentity: a.identity.BootIdentity(),
	}, nil
}

func (a *Authenticator) WrapListener(listener net.Listener) net.Listener {
	return &authenticatedListener{Listener: listener, authenticator: a, readCredentials: readPeerCredentials}
}

type authenticatedListener struct {
	net.Listener
	authenticator   *Authenticator
	readCredentials func(net.Conn) (peerCredentials, error)
}

func (l *authenticatedListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		credentials, err := l.readCredentials(conn)
		if err != nil {
			_ = conn.Close()
			continue
		}
		peer, err := l.authenticator.authenticate(credentials)
		if err != nil {
			_ = conn.Close()
			continue
		}
		return &authenticatedConn{Conn: conn, peer: peer}, nil
	}
}

type authenticatedConn struct {
	net.Conn
	peer AuthenticatedPeer
}

type peerContextKey struct{}

func peerFromContext(ctx context.Context) (AuthenticatedPeer, bool) {
	peer, ok := ctx.Value(peerContextKey{}).(AuthenticatedPeer)
	return peer, ok
}

func (c *authenticatedConn) String() string {
	return fmt.Sprintf("authenticated-uds-peer:%s", c.peer.workerID)
}
