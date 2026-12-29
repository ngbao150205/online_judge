package hostagent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func validTestConfig() Config {
	return Config{
		SocketPath:         DefaultSocketPath,
		StableHostIdentity: "build-host-01",
		Peers:              []PeerMapping{{UID: 1001, GID: 2001, WorkerID: "build-worker-01", StableHostIdentity: "build-host-01", Pool: "BUILD"}},
		BackendTLS: BackendTLSFiles{
			TrustBundleFile: "/etc/judge/backend-ca.pem", ClientCertificateFile: "/etc/judge/agent.pem",
			ClientPrivateKeyFile: "/etc/judge/agent.key", BackendServerName: "backend.internal",
			BackendServerURI: "spiffe://judge/backend", AgentClientURI: "spiffe://judge/host/build-host-01",
		},
	}
}

func testIdentity(t *testing.T, host string) AgentIdentity {
	t.Helper()
	identity, err := newAgentIdentity(host, "8b4a8300-1a51-4e4a-9bf1-321a095d5162")
	if err != nil {
		t.Fatal(err)
	}
	return identity
}

func TestConfigRejectsInvalidMappings(t *testing.T) {
	tests := map[string]func(*Config){
		"root uid":      func(c *Config) { c.Peers[0].UID = 0 },
		"root gid":      func(c *Config) { c.Peers[0].GID = 0 },
		"wrong pool":    func(c *Config) { c.Peers[0].Pool = "INTERACTIVE" },
		"host mismatch": func(c *Config) { c.Peers[0].StableHostIdentity = "other-host" },
		"duplicate uid": func(c *Config) {
			c.Peers = append(c.Peers, PeerMapping{UID: c.Peers[0].UID, GID: 3, WorkerID: "worker-2", StableHostIdentity: c.StableHostIdentity, Pool: "BUILD"})
		},
		"bad socket path": func(c *Config) { c.SocketPath = "/tmp/agent.sock" },
		"bad backend uri": func(c *Config) { c.BackendTLS.BackendServerURI = "spiffe://" },
	}
	for name, mutate := range tests {
		t.Run(name, func(t *testing.T) {
			config := validTestConfig()
			mutate(&config)
			if err := config.Validate(); err == nil {
				t.Fatal("expected configuration to be rejected")
			}
		})
	}
}

func TestStrictJSONRejectsDuplicateUnknownTrailingAndInvalidBytes(t *testing.T) {
	type request struct {
		Value string `json:"value"`
	}
	for _, body := range []string{
		`{"value":"a","value":"b"}`,
		`{"value":"a","extra":true}`,
		`{"value":"a"} {}`,
		"{\"value\":\"\xff\"}",
		"{\"value\":\"x\"}\x00",
	} {
		if _, err := DecodeRequest[request]([]byte(body)); err == nil {
			t.Fatalf("expected reject: %q", body)
		}
	}
	got, err := DecodeRequest[request]([]byte(`{"value":"ok"}`))
	if err != nil || got.Value != "ok" {
		t.Fatalf("valid JSON decode: got=%+v err=%v", got, err)
	}
}

func TestWorkerBootIdentityAndSourceRelativePathValidation(t *testing.T) {
	if err := ValidateWorkerBootID("8b4a8300-1a51-4e4a-9bf1-321a095d5162"); err != nil {
		t.Fatalf("valid Worker boot UUID rejected: %v", err)
	}
	if !errors.Is(ValidateWorkerBootID("../worker"), ErrInvalidIdentity) {
		t.Fatal("invalid Worker boot identity should be rejected")
	}
	for _, value := range []string{"main.cpp", "src/main.cpp", "nested/module.py"} {
		if !validRelativeSourcePath(value) {
			t.Errorf("valid relative path rejected: %q", value)
		}
	}
	for _, value := range []string{"", "/etc/passwd", "../escape", "src/../../escape", `src\\main.cpp`, "a\x00b"} {
		if validRelativeSourcePath(value) {
			t.Errorf("unsafe relative path accepted: %q", value)
		}
	}
}

func TestIdentityAndPeerAuthenticationAreSeparated(t *testing.T) {
	config := validTestConfig()
	identity := testIdentity(t, config.StableHostIdentity)
	auth, err := NewAuthenticator(config, identity)
	if err != nil {
		t.Fatal(err)
	}
	peer, err := auth.authenticate(peerCredentials{PID: 92, UID: 1001, GID: 2001})
	if err != nil {
		t.Fatal(err)
	}
	if peer.WorkerID() != "build-worker-01" || peer.PID() != 92 || peer.Pool() != "BUILD" || peer.StableHostIdentity() != "build-host-01" {
		t.Fatalf("unexpected authenticated identity: %+v", peer)
	}
	if peer.AgentInstanceIdentity() != identity.InstanceIdentity() || peer.HostBootIdentity() != identity.BootIdentity() {
		t.Fatal("agent instance or host boot identity was conflated")
	}
	if _, err := auth.authenticate(peerCredentials{PID: 92, UID: 9999, GID: 2001}); !errors.Is(err, ErrUnauthorizedPeer) {
		t.Fatalf("unknown UID should be denied, got %v", err)
	}
	if _, err := auth.authenticate(peerCredentials{PID: 92, UID: 1001, GID: 9}); !errors.Is(err, ErrUnauthorizedPeer) {
		t.Fatalf("wrong GID should be denied, got %v", err)
	}
	if _, err := auth.authenticate(peerCredentials{}); !errors.Is(err, ErrPeerCredentials) {
		t.Fatalf("missing kernel identity should fail closed, got %v", err)
	}
	second := testIdentity(t, config.StableHostIdentity)
	if second.InstanceIdentity() == identity.InstanceIdentity() {
		t.Fatal("agent instance identity must change across process starts")
	}
}

func TestHostIdentitySourceAndListenerFailClosedOutsideLinux(t *testing.T) {
	_, identityErr := NewAgentIdentityFromHost("build-host-01")
	if runtime.GOOS != "linux" {
		if !errors.Is(identityErr, ErrLinuxRequired) {
			t.Fatalf("non-Linux host identity must fail closed, got %v", identityErr)
		}
		if err := Serve(context.Background(), validTestConfig(), testIdentity(t, "build-host-01"), http.NotFoundHandler()); !errors.Is(err, ErrLinuxRequired) {
			t.Fatalf("non-Linux listener must not fallback, got %v", err)
		}
		return
	}
	if identityErr != nil {
		t.Fatalf("Linux kernel boot identity unavailable: %v", identityErr)
	}
}

func TestListenerClosesConnectionWhenPeerCredentialReadFails(t *testing.T) {
	serverSide, clientSide := net.Pipe()
	defer clientSide.Close()
	base := &singleConnListener{conn: serverSide}
	listener := &authenticatedListener{
		Listener:      base,
		authenticator: &Authenticator{},
		readCredentials: func(net.Conn) (peerCredentials, error) {
			return peerCredentials{}, ErrPeerCredentials
		},
	}
	if _, err := listener.Accept(); err == nil {
		t.Fatal("listener should not return a connection with missing credentials")
	}
	if _, err := clientSide.Write([]byte("x")); err == nil {
		t.Fatal("unauthenticated connection was not closed")
	}
}

type singleConnListener struct {
	conn net.Conn
	done bool
}

func (l *singleConnListener) Accept() (net.Conn, error) {
	if !l.done {
		l.done = true
		return l.conn, nil
	}
	return nil, fmt.Errorf("test listener closed")
}
func (l *singleConnListener) Close() error   { return nil }
func (l *singleConnListener) Addr() net.Addr { return &net.UnixAddr{Name: "test", Net: "unix"} }

func TestProtocolRequiresAuthenticatedPeerAndIsolatesConcurrentIdentity(t *testing.T) {
	var mu sync.Mutex
	seen := map[string]int{}
	handler := NewProtocolHandler(map[string]OperationHandler{
		"InspectWorkspace": func(_ context.Context, peer AuthenticatedPeer, _ RequestEnvelope, body []byte) (OperationResult, error) {
			if _, err := DecodeRequest[map[string]any](body); err != nil {
				return OperationResult{}, err
			}
			mu.Lock()
			seen[peer.WorkerID()]++
			mu.Unlock()
			return OperationResult{Data: map[string]string{"worker": peer.WorkerID()}}, nil
		},
	})
	body := `{"apiVersion":1,"requestId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","operation":"InspectWorkspace","workerId":"placeholder","executionId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","buildAttemptId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","generation":"1","workspaceId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65"}`

	unauthenticated := httptest.NewRecorder()
	handler.ServeHTTP(unauthenticated, httptest.NewRequest(http.MethodPost, protocolPath, strings.NewReader(body)))
	if unauthenticated.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated request status = %d", unauthenticated.Code)
	}

	peers := []AuthenticatedPeer{
		{workerID: "worker-a", pool: "BUILD"},
		{workerID: "worker-b", pool: "BUILD"},
	}
	var wg sync.WaitGroup
	for _, peer := range peers {
		wg.Add(1)
		go func(peer AuthenticatedPeer) {
			defer wg.Done()
			peerBody := strings.Replace(body, `"workerId":"placeholder"`, `"workerId":"`+peer.WorkerID()+`"`, 1)
			req := httptest.NewRequest(http.MethodPost, protocolPath, strings.NewReader(peerBody))
			req.Header.Set("Content-Type", "application/json")
			req = req.WithContext(context.WithValue(req.Context(), peerContextKey{}, peer))
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, req)
			if response.Code != http.StatusOK {
				t.Errorf("worker %s status = %d, body=%s", peer.WorkerID(), response.Code, response.Body.String())
				return
			}
			var decoded struct {
				Data map[string]string `json:"data"`
			}
			if err := json.Unmarshal(response.Body.Bytes(), &decoded); err != nil || decoded.Data["worker"] != peer.WorkerID() {
				t.Errorf("identity crossed request boundary for %s: %v", peer.WorkerID(), err)
			}
		}(peer)
	}
	wg.Wait()
	if seen["worker-a"] != 1 || seen["worker-b"] != 1 {
		t.Fatalf("handler identity counts = %#v", seen)
	}
}

func TestProtocolRejectsSpoofingUnknownFieldsAndMalformedTuple(t *testing.T) {
	peer := AuthenticatedPeer{workerID: "actual-worker", pool: "BUILD"}
	handler := NewProtocolHandler(map[string]OperationHandler{
		"InspectWorkspace": func(context.Context, AuthenticatedPeer, RequestEnvelope, []byte) (OperationResult, error) {
			t.Fatal("invalid request reached business handler")
			return OperationResult{}, nil
		},
	})
	valid := `{"apiVersion":1,"requestId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","operation":"InspectWorkspace","workerId":"actual-worker","executionId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","buildAttemptId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","generation":"1","workspaceId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65"}`
	for _, body := range []string{
		strings.Replace(valid, `"workerId":"actual-worker"`, `"workerId":"forged-worker"`, 1),
		strings.Replace(valid, `,"workerId":"actual-worker"`, "", 1),
		strings.TrimSuffix(valid, "}") + `,"surprise":true}`,
		strings.Replace(valid, `"generation":"1"`, `"generation":"0"`, 1),
		strings.Replace(valid, `,"workspaceId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65"`, "", 1),
		strings.Replace(valid, `"workspaceId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65"`, `"workspaceId":"../../escape"`, 1),
	} {
		req := httptest.NewRequest(http.MethodPost, protocolPath, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req = req.WithContext(context.WithValue(req.Context(), peerContextKey{}, peer))
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		if response.Code < 400 {
			t.Fatalf("expected bad request, got %d for %s", response.Code, body)
		}
	}
}

func TestProtocolRejectsOversizedBodyBeforeHandler(t *testing.T) {
	peer := AuthenticatedPeer{workerID: "worker-a", pool: "BUILD"}
	handler := NewProtocolHandler(map[string]OperationHandler{
		"InspectWorkspace": func(context.Context, AuthenticatedPeer, RequestEnvelope, []byte) (OperationResult, error) {
			t.Fatal("oversized request reached handler")
			return OperationResult{}, nil
		},
	})
	body := `{"apiVersion":1,"requestId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","operation":"InspectWorkspace","workerId":"worker-a","executionId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","buildAttemptId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","generation":"1","workspaceId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","padding":"` + strings.Repeat("x", MaxRequestBytes) + `"}`
	req := httptest.NewRequest(http.MethodPost, protocolPath, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req = req.WithContext(context.WithValue(req.Context(), peerContextKey{}, peer))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, req)
	if response.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized request status = %d", response.Code)
	}
}

func TestProtocolPreservesOperationAfterDisconnectAndSupportsNDJSON(t *testing.T) {
	peer := AuthenticatedPeer{workerID: "worker-a", pool: "BUILD"}
	called := false
	handler := NewProtocolHandler(map[string]OperationHandler{
		"ResumeBuild": func(ctx context.Context, got AuthenticatedPeer, _ RequestEnvelope, _ []byte) (OperationResult, error) {
			called = true
			if ctx.Err() != nil {
				return OperationResult{}, ctx.Err()
			}
			if got.WorkerID() != peer.WorkerID() {
				return OperationResult{}, ErrUnauthorizedPeer
			}
			return OperationResult{ContentType: "application/x-ndjson", Body: bytes.NewBufferString("{\"sequence\":1}\n")}, nil
		},
	})
	body := `{"apiVersion":1,"requestId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","operation":"ResumeBuild","workerId":"worker-a","executionId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","buildAttemptId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","generation":"1","workspaceId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","runId":"c9ba8d8e-86a7-4da4-b97b-932d1c503f65","afterSequence":"0"}`
	req := httptest.NewRequest(http.MethodPost, protocolPath, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	base := context.WithValue(req.Context(), peerContextKey{}, peer)
	cancelled, cancel := context.WithCancel(base)
	cancel()
	req = req.WithContext(cancelled)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, req)
	if !called || response.Code != http.StatusOK || response.Header().Get("Content-Type") != "application/x-ndjson" || response.Body.String() != "{\"sequence\":1}\n" {
		t.Fatalf("disconnect-safe stream failed: called=%v status=%d content-type=%q body=%q", called, response.Code, response.Header().Get("Content-Type"), response.Body.String())
	}
}

func TestRunBuildProtocolRequiresVersionedImmutableInputContract(t *testing.T) {
	peer := AuthenticatedPeer{workerID: "actual-worker", pool: "BUILD"}
	called := 0
	handler := NewProtocolHandler(map[string]OperationHandler{
		"RunBuild": func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, body []byte) (OperationResult, error) {
			called++
			if _, err := DecodeRequest[RunBuildRequest](body); err != nil {
				return OperationResult{}, err
			}
			return OperationResult{Data: map[string]bool{"accepted": true}}, nil
		},
	})
	base := map[string]any{
		"apiVersion": ProtocolVersion, "requestId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		"operation": "RunBuild", "workerId": "actual-worker",
		"executionId":    "10000000-0000-4000-8000-000000000001",
		"buildJobId":     "20000000-0000-4000-8000-000000000002",
		"buildAttemptId": "30000000-0000-4000-8000-000000000003", "generation": "7",
		"workerBootId": "50000000-0000-4000-8000-000000000005",
		"workspaceId":  "40000000-0000-4000-8000-000000000004",
		"lease": map[string]string{
			"leaseId":    "60000000-0000-4000-8000-000000000006",
			"leaseToken": "lease.0123456789abcdef0123456789abcdef0123456789a",
		},
		"buildInputVersion": RunBuildInputContractVersion,
		"language":          "cpp",
		"immutableConfig":   json.RawMessage(`{"schemaVersion":1,"language":"cpp"}`),
		"toolchainProfile":  "linux-amd64-cpp-gcc14", "resourcePolicyId": "default-v1",
		"sourceRelativePath": "main.cpp",
		"sourceSHA256":       strings.Repeat("a", 64),
		"deadline":           "2030-01-01T00:00:00Z",
	}
	post := func(payload map[string]any) *httptest.ResponseRecorder {
		t.Helper()
		encoded, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, protocolPath, bytes.NewReader(encoded))
		req.Header.Set("Content-Type", "application/json")
		req = req.WithContext(context.WithValue(req.Context(), peerContextKey{}, peer))
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		return response
	}
	if response := post(base); response.Code != http.StatusOK {
		t.Fatalf("valid immutable RunBuild request status=%d body=%s", response.Code, response.Body.String())
	}
	invalidCases := map[string]func(map[string]any){
		"missing build job":           func(body map[string]any) { delete(body, "buildJobId") },
		"missing language":            func(body map[string]any) { delete(body, "language") },
		"missing immutable config":    func(body map[string]any) { delete(body, "immutableConfig") },
		"old input contract":          func(body map[string]any) { body["buildInputVersion"] = 1 },
		"non-object immutable config": func(body map[string]any) { body["immutableConfig"] = []any{"not", "an", "object"} },
		"invalid language":            func(body map[string]any) { body["language"] = "CPP;DROP" },
		"oversized immutable config": func(body map[string]any) {
			body["immutableConfig"] = json.RawMessage(`{"padding":"` + strings.Repeat("x", MaxImmutableConfigBytes) + `"}`)
		},
	}
	for name, mutate := range invalidCases {
		t.Run(name, func(t *testing.T) {
			payload := make(map[string]any, len(base))
			for key, value := range base {
				payload[key] = value
			}
			mutate(payload)
			if response := post(payload); response.Code < 400 {
				t.Fatalf("invalid RunBuild request was accepted: %s", response.Body.String())
			}
		})
	}
	if called != 1 {
		t.Fatalf("only the valid request should reach handler, got %d calls", called)
	}
}
