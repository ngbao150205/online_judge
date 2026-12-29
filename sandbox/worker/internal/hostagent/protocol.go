package hostagent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"mime"
	"net/http"
	"path"
	"regexp"
	"strconv"
	"strings"
)

const (
	ProtocolVersion              = 1
	RunBuildInputContractVersion = 2
	MaxRequestBytes              = 64 << 10
	MaxImmutableConfigBytes      = 16 << 10
	protocolPath                 = "/v1"
)

var supportedOperations = map[string]struct{}{
	"AcquireWorkspace": {}, "InspectWorkspace": {}, "ReleaseWorkspace": {},
	"BeginWorkspaceUse": {}, "EndWorkspaceUse": {}, "InspectBuild": {},
	"ResumeBuild": {}, "GetBuildResult": {}, "AcknowledgeBuildResult": {},
	"RunBuild": {}, "CancelBuild": {},
}

var policyKeyPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
var languagePattern = regexp.MustCompile(`^[a-z][a-z0-9+.-]{0,31}$`)
var sha256HexPattern = regexp.MustCompile(`(?i)^[0-9a-f]{64}$`)
var leaseTokenPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]+\.[A-Za-z0-9_-]{43}$`)

var operationFields = map[string]map[string]struct{}{
	"AcquireWorkspace":       fieldSet("executionId", "buildJobId", "buildAttemptId", "generation", "workerBootId", "lease", "quotaPolicy", "requestedLimitBytes", "toolchainPolicy"),
	"InspectWorkspace":       fieldSet("executionId", "buildAttemptId", "generation", "workspaceId"),
	"ReleaseWorkspace":       fieldSet("executionId", "buildAttemptId", "generation", "workspaceId", "releaseReason"),
	"BeginWorkspaceUse":      fieldSet("executionId", "buildAttemptId", "generation", "workspaceId", "purpose"),
	"EndWorkspaceUse":        fieldSet("executionId", "buildAttemptId", "generation", "workspaceId", "workspaceUseLeaseId"),
	"InspectBuild":           fieldSet("executionId", "buildAttemptId", "generation", "workspaceId", "runId"),
	"ResumeBuild":            fieldSet("executionId", "buildAttemptId", "generation", "workspaceId", "runId", "afterSequence"),
	"GetBuildResult":         fieldSet("executionId", "buildAttemptId", "generation", "workspaceId", "runId"),
	"AcknowledgeBuildResult": fieldSet("executionId", "buildAttemptId", "generation", "workspaceId", "runId", "resultDigest", "artifactDisposition"),
	"RunBuild":               fieldSet("executionId", "buildJobId", "buildAttemptId", "generation", "workerBootId", "workspaceId", "lease", "buildInputVersion", "language", "immutableConfig", "toolchainProfile", "resourcePolicyId", "sourceRelativePath", "sourceSHA256", "deadline"),
	"CancelBuild":            fieldSet("executionId", "buildAttemptId", "generation", "workspaceId", "runId", "cancellationId", "reason"),
}

var requiredOperationFields = map[string][]string{
	"AcquireWorkspace":       {"workerBootId", "lease", "quotaPolicy", "requestedLimitBytes", "toolchainPolicy"},
	"InspectWorkspace":       {"workspaceId"},
	"ReleaseWorkspace":       {"workspaceId", "releaseReason"},
	"BeginWorkspaceUse":      {"workspaceId", "purpose"},
	"EndWorkspaceUse":        {"workspaceId", "workspaceUseLeaseId"},
	"InspectBuild":           {"workspaceId", "runId"},
	"ResumeBuild":            {"workspaceId", "runId", "afterSequence"},
	"GetBuildResult":         {"workspaceId", "runId"},
	"AcknowledgeBuildResult": {"workspaceId", "runId", "resultDigest", "artifactDisposition"},
	"RunBuild":               {"buildJobId", "workerBootId", "workspaceId", "lease", "buildInputVersion", "language", "immutableConfig", "toolchainProfile", "resourcePolicyId", "sourceRelativePath", "sourceSHA256", "deadline"},
	"CancelBuild":            {"workspaceId", "runId", "cancellationId", "reason"},
}

type RequestEnvelope struct {
	APIVersion int
	RequestID  string
	Operation  string
	WorkerID   string
}

// OperationHandler receives a context detached from HTTP disconnect/timeout.
// It must enforce the operation deadline from the validated request and must
// not interpret transport loss as a cancellation command.
type OperationHandler func(context.Context, AuthenticatedPeer, RequestEnvelope, []byte) (OperationResult, error)

// OperationResult can carry a JSON data value or a bounded/replayable NDJSON
// stream (used by ResumeBuild). Stream production and event bounds are owned
// by the later journal/operation implementation.
type OperationResult struct {
	Data        any
	StatusCode  int
	ContentType string
	Body        io.Reader
}

// NewProtocolHandler creates the single versioned HTTP/JSON endpoint. The
// dispatcher is invoked only after the accepted UDS connection has a kernel-
// authenticated peer and common envelope checks have succeeded.
func NewProtocolHandler(handlers map[string]OperationHandler) http.Handler {
	copyHandlers := make(map[string]OperationHandler, len(handlers))
	for operation, handler := range handlers {
		if _, supported := supportedOperations[operation]; supported && handler != nil {
			copyHandlers[operation] = handler
		}
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peer, ok := peerFromContext(r.Context())
		if !ok {
			writeProtocolError(w, http.StatusUnauthorized, "UNAUTHORIZED_PEER", "")
			return
		}
		if r.Method != http.MethodPost || r.URL.Path != protocolPath || r.URL.RawQuery != "" {
			writeProtocolError(w, http.StatusNotFound, "NOT_FOUND", "")
			return
		}
		if !isJSONContentType(r.Header.Get("Content-Type")) {
			writeProtocolError(w, http.StatusUnsupportedMediaType, "INVALID_CONTENT_TYPE", "")
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxRequestBytes))
		if err != nil {
			var maxBytesError *http.MaxBytesError
			if errors.As(err, &maxBytesError) {
				writeProtocolError(w, http.StatusRequestEntityTooLarge, "REQUEST_TOO_LARGE", "")
			} else {
				writeProtocolError(w, http.StatusBadRequest, "INVALID_REQUEST", "")
			}
			return
		}
		envelope, err := decodeEnvelope(body)
		if err != nil {
			code := "INVALID_REQUEST"
			status := http.StatusBadRequest
			if err == ErrProtocolVersion {
				code = "UNSUPPORTED_API_VERSION"
				status = http.StatusBadRequest
			}
			writeProtocolError(w, status, code, "")
			return
		}
		if envelope.WorkerID != "" && envelope.WorkerID != peer.WorkerID() {
			writeProtocolError(w, http.StatusForbidden, "OWNERSHIP_MISMATCH", envelope.RequestID)
			return
		}
		if err := validateEnvelopeFields(body, envelope.Operation); err != nil {
			writeProtocolError(w, http.StatusBadRequest, "INVALID_REQUEST", envelope.RequestID)
			return
		}
		if err := validateCommonOperationFields(body, envelope.Operation); err != nil {
			writeProtocolError(w, http.StatusBadRequest, "INVALID_REQUEST", envelope.RequestID)
			return
		}
		handler, exists := copyHandlers[envelope.Operation]
		if !exists {
			writeProtocolError(w, http.StatusNotImplemented, "OPERATION_UNAVAILABLE", envelope.RequestID)
			return
		}
		operationContext := context.WithoutCancel(r.Context())
		result, err := handler(operationContext, peer, envelope, bytes.Clone(body))
		if err != nil {
			code, status := safeOperationError(err)
			log.Printf("host-agent op=%s requestId=%s code=%s status=%d err=%v", envelope.Operation, envelope.RequestID, code, status, err)
			writeProtocolError(w, status, code, envelope.RequestID)
			return
		}
		statusCode := result.StatusCode
		if statusCode == 0 {
			statusCode = http.StatusOK
		}
		if statusCode < 200 || statusCode > 299 {
			writeProtocolError(w, http.StatusInternalServerError, "INTERNAL_ERROR", envelope.RequestID)
			return
		}
		if result.Body != nil {
			if !isNDJSONContentType(result.ContentType) {
				writeProtocolError(w, http.StatusInternalServerError, "INTERNAL_ERROR", envelope.RequestID)
				return
			}
			w.Header().Set("Content-Type", "application/x-ndjson")
			w.WriteHeader(statusCode)
			_, _ = io.Copy(w, result.Body)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(statusCode)
		_ = json.NewEncoder(w).Encode(struct {
			APIVersion int    `json:"apiVersion"`
			RequestID  string `json:"requestId"`
			Data       any    `json:"data"`
		}{ProtocolVersion, envelope.RequestID, result.Data})
	})
}

func DecodeRequest[T any](body []byte) (T, error) {
	var request T
	if len(body) > MaxRequestBytes || !validJSONBytes(body) || hasDuplicateJSONKeys(body) != nil {
		return request, ErrProtocolRequest
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		return request, ErrProtocolRequest
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return request, ErrProtocolRequest
	}
	return request, nil
}

func decodeEnvelope(body []byte) (RequestEnvelope, error) {
	if len(body) == 0 || len(body) > MaxRequestBytes || !validJSONBytes(body) || hasDuplicateJSONKeys(body) != nil {
		return RequestEnvelope{}, ErrProtocolRequest
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil || fields == nil {
		return RequestEnvelope{}, ErrProtocolRequest
	}
	versionRaw, okVersion := fields["apiVersion"]
	requestRaw, okRequest := fields["requestId"]
	operationRaw, okOperation := fields["operation"]
	if !okVersion || !okRequest || !okOperation {
		return RequestEnvelope{}, ErrProtocolRequest
	}
	version, err := strconv.Atoi(string(versionRaw))
	if err != nil {
		return RequestEnvelope{}, ErrProtocolRequest
	}
	if version != ProtocolVersion {
		return RequestEnvelope{}, ErrProtocolVersion
	}
	var requestID, operation string
	if json.Unmarshal(requestRaw, &requestID) != nil || !uuidPattern.MatchString(requestID) ||
		json.Unmarshal(operationRaw, &operation) != nil {
		return RequestEnvelope{}, ErrProtocolRequest
	}
	if _, ok := supportedOperations[operation]; !ok {
		return RequestEnvelope{}, ErrProtocolRequest
	}
	var workerID string
	if raw, exists := fields["workerId"]; !exists || json.Unmarshal(raw, &workerID) != nil || !workerIDPattern.MatchString(workerID) {
		return RequestEnvelope{}, ErrProtocolRequest
	}
	return RequestEnvelope{APIVersion: version, RequestID: requestID, Operation: operation, WorkerID: workerID}, nil
}

func fieldSet(names ...string) map[string]struct{} {
	fields := make(map[string]struct{}, len(names))
	for _, name := range names {
		fields[name] = struct{}{}
	}
	return fields
}

func validateEnvelopeFields(body []byte, operation string) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil || fields == nil {
		return ErrProtocolRequest
	}
	allowed := fieldSet("apiVersion", "requestId", "operation", "workerId")
	for name := range operationFields[operation] {
		allowed[name] = struct{}{}
	}
	for name := range fields {
		if _, ok := allowed[name]; !ok {
			return ErrProtocolRequest
		}
	}
	return nil
}

func validateCommonOperationFields(body []byte, operation string) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil {
		return ErrProtocolRequest
	}
	for _, required := range []string{"executionId", "buildAttemptId", "generation"} {
		if _, ok := fields[required]; !ok {
			return ErrProtocolRequest
		}
	}
	for _, required := range requiredOperationFields[operation] {
		if _, ok := fields[required]; !ok {
			return ErrProtocolRequest
		}
	}
	if operation == "RunBuild" {
		var inputVersion int
		if json.Unmarshal(fields["buildInputVersion"], &inputVersion) != nil || inputVersion != RunBuildInputContractVersion {
			return ErrProtocolRequest
		}
		var language string
		if json.Unmarshal(fields["language"], &language) != nil || !languagePattern.MatchString(language) {
			return ErrProtocolRequest
		}
		rawImmutableConfig := fields["immutableConfig"]
		immutableConfig := bytes.TrimSpace(rawImmutableConfig)
		if len(rawImmutableConfig) == 0 || len(rawImmutableConfig) > MaxImmutableConfigBytes ||
			len(immutableConfig) == 0 || immutableConfig[0] != '{' || !json.Valid(immutableConfig) {
			return ErrProtocolRequest
		}
	}
	for _, idField := range []string{"executionId", "buildJobId", "buildAttemptId", "workerBootId", "workspaceId", "runId", "workspaceUseLeaseId", "cancellationId"} {
		if raw, exists := fields[idField]; exists {
			var value string
			if json.Unmarshal(raw, &value) != nil || !uuidPattern.MatchString(value) {
				return ErrProtocolRequest
			}
		}
	}
	var generation string
	if json.Unmarshal(fields["generation"], &generation) != nil || !isInt64Decimal(generation) || generation == "0" {
		return ErrProtocolRequest
	}
	switch operation {
	case "AcquireWorkspace", "RunBuild":
		var bootID string
		if json.Unmarshal(fields["workerBootId"], &bootID) != nil || !uuidPattern.MatchString(bootID) {
			return ErrProtocolRequest
		}
	}
	if raw, exists := fields["lease"]; exists {
		var lease map[string]json.RawMessage
		if json.Unmarshal(raw, &lease) != nil || lease == nil || len(lease) != 2 {
			return ErrProtocolRequest
		}
		for key := range lease {
			if key != "leaseId" && key != "leaseToken" {
				return ErrProtocolRequest
			}
		}
		var leaseID, token string
		if json.Unmarshal(lease["leaseId"], &leaseID) != nil || !uuidPattern.MatchString(leaseID) ||
			json.Unmarshal(lease["leaseToken"], &token) != nil || len(token) > 256 || !leaseTokenPattern.MatchString(token) {
			return ErrProtocolRequest
		}
	}
	for _, numericField := range []string{"requestedLimitBytes", "afterSequence"} {
		if raw, exists := fields[numericField]; exists {
			var value string
			if json.Unmarshal(raw, &value) != nil || !isInt64Decimal(value) || (numericField == "requestedLimitBytes" && value == "0") {
				return ErrProtocolRequest
			}
		}
	}
	for _, keyField := range []string{"quotaPolicy", "toolchainPolicy", "toolchainProfile", "resourcePolicyId", "artifactDisposition", "releaseReason", "purpose", "reason"} {
		if raw, exists := fields[keyField]; exists {
			var value string
			if json.Unmarshal(raw, &value) != nil || !policyKeyPattern.MatchString(value) {
				return ErrProtocolRequest
			}
		}
	}
	if err := validateOperationEnum(fields, "releaseReason", "BUILD_COMPLETE", "BUILD_FAILED", "CANCELLED", "RECOVERY"); err != nil {
		return err
	}
	if err := validateOperationEnum(fields, "purpose", "SOURCE_STAGING", "ARTIFACT_STAGING", "INSPECTION"); err != nil {
		return err
	}
	if err := validateOperationEnum(fields, "artifactDisposition", "STAGED", "NOT_REQUIRED", "STAGING_FAILED"); err != nil {
		return err
	}
	if err := validateOperationEnum(fields, "reason", "USER_STOP", "PARENT_DEADLINE", "WORKER_ABORT", "RECOVERY"); err != nil {
		return err
	}
	if raw, exists := fields["deadline"]; exists {
		var value string
		if json.Unmarshal(raw, &value) != nil || value == "" || len(value) > 128 || strings.ContainsAny(value, "\r\n\x00") {
			return ErrProtocolRequest
		}
	}
	if raw, exists := fields["sourceRelativePath"]; exists {
		var value string
		if json.Unmarshal(raw, &value) != nil || !validRelativeSourcePath(value) {
			return ErrProtocolRequest
		}
	}
	for _, digestField := range []string{"sourceSHA256", "resultDigest"} {
		if raw, exists := fields[digestField]; exists {
			var value string
			if json.Unmarshal(raw, &value) != nil || !sha256HexPattern.MatchString(value) {
				return ErrProtocolRequest
			}
		}
	}
	return nil
}

func validateOperationEnum(fields map[string]json.RawMessage, key string, allowed ...string) error {
	raw, exists := fields[key]
	if !exists {
		return nil
	}
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return ErrProtocolRequest
	}
	for _, candidate := range allowed {
		if value == candidate {
			return nil
		}
	}
	return ErrProtocolRequest
}

func isUnsignedDecimal(value string) bool {
	if value == "" || len(value) > 20 {
		return false
	}
	for _, digit := range value {
		if digit < '0' || digit > '9' {
			return false
		}
	}
	return true
}

func isInt64Decimal(value string) bool {
	if !isUnsignedDecimal(value) {
		return false
	}
	parsed, err := strconv.ParseUint(value, 10, 63)
	return err == nil && parsed <= uint64(^uint64(0)>>1)
}

func validRelativeSourcePath(value string) bool {
	if value == "" || len(value) > 512 || strings.ContainsAny(value, "\\\x00\r\n") || strings.HasPrefix(value, "/") || path.Clean(value) != value {
		return false
	}
	for _, segment := range strings.Split(value, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return false
		}
	}
	return true
}

func isJSONContentType(value string) bool {
	mediaType, parameters, err := mime.ParseMediaType(value)
	if err != nil || mediaType != "application/json" {
		return false
	}
	for key, parameter := range parameters {
		if key != "charset" || !strings.EqualFold(parameter, "utf-8") {
			return false
		}
	}
	return true
}

func isNDJSONContentType(value string) bool {
	mediaType, parameters, err := mime.ParseMediaType(value)
	if err != nil || mediaType != "application/x-ndjson" {
		return false
	}
	for key, parameter := range parameters {
		if key != "charset" || !strings.EqualFold(parameter, "utf-8") {
			return false
		}
	}
	return true
}

func safeOperationError(err error) (string, int) {
	switch {
	case errors.Is(err, ErrUnauthorizedPeer):
		return "UNAUTHORIZED_PEER", http.StatusForbidden
	case errors.Is(err, ErrProtocolVersion):
		return "UNSUPPORTED_API_VERSION", http.StatusBadRequest
	case errors.Is(err, ErrInvalidIdentity):
		return "INVALID_IDENTITY", http.StatusBadRequest
	case errors.Is(err, ErrProtocolRequest):
		return "INVALID_REQUEST", http.StatusBadRequest
	case errors.Is(err, ErrHandlerUnavailable):
		return "OPERATION_UNAVAILABLE", http.StatusServiceUnavailable
	default:
		return "INTERNAL_ERROR", http.StatusInternalServerError
	}
}

func writeProtocolError(w http.ResponseWriter, status int, code, requestID string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(struct {
		APIVersion int    `json:"apiVersion"`
		RequestID  string `json:"requestId,omitempty"`
		Code       string `json:"code"`
	}{ProtocolVersion, requestID, code})
}

func ValidateWorkerBootID(value string) error {
	if !uuidPattern.MatchString(value) {
		return ErrInvalidIdentity
	}
	return nil
}
