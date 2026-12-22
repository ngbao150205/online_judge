package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	workerv1 "kltn-worker/gen/judge/worker/v1"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
)

type config struct {
	target, serverName, workerID, hostID, profile, pool, certFile, keyFile, caFile string
	capabilities                                                                   []string
	capacity                                                                       *workerv1.ResourceCapacity
}

func main() {
	cfg, err := readConfig()
	if err != nil {
		log.Fatal(err)
	}
	cert, err := tls.LoadX509KeyPair(cfg.certFile, cfg.keyFile)
	if err != nil {
		log.Fatal("load worker mTLS certificate: ", err)
	}
	caPEM, err := os.ReadFile(cfg.caFile)
	if err != nil {
		log.Fatal("read backend CA: ", err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(caPEM) {
		log.Fatal("backend CA file contains no certificate")
	}
	transport := credentials.NewTLS(&tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{cert}, RootCAs: roots, ServerName: cfg.serverName})
	conn, err := grpc.NewClient(cfg.target, grpc.WithTransportCredentials(transport), grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(1<<20), grpc.MaxCallSendMsgSize(1<<20)))
	if err != nil {
		log.Fatal("create gRPC client: ", err)
	}
	defer conn.Close()

	bootID := newUUID()
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(stop)
	var heartbeat, renewal uint64
	var lastEpoch uint64
	for {
		err = controlLoop(conn, cfg, bootID, &heartbeat, &renewal, &lastEpoch, stop)
		if err == nil {
			return
		}
		log.Printf("control stream disconnected; reconnecting with same bootId: %v", err)
		select {
		case <-stop:
			return
		case <-time.After(2 * time.Second):
		}
	}
}

func controlLoop(conn *grpc.ClientConn, cfg config, bootID string, heartbeat, renewal, lastEpoch *uint64, stop <-chan os.Signal) error {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stream, err := workerv1.NewWorkerGatewayClient(conn).Control(ctx)
	if err != nil {
		return err
	}
	pool := workerv1.WorkerPool_POOL_UNSPECIFIED
	switch cfg.pool {
	case "BUILD":
		pool = workerv1.WorkerPool_BUILD
	case "INTERACTIVE":
		pool = workerv1.WorkerPool_INTERACTIVE
	case "CHECKER":
		pool = workerv1.WorkerPool_CHECKER
	}
	registerID := newUUID()
	if err := stream.Send(&workerv1.WorkerControlFrame{ProtocolMajor: 1, EventId: registerID, Body: &workerv1.WorkerControlFrame_Register{Register: &workerv1.RegisterRequest{
		WorkerId: cfg.workerID, BootId: bootID, Pool: pool, StableHostIdentity: cfg.hostID, Profile: cfg.profile,
		ProtocolMajor: 1, MinMinor: 0, MaxMinor: 0, Capabilities: cfg.capabilities, Capacity: cfg.capacity, RequestId: registerID,
	}}}); err != nil {
		return err
	}
	responses := make(chan *workerv1.BackendControlFrame, 8)
	readErrors := make(chan error, 1)
	go func() {
		for {
			message, recvErr := stream.Recv()
			if recvErr != nil {
				readErrors <- recvErr
				return
			}
			responses <- message
		}
	}()
	var ack *workerv1.RegisterAck
	select {
	case response := <-responses:
		ack = response.GetRegistered()
		if response.GetCommandId() != registerID || ack == nil || ack.GetConnection() == nil || ack.GetConnection().GetWorkerId() != cfg.workerID || ack.GetConnection().GetBootId() != bootID || ack.GetConnection().GetConnectionEpoch() <= *lastEpoch || ack.GetConnection().GetBackendInstanceId() == "" {
			return fmt.Errorf("invalid or stale RegisterAck")
		}
		*lastEpoch = ack.GetConnection().GetConnectionEpoch()
	case err := <-readErrors:
		return err
	case <-time.After(10 * time.Second):
		return fmt.Errorf("RegisterAck timeout")
	}
	ticker := time.NewTicker(time.Duration(max(uint32(1), ack.GetHeartbeatIntervalSeconds())) * time.Second)
	defer ticker.Stop()
	latestHeartbeatRequestID := ""
	for {
		select {
		case <-ticker.C:
			*heartbeat++
			*renewal++
			requestID := newUUID()
			latestHeartbeatRequestID = requestID
			if err := stream.Send(&workerv1.WorkerControlFrame{ProtocolMajor: 1, EventId: requestID, Body: &workerv1.WorkerControlFrame_Heartbeat{Heartbeat: &workerv1.HeartbeatRequest{
				Connection: ack.GetConnection(), HeartbeatSequence: *heartbeat, RenewalSequence: *renewal, Capacity: cfg.capacity, Healthy: true, RequestId: requestID,
			}}}); err != nil {
				return err
			}
		case response := <-responses:
			if response.GetCommandId() != latestHeartbeatRequestID || response.GetHeartbeatAck() == nil || response.GetHeartbeatAck().GetConnectionEpoch() != ack.GetConnection().GetConnectionEpoch() || response.GetHeartbeatAck().GetAcceptedHeartbeatSequence() != *heartbeat {
				return fmt.Errorf("stale or unexpected control acknowledgement")
			}
		case err := <-readErrors:
			return err
		case <-stop:
			drainID := newUUID()
			if err := stream.Send(&workerv1.WorkerControlFrame{ProtocolMajor: 1, EventId: drainID, Body: &workerv1.WorkerControlFrame_Drain{Drain: &workerv1.DrainRequest{Connection: ack.GetConnection(), DrainId: drainID, ReasonCode: "PROCESS_SHUTDOWN"}}}); err != nil {
				return err
			}
			select {
			case response := <-responses:
				if response.GetCommandId() != drainID || response.GetDrainAck() == nil || response.GetDrainAck().GetStatus() != workerv1.WorkerStatus_DRAINING {
					return fmt.Errorf("invalid DrainAck")
				}
			case <-time.After(5 * time.Second):
				return fmt.Errorf("DrainAck timeout")
			}
			return nil
		}
	}
}

func readConfig() (config, error) {
	get := func(key string) string { return strings.TrimSpace(os.Getenv(key)) }
	workerID, hostID, pool := get("WORKER_ID"), get("WORKER_HOST_IDENTITY"), strings.ToUpper(get("WORKER_POOL"))
	if workerID == "" || hostID == "" || get("WORKER_PROFILE") == "" {
		return config{}, fmt.Errorf("WORKER_ID, WORKER_HOST_IDENTITY and WORKER_PROFILE are required")
	}
	if pool != "BUILD" && pool != "INTERACTIVE" && pool != "CHECKER" {
		return config{}, fmt.Errorf("WORKER_POOL must be BUILD, INTERACTIVE or CHECKER")
	}
	var capabilities []string
	if raw := get("WORKER_CAPABILITIES_JSON"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &capabilities); err != nil {
			return config{}, fmt.Errorf("WORKER_CAPABILITIES_JSON is invalid")
		}
	}
	if len(capabilities) > 64 {
		return config{}, fmt.Errorf("WORKER_CAPABILITIES_JSON is too large")
	}
	for _, capability := range capabilities {
		if strings.TrimSpace(capability) == "" || len(capability) > 128 {
			return config{}, fmt.Errorf("WORKER_CAPABILITIES_JSON contains an invalid capability")
		}
	}
	uintEnv := func(key string) (uint64, error) {
		value := get(key)
		if value == "" {
			return 0, nil
		}
		return strconv.ParseUint(value, 10, 64)
	}
	maxSlots, err := uintEnv("WORKER_MAX_SLOTS")
	if err != nil || maxSlots > uint64(^uint32(0)) {
		return config{}, fmt.Errorf("WORKER_MAX_SLOTS is invalid")
	}
	cpuMillis, err := uintEnv("WORKER_CPU_MILLIS")
	if err != nil {
		return config{}, fmt.Errorf("WORKER_CPU_MILLIS is invalid")
	}
	memoryBytes, err := uintEnv("WORKER_MEMORY_BYTES")
	if err != nil {
		return config{}, fmt.Errorf("WORKER_MEMORY_BYTES is invalid")
	}
	diskBytes, err := uintEnv("WORKER_DISK_BYTES")
	if err != nil {
		return config{}, fmt.Errorf("WORKER_DISK_BYTES is invalid")
	}
	capacity := &workerv1.ResourceCapacity{MaxSlots: uint32(maxSlots), CpuMillis: cpuMillis, MemoryBytes: memoryBytes, DiskBytes: diskBytes}
	if capacity.MaxSlots == 0 {
		capacity.MaxSlots = 1
	}
	result := config{target: get("WORKER_GRPC_TARGET"), serverName: get("WORKER_GRPC_SERVER_NAME"), workerID: workerID, hostID: hostID,
		profile: get("WORKER_PROFILE"), pool: pool, certFile: get("WORKER_CLIENT_CERT_FILE"), keyFile: get("WORKER_CLIENT_KEY_FILE"), caFile: get("WORKER_SERVER_CA_FILE"), capabilities: capabilities, capacity: capacity}
	if result.target == "" || result.serverName == "" || result.certFile == "" || result.keyFile == "" || result.caFile == "" {
		return config{}, fmt.Errorf("worker gRPC target, expected server name, certificate, key and CA file are required")
	}
	return result, nil
}

func newUUID() string {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		panic(err)
	}
	value[6] = (value[6] & 0x0f) | 0x40
	value[8] = (value[8] & 0x3f) | 0x80
	encoded := hex.EncodeToString(value[:])
	return encoded[:8] + "-" + encoded[8:12] + "-" + encoded[12:16] + "-" + encoded[16:20] + "-" + encoded[20:]
}
