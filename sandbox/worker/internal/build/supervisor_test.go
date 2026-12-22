package build

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestSupervisorHelperProcess(t *testing.T) {
	if os.Getenv("BUILD_SUPERVISOR_HELPER") != "1" {
		return
	}
	switch os.Getenv("BUILD_SUPERVISOR_MODE") {
	case "success":
		_, _ = io.WriteString(os.Stdout, "trusted test stdout\n")
		_, _ = io.WriteString(os.Stderr, "trusted test stderr\n")
		os.Exit(0)
	case "nonzero":
		os.Exit(7)
	case "sleep", "child-wait":
		for {
			time.Sleep(time.Second)
		}
	case "flood":
		write := func(w io.Writer, token string) {
			chunk := strings.Repeat(token, 4096)
			for i := 0; i < 512; i++ {
				if _, err := io.WriteString(w, chunk); err != nil {
					return
				}
			}
		}
		done := make(chan struct{}, 2)
		go func() { write(os.Stdout, "o"); done <- struct{}{} }()
		go func() { write(os.Stderr, "e"); done <- struct{}{} }()
		<-done
		<-done
		os.Exit(0)
	case "spawn-child":
		child := exec.Command(os.Args[0], "-test.run=^TestSupervisorHelperProcess$")
		child.Env = []string{"BUILD_SUPERVISOR_HELPER=1", "BUILD_SUPERVISOR_MODE=child-wait"}
		if err := child.Start(); err != nil {
			os.Exit(70)
		}
		_, _ = fmt.Fprintf(os.Stdout, "child=%d\n", child.Process.Pid)
		_ = child.Wait()
		os.Exit(0)
	default:
		os.Exit(64)
	}
}

func newTestSupervisor(t *testing.T, outputLimit uint64) *ProcessSupervisor {
	t.Helper()
	supervisor, err := NewProcessSupervisor(ProcessSupervisorOptions{
		MaxOutputBytes: outputLimit, TerminationGrace: 75 * time.Millisecond,
		TerminationObserveLimit: 700 * time.Millisecond, PollInterval: 10 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	return supervisor
}

func testProcessSpec(t *testing.T, mode string) ProcessSpec {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return ProcessSpec{
		Path: executable, Args: []string{"-test.run=^TestSupervisorHelperProcess$"},
		Env:     []string{"BUILD_SUPERVISOR_HELPER=1", "BUILD_SUPERVISOR_MODE=" + mode},
		Timeout: 3 * time.Second, OutputLimitBytes: 4096,
	}
}

func TestProcessSupervisorSuccessfulExecutionAndSeparateStreams(t *testing.T) {
	evidence, output := newTestSupervisor(t, 4096).Run(context.Background(), testProcessSpec(t, "success"))
	if !evidence.ProcessStarted || !evidence.ProcessExited || !evidence.ProcessGroupGone || !evidence.TerminationObserved {
		t.Fatalf("termination was not verified: %+v", evidence)
	}
	if evidence.ExitCode == nil || *evidence.ExitCode != 0 || evidence.Signal != "" || evidence.Reason != TerminationNormalExit {
		t.Fatalf("unexpected process status: %+v", evidence)
	}
	if string(output.Stdout) != "trusted test stdout\n" || string(output.Stderr) != "trusted test stderr\n" {
		t.Fatalf("streams not captured independently: %+v", output)
	}
}

func TestProcessSupervisorNonZeroExitAndSignalEvidence(t *testing.T) {
	evidence, _ := newTestSupervisor(t, 4096).Run(context.Background(), testProcessSpec(t, "nonzero"))
	if !evidence.TerminationObserved || evidence.ExitCode == nil || *evidence.ExitCode != 7 || evidence.WaitFailureCode != "" {
		t.Fatalf("nonzero exit should be observed, not treated as wait failure: %+v", evidence)
	}
}

func TestProcessSupervisorBuildTimeoutKillsProcessGroup(t *testing.T) {
	spec := testProcessSpec(t, "sleep")
	spec.Timeout = 120 * time.Millisecond
	evidence, _ := newTestSupervisor(t, 4096).Run(context.Background(), spec)
	if evidence.Reason != TerminationBuildTimeout || !evidence.ProcessExited || !evidence.ProcessGroupGone || !evidence.TerminationObserved {
		t.Fatalf("timeout termination not verified: %+v", evidence)
	}
	if evidence.Signal == "" {
		t.Fatalf("expected observed signal termination: %+v", evidence)
	}
}

func TestProcessSupervisorCancellationKillsProcess(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	timer := time.AfterFunc(80*time.Millisecond, cancel)
	defer timer.Stop()
	spec := testProcessSpec(t, "sleep")
	evidence, _ := newTestSupervisor(t, 4096).Run(ctx, spec)
	if evidence.Reason != TerminationCancelled || !evidence.TerminationObserved {
		t.Fatalf("cancel was not confirmed: %+v", evidence)
	}
}

func TestProcessSupervisorSpawnFailure(t *testing.T) {
	spec := testProcessSpec(t, "success")
	spec.Path = "/definitely/missing/build-helper"
	evidence, _ := newTestSupervisor(t, 4096).Run(context.Background(), spec)
	if evidence.ProcessStarted || evidence.TerminationObserved || evidence.SpawnFailureCode != "PROCESS_SPAWN_FAILED" {
		t.Fatalf("spawn failure evidence invalid: %+v", evidence)
	}
}

func TestProcessSupervisorRejectsInvalidSpec(t *testing.T) {
	spec := testProcessSpec(t, "success")
	spec.OutputLimitBytes = 4097
	evidence, _ := newTestSupervisor(t, 4096).Run(context.Background(), spec)
	if evidence.ProcessStarted || evidence.SpawnFailureCode != "PROCESS_SPEC_INVALID" {
		t.Fatalf("oversized output cap was not rejected before launch: %+v", evidence)
	}
}

func TestProcessSupervisorConcurrentLargeOutputIsBoundedAndDrained(t *testing.T) {
	spec := testProcessSpec(t, "flood")
	spec.OutputLimitBytes = 1024
	spec.Timeout = 4 * time.Second
	evidence, output := newTestSupervisor(t, 1024).Run(context.Background(), spec)
	if !evidence.TerminationObserved || len(output.Stdout)+len(output.Stderr) > 1024 || output.BytesDropped == 0 {
		t.Fatalf("bounded concurrent capture failed: evidence=%+v stdout=%d stderr=%d output=%+v", evidence, len(output.Stdout), len(output.Stderr), output)
	}
	if !output.StdoutTruncated && !output.StderrTruncated {
		t.Fatalf("truncation metadata missing: %+v", output)
	}
}

func TestProcessSupervisorTerminatesDescendantProcessGroup(t *testing.T) {
	spec := testProcessSpec(t, "spawn-child")
	spec.Timeout = 150 * time.Millisecond
	evidence, output := newTestSupervisor(t, 4096).Run(context.Background(), spec)
	if !strings.Contains(string(output.Stdout), "child=") {
		t.Fatalf("helper did not create child process: %q", output.Stdout)
	}
	if !evidence.ProcessGroupGone || !evidence.TerminationObserved {
		t.Fatalf("process group still running after timeout: %+v", evidence)
	}
}

func TestProcessSupervisorReportsCleanupVerificationFailure(t *testing.T) {
	supervisor := newTestSupervisor(t, 4096)
	supervisor.groupGone = func(int, time.Duration, time.Duration) bool { return false }
	evidence, _ := supervisor.Run(context.Background(), testProcessSpec(t, "success"))
	if evidence.TerminationObserved || evidence.CleanupFailureCode != "PROCESS_GROUP_REMAINS" {
		t.Fatalf("unverified cleanup was treated as settled: %+v", evidence)
	}
}
