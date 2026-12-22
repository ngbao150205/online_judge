package build

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

type fakeSandbox struct {
	result SandboxResult
	calls  int
	input  Input
}

func (f *fakeSandbox) RunBuild(_ context.Context, input Input) SandboxResult {
	f.calls++
	f.input = input
	return f.result
}

func testBuildExecutor(t *testing.T, sandbox BuildSandbox) BuildExecutor {
	t.Helper()
	resources := ResourcePolicy{WallTimeLimitMs: 10000, MemoryLimitMiB: 1024, MemorySwapLimitMiB: 1024,
		CPUQuotaMilli: 1000, CPUTimeLimitMs: 10000, DiskLimitMiB: 128, PIDsLimit: 64,
		OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 16 << 20}
	hostMax := ResourcePolicy{WallTimeLimitMs: 30000, MemoryLimitMiB: 2048, MemorySwapLimitMiB: 2048,
		CPUQuotaMilli: 2000, CPUTimeLimitMs: 30000, DiskLimitMiB: 512, PIDsLimit: 256,
		OutputLimitBytes: 4 << 20, ArtifactLimitBytes: 64 << 20}
	digest := "sha256:" + strings.Repeat("0", 64) // test-only value; never deployed as an image digest.
	profiles := BuiltinToolchainProfiles("registry.example.test/judge/cpp@"+digest, digest,
		"registry.example.test/judge/python@"+digest, digest, resources)
	toolchains, err := NewToolchainRegistry(profiles, hostMax)
	if err != nil {
		t.Fatal(err)
	}
	strategies, err := NewDefaultStrategyRegistry()
	if err != nil {
		t.Fatal(err)
	}
	return BuildExecutor{Sandbox: sandbox, Toolchains: toolchains, Strategies: strategies}
}

func settledEvidence() TerminationEvidence {
	code := 0
	return TerminationEvidence{ProcessStarted: true, ProcessExited: true, ProcessGroupGone: true,
		TerminationObserved: true, ExitCode: &code, Reason: TerminationNormalExit}
}

func TestBuildExecutorSuccessfulRunPreservesAttemptIdentity(t *testing.T) {
	sandbox := &fakeSandbox{result: SandboxResult{Evidence: settledEvidence(), Output: ProcessOutput{Stdout: []byte("artifact preparation complete")}}}
	result := testBuildExecutor(t, sandbox).Execute(context.Background(), validBackendInput(t, "cpp"))
	if result.Disposition != DispositionSucceeded || result.FailureKind != "" {
		t.Fatalf("unexpected result: %+v", result)
	}
	if result.Attempt.BuildAttemptID != "30000000-0000-4000-8000-000000000003" || result.Attempt.Generation != 7 || result.Evidence.Attempt != result.Attempt {
		t.Fatalf("attempt identity lost: %+v", result)
	}
	if sandbox.calls != 1 {
		t.Fatalf("sandbox calls=%d", sandbox.calls)
	}
}

func TestBuildExecutorPreservesSpecificTimeoutCode(t *testing.T) {
	sandbox := &fakeSandbox{result: SandboxResult{Evidence: TerminationEvidence{Reason: TerminationBuildTimeout}, BuildTimeoutCode: "BUILD_CPU_TIME_LIMIT_EXCEEDED"}}
	result := testBuildExecutor(t, sandbox).Execute(context.Background(), validBackendInput(t, "cpp"))
	if result.FailureKind != FailureBuildTimeout || result.FailureCode != "BUILD_CPU_TIME_LIMIT_EXCEEDED" {
		t.Fatalf("specific timeout cause was lost: %+v", result)
	}
}

func TestBuildExecutorClassifiesApprovedOutcomes(t *testing.T) {
	tests := []struct {
		name            string
		response        SandboxResult
		wantDisposition BuildDisposition
		wantKind        FailureKind
	}{
		{name: "compiler rejection", response: SandboxResult{Evidence: settledEvidence(), CompilerRejected: true}, wantDisposition: DispositionFailed, wantKind: FailureCompileError},
		{name: "timeout", response: SandboxResult{Evidence: TerminationEvidence{ProcessStarted: true, Reason: TerminationBuildTimeout}}, wantDisposition: DispositionFailed, wantKind: FailureBuildTimeout},
		{name: "configuration", response: SandboxResult{ConfigurationErrorCode: "TOOLCHAIN_CONFIG_INVALID"}, wantDisposition: DispositionFailed, wantKind: FailureConfigurationError},
		{name: "infrastructure", response: SandboxResult{InfrastructureErrorCode: "DOCKER_EXEC_FAILED"}, wantDisposition: DispositionFailed, wantKind: FailureSystemError},
		{name: "unclassified nonzero exit", response: SandboxResult{Evidence: func() TerminationEvidence { e := settledEvidence(); code := 9; e.ExitCode = &code; return e }()}, wantDisposition: DispositionFailed, wantKind: FailureSystemError},
		{name: "unsettled process", response: SandboxResult{Evidence: TerminationEvidence{ProcessStarted: true, ProcessExited: true, Reason: TerminationNormalExit}}, wantDisposition: DispositionFailed, wantKind: FailureSystemError},
		{name: "wait failure", response: SandboxResult{Evidence: func() TerminationEvidence {
			e := settledEvidence()
			e.WaitFailureCode = "PROCESS_WAIT_FAILED"
			return e
		}()}, wantDisposition: DispositionFailed, wantKind: FailureSystemError},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			result := testBuildExecutor(t, &fakeSandbox{result: test.response}).Execute(context.Background(), validBackendInput(t, "cpp"))
			if result.Disposition != test.wantDisposition || result.FailureKind != test.wantKind {
				t.Fatalf("got disposition=%s failure=%s; want %s/%s", result.Disposition, result.FailureKind, test.wantDisposition, test.wantKind)
			}
		})
	}
}

func TestBuildExecutorDoesNotLaunchWhenInputOrSandboxIsInvalid(t *testing.T) {
	sandbox := &fakeSandbox{}
	raw := validBackendInput(t, "cpp")
	raw.ExpectedSHA256 = []byte("wrong")
	result := testBuildExecutor(t, sandbox).Execute(context.Background(), raw)
	if result.FailureKind != FailureSystemError || result.FailureCode != "BUILD_SOURCE_DIGEST_INVALID" || sandbox.calls != 0 {
		t.Fatalf("invalid source reached sandbox: result=%+v calls=%d", result, sandbox.calls)
	}

	result = (BuildExecutor{}).Execute(context.Background(), validBackendInput(t, "python"))
	if result.FailureKind != FailureConfigurationError || result.FailureCode != "BUILD_SANDBOX_UNAVAILABLE" || result.Evidence.ProcessStarted {
		t.Fatalf("missing sandbox was not rejected safely: %+v", result)
	}
}

func TestBuildExecutorCancellationHasNoBuildFailureClassification(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	sandbox := &fakeSandbox{}
	result := testBuildExecutor(t, sandbox).Execute(ctx, validBackendInput(t, "cpp"))
	if result.Disposition != DispositionCancelled || result.FailureKind != "" || sandbox.calls != 0 {
		t.Fatalf("cancellation became a Build failure: %+v", result)
	}
}

func TestBuildExecutorDoesNotStartAfterParentDeadline(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	var config ImmutableConfiguration
	if err := json.Unmarshal(raw.ImmutableConfig, &config); err != nil {
		t.Fatal(err)
	}
	config.DeadlineAt = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339Nano)
	raw.ImmutableConfig, _ = json.Marshal(config)
	sandbox := &fakeSandbox{}
	result := testBuildExecutor(t, sandbox).Execute(context.Background(), raw)
	if result.Disposition != DispositionCancelled || result.Evidence.Reason != TerminationParentDeadline || sandbox.calls != 0 {
		t.Fatalf("expired parent reached sandbox: result=%+v calls=%d", result, sandbox.calls)
	}
}

func TestBuildExecutorRejectsFutureLanguageUntilStrategyExists(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	var config ImmutableConfiguration
	if err := json.Unmarshal(raw.ImmutableConfig, &config); err != nil {
		t.Fatal(err)
	}
	config.Language = "java"
	config.TargetProfile = "linux-amd64-java17"
	config.Artifact.ABIProfile = "java-17-linux-amd64"
	raw.Language = "java"
	raw.ClaimedProfile = config.TargetProfile
	raw.ImmutableConfig, _ = json.Marshal(config)
	sandbox := &fakeSandbox{}
	result := testBuildExecutor(t, sandbox).Execute(context.Background(), raw)
	if result.FailureKind != FailureConfigurationError || result.FailureCode != "BUILD_STRATEGY_NOT_FOUND" || sandbox.calls != 0 {
		t.Fatalf("future language reached sandbox or failed transport validation: result=%+v calls=%d", result, sandbox.calls)
	}
}
