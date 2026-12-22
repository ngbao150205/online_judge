package hostagent

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net"
	"net/url"
	"time"
)

const maxTLSMaterialBytes = 2 << 20

// LoadBackendTLSConfig builds the Host Agent's outbound mTLS configuration.
// Standard TLS chain and DNS verification remain enabled; VerifyConnection
// adds the configured URI SAN identity check after normal verification.
func LoadBackendTLSConfig(files BackendTLSFiles) (*tls.Config, error) {
	return loadBackendTLSConfigAt(files, time.Now())
}

func loadBackendTLSConfigAt(files BackendTLSFiles, now time.Time) (*tls.Config, error) {
	if err := files.validate(); err != nil {
		return nil, err
	}
	caPEM, err := readRootOwnedTLSFile(files.TrustBundleFile, false)
	if err != nil {
		return nil, fmt.Errorf("BACKEND_TRUST_BUNDLE_UNAVAILABLE")
	}
	certPEM, err := readRootOwnedTLSFile(files.ClientCertificateFile, false)
	if err != nil {
		return nil, fmt.Errorf("HOST_AGENT_CLIENT_IDENTITY_INVALID")
	}
	keyPEM, err := readRootOwnedTLSFile(files.ClientPrivateKeyFile, true)
	if err != nil {
		return nil, fmt.Errorf("HOST_AGENT_CLIENT_IDENTITY_INVALID")
	}
	return buildBackendTLSConfig(files, caPEM, certPEM, keyPEM, now)
}

func buildBackendTLSConfig(files BackendTLSFiles, caPEM, certPEM, keyPEM []byte, now time.Time) (*tls.Config, error) {
	if err := files.validate(); err != nil {
		return nil, err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(caPEM) {
		return nil, fmt.Errorf("BACKEND_TRUST_BUNDLE_INVALID")
	}
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil || len(pair.Certificate) == 0 {
		return nil, fmt.Errorf("HOST_AGENT_CLIENT_IDENTITY_INVALID")
	}
	leaf, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return nil, fmt.Errorf("HOST_AGENT_CLIENT_IDENTITY_INVALID")
	}
	clientIntermediates := x509.NewCertPool()
	for _, raw := range pair.Certificate[1:] {
		cert, parseErr := x509.ParseCertificate(raw)
		if parseErr != nil {
			return nil, fmt.Errorf("HOST_AGENT_CLIENT_IDENTITY_INVALID")
		}
		clientIntermediates.AddCert(cert)
	}
	if _, err := leaf.Verify(x509.VerifyOptions{
		Roots: roots, Intermediates: clientIntermediates, CurrentTime: now,
		KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}); err != nil || !hasURISAN(leaf, files.AgentClientURI) {
		return nil, fmt.Errorf("HOST_AGENT_CLIENT_IDENTITY_UNTRUSTED")
	}

	backendURI, _ := url.Parse(files.BackendServerURI)
	config := &tls.Config{
		MinVersion:   tls.VersionTLS13,
		RootCAs:      roots,
		Certificates: []tls.Certificate{pair},
		ServerName:   files.BackendServerName,
	}
	config.VerifyConnection = func(state tls.ConnectionState) error {
		if len(state.PeerCertificates) == 0 || state.VerifiedChains == nil {
			return fmt.Errorf("BACKEND_IDENTITY_UNVERIFIED")
		}
		if net.ParseIP(files.BackendServerName) == nil && state.ServerName != files.BackendServerName {
			return fmt.Errorf("BACKEND_IDENTITY_UNVERIFIED")
		}
		if !hasURISAN(state.PeerCertificates[0], backendURI.String()) {
			return fmt.Errorf("BACKEND_IDENTITY_MISMATCH")
		}
		return nil
	}
	return config, nil
}

func readRootOwnedTLSFile(path string, private bool) ([]byte, error) {
	return readProtectedRootFile(path, private, maxTLSMaterialBytes)
}

func hasURISAN(cert *x509.Certificate, expected string) bool {
	if cert == nil || expected == "" {
		return false
	}
	for _, uri := range cert.URIs {
		if uri.String() == expected {
			return true
		}
	}
	return false
}
