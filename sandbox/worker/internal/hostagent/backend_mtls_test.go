package hostagent

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/url"
	"testing"
	"time"
)

func TestBackendTLSConfigVerifiesChainEKUAndConfiguredURISAN(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	caCert, caKey, caPEM := testCA(t, now)
	clientPEM, clientKeyPEM := issueTestCertificate(t, caCert, caKey, now, "agent", []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}, nil, "spiffe://judge/host/build-host-01")
	serverPEM, _ := issueTestCertificate(t, caCert, caKey, now, "backend.internal", []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, []string{"backend.internal"}, "spiffe://judge/backend")
	serverBlock, _ := pem.Decode(serverPEM)
	serverCert, err := x509.ParseCertificate(serverBlock.Bytes)
	if err != nil {
		t.Fatal(err)
	}

	files := validTestConfig().BackendTLS
	config, err := buildBackendTLSConfig(files, caPEM, clientPEM, clientKeyPEM, now)
	if err != nil {
		t.Fatal(err)
	}
	if config.InsecureSkipVerify || config.MinVersion != tls.VersionTLS13 || config.ServerName != "backend.internal" {
		t.Fatal("TLS configuration weakened default verification or protocol baseline")
	}
	if err := config.VerifyConnection(tls.ConnectionState{PeerCertificates: []*x509.Certificate{serverCert}, VerifiedChains: [][]*x509.Certificate{{serverCert, caCert}}, ServerName: "backend.internal"}); err != nil {
		t.Fatalf("expected verified Backend identity: %v", err)
	}
	if err := config.VerifyConnection(tls.ConnectionState{PeerCertificates: []*x509.Certificate{serverCert}, VerifiedChains: [][]*x509.Certificate{{serverCert, caCert}}, ServerName: "wrong.internal"}); err == nil {
		t.Fatal("wrong DNS identity was accepted")
	}

	files.AgentClientURI = "spiffe://judge/host/other"
	if _, err := buildBackendTLSConfig(files, caPEM, clientPEM, clientKeyPEM, now); err == nil {
		t.Fatal("wrong Host Agent URI SAN was accepted")
	}
	wrongEKU, wrongKey := issueTestCertificate(t, caCert, caKey, now, "agent", []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, nil, "spiffe://judge/host/build-host-01")
	files.AgentClientURI = "spiffe://judge/host/build-host-01"
	if _, err := buildBackendTLSConfig(files, caPEM, wrongEKU, wrongKey, now); err == nil {
		t.Fatal("client certificate with server-only EKU was accepted")
	}
	expiredCert, expiredKey := issueTestCertificate(t, caCert, caKey, now.Add(-48*time.Hour), "agent", []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}, nil, "spiffe://judge/host/build-host-01")
	if _, err := buildBackendTLSConfig(files, caPEM, expiredCert, expiredKey, now); err == nil {
		t.Fatal("expired client certificate was accepted")
	}
	if _, err := buildBackendTLSConfig(files, []byte("untrusted"), clientPEM, clientKeyPEM, now); err == nil {
		t.Fatal("untrusted CA data was accepted")
	}
}

func testCA(t *testing.T, now time.Time) (*x509.Certificate, *ecdsa.PrivateKey, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test CA"}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(24 * time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return cert, key, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func issueTestCertificate(t *testing.T, ca *x509.Certificate, caKey *ecdsa.PrivateKey, now time.Time, cn string, eku []x509.ExtKeyUsage, dnsNames []string, uriValue string) ([]byte, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	uri, err := url.Parse(uriValue)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(now.UnixNano()), Subject: pkix.Name{CommonName: cn}, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(24 * time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: eku, DNSNames: dnsNames, URIs: []*url.URL{uri}}
	der, err := x509.CreateCertificate(rand.Reader, template, ca, &key.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	return certPEM, keyPEM
}
