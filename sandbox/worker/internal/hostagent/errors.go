package hostagent

import "errors"

var (
	ErrInvalidConfiguration = errors.New("HOST_AGENT_CONFIGURATION_INVALID")
	ErrUnauthorizedPeer     = errors.New("UNAUTHORIZED_PEER")
	ErrInvalidIdentity      = errors.New("INVALID_IDENTITY")
	ErrPeerCredentials      = errors.New("PEER_CREDENTIALS_UNAVAILABLE")
	ErrLinuxRequired        = errors.New("HOST_AGENT_LINUX_REQUIRED")
	ErrRootRequired         = errors.New("HOST_AGENT_ROOT_REQUIRED")
	ErrSocketPathConflict   = errors.New("SOCKET_PATH_CONFLICT")
	ErrProtocolRequest      = errors.New("INVALID_REQUEST")
	ErrProtocolVersion      = errors.New("UNSUPPORTED_API_VERSION")
	ErrHandlerUnavailable   = errors.New("OPERATION_UNAVAILABLE")
)
