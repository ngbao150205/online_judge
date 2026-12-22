package hostagent

import (
	"context"
	"crypto/tls"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) { return f(request) }

func TestBackendControlClientBindsIdentityAndRegistrationRequest(t *testing.T) {
	identity, err := newAgentIdentity("host-01", "00000000-0000-4000-8000-000000000002")
	if err != nil {
		t.Fatal(err)
	}
	base, _ := url.Parse("https://backend.internal")
	client := &BackendControlClient{baseURL: base, identity: identity, client: &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
		if request.URL.Path != "/internal/host-agent/v1/registration/register" || request.Method != http.MethodPost {
			t.Fatalf("unexpected request: %s %s", request.Method, request.URL)
		}
		if request.Header.Get("Content-Type") != "application/json" || request.Header.Get("Accept") != "application/json" {
			t.Fatal("missing JSON headers")
		}
		body, _ := io.ReadAll(request.Body)
		for _, expected := range []string{identity.InstanceIdentity(), identity.BootIdentity(), "register-1"} {
			if !strings.Contains(string(body), expected) {
				t.Fatalf("request missing %q: %s", expected, body)
			}
		}
		if strings.Contains(string(body), "stableHostIdentity") {
			t.Fatalf("host identity must be certificate-bound: %s", body)
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"data":{"agentInstanceId":"00000000-0000-4000-8000-000000000001","hostBootId":"00000000-0000-4000-8000-000000000002","state":"REGISTERED","activated":false}}`))}, nil
	})}}
	result, err := client.Register(context.Background(), "register-1")
	if err != nil {
		t.Fatal(err)
	}
	if result.State != "REGISTERED" || result.Activated {
		t.Fatalf("unexpected response: %#v", result)
	}
}

func TestBackendControlClientRejectsInsecureEndpointAndTLSConfig(t *testing.T) {
	identity, _ := newAgentIdentity("host-01", "00000000-0000-4000-8000-000000000002")
	for _, endpoint := range []string{"http://backend.internal", "https://user@backend.internal", "https://backend.internal/path", "https://backend.internal?x=1"} {
		if _, err := newBackendControlClient(endpoint, &tls.Config{MinVersion: tls.VersionTLS13}, identity, time.Second); err == nil {
			t.Fatalf("endpoint accepted: %s", endpoint)
		}
	}
	if _, err := newBackendControlClient("https://backend.internal", &tls.Config{MinVersion: tls.VersionTLS12}, identity, time.Second); err == nil {
		t.Fatal("TLS below 1.3 accepted")
	}
	if _, err := newBackendControlClient("https://backend.internal", &tls.Config{MinVersion: tls.VersionTLS13, InsecureSkipVerify: true}, identity, time.Second); err == nil {
		t.Fatal("insecure TLS accepted")
	}
}

func TestBackendControlClientDecodesStableServerError(t *testing.T) {
	identity, _ := newAgentIdentity("host-01", "00000000-0000-4000-8000-000000000002")
	base, _ := url.Parse("https://backend.internal")
	client := &BackendControlClient{baseURL: base, identity: identity, client: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 409, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"error":"STALE_AGENT_INSTANCE"}`))}, nil
	})}}
	_, err := client.Heartbeat(context.Background(), "1", "2")
	controlErr, ok := err.(*BackendControlError)
	if !ok || controlErr.HTTPStatus != 409 || controlErr.Code != "STALE_AGENT_INSTANCE" {
		t.Fatalf("unexpected error: %#v", err)
	}
}

func TestBackendControlClientDoesNotFollowRedirects(t *testing.T) {
	identity, _ := newAgentIdentity("host-01", "00000000-0000-4000-8000-000000000002")
	base, _ := url.Parse("https://backend.internal")
	client := &BackendControlClient{baseURL: base, identity: identity, client: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusTemporaryRedirect, Header: http.Header{"Location": []string{"https://other.internal/collect"}}, Body: io.NopCloser(strings.NewReader(`{"error":"REDIRECT_NOT_ALLOWED"}`))}, nil
	})}}
	_, err := client.Heartbeat(context.Background(), "5", "6")
	controlErr, ok := err.(*BackendControlError)
	if !ok || controlErr.HTTPStatus != http.StatusTemporaryRedirect || controlErr.Code != "REDIRECT_NOT_ALLOWED" {
		t.Fatalf("unexpected redirect handling: %#v", err)
	}
}

func TestBackendControlClientActivationHeartbeatAndWorkspaceAuthorizationPayloads(t *testing.T) {
	identity, _ := newAgentIdentity("host-01", "00000000-0000-4000-8000-000000000002")
	base, _ := url.Parse("https://backend.internal")
	client := &BackendControlClient{baseURL: base, identity: identity, client: &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
		body, _ := io.ReadAll(request.Body)
		payload := string(body)
		if !strings.Contains(payload, identity.InstanceIdentity()) || !strings.Contains(payload, identity.BootIdentity()) {
			t.Fatalf("request lacks bound agent identity: %s", payload)
		}
		var response string
		switch request.URL.Path {
		case "/internal/host-agent/v1/registration/activate":
			if !strings.Contains(payload, "activate-1") || !strings.Contains(payload, `"expectedFencingEpoch":"4"`) {
				t.Fatalf("activation idempotency/epoch absent: %s", payload)
			}
			response = `{"data":{"agentInstanceId":"00000000-0000-4000-8000-000000000001","hostBootId":"00000000-0000-4000-8000-000000000002","fencingEpoch":"5","state":"ACTIVE"}}`
		case "/internal/host-agent/v1/registration/heartbeat":
			if !strings.Contains(payload, `"sequence":"6"`) {
				t.Fatalf("heartbeat sequence absent: %s", payload)
			}
			response = `{"data":{"state":"ACTIVE","agentInstanceId":"00000000-0000-4000-8000-000000000001","hostBootId":"00000000-0000-4000-8000-000000000002","fencingEpoch":"5","sequence":"6","leaseUntil":"2026-12-16T12:00:00Z"}}`
		case "/internal/host-agent/v1/workspaces/authorize":
			if !strings.Contains(payload, "authorize-1") || strings.Contains(payload, `"workspaceId"`) {
				t.Fatalf("workspace identity must be Backend-issued: %s", payload)
			}
			response = `{"data":{"authorizationId":"00000000-0000-4000-8000-000000000003","decision":"AUTHORIZED","workspaceId":"00000000-0000-4000-8000-000000000004","expiresAt":"2026-12-16T12:00:10Z","replayed":false,"usable":true,"currentUsabilityCode":null}}`
		default:
			t.Fatalf("unexpected path %s", request.URL.Path)
		}
		return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(response))}, nil
	})}}
	if got, err := client.Activate(context.Background(), "activate-1", "4", true); err != nil || got.FencingEpoch != "5" {
		t.Fatalf("activation response=%#v error=%v", got, err)
	}
	if got, err := client.Heartbeat(context.Background(), "5", "6"); err != nil || got.Sequence != "6" {
		t.Fatalf("heartbeat response=%#v error=%v", got, err)
	}
	if got, err := client.AuthorizeWorkspace(context.Background(), "authorize-1", WorkspaceAuthorizationRequest{FencingEpoch: "5", ExecutionID: "e", BuildJobID: "j", BuildAttemptID: "a", Generation: "1", WorkerID: "worker", WorkerBootID: "worker-boot", LeaseID: "lease", LeaseToken: "opaque-lease-token-material", ResourcePolicyID: "policy", PolicyDigest: strings.Repeat("a", 64)}); err != nil || got.Decision != "AUTHORIZED" || got.WorkspaceID == "" || !got.Usable {
		t.Fatalf("authorization response=%#v error=%v", got, err)
	}
}
