package build

import (
	"context"
	"errors"
	"io"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

type ProcessOutput struct {
	Stdout          []byte
	Stderr          []byte
	StdoutTruncated bool
	StderrTruncated bool
	BytesDropped    uint64
}

type ProcessSpec struct {
	// Path and Args must come from trusted toolchain/sandbox configuration.
	// User source and user-controlled values must never be interpolated here.
	Path             string
	Args             []string
	Dir              string
	Env              []string
	Timeout          time.Duration
	OutputLimitBytes uint64
}

type ProcessSupervisorOptions struct {
	MaxOutputBytes          uint64
	TerminationGrace        time.Duration
	TerminationObserveLimit time.Duration
	PollInterval            time.Duration
}

type ProcessSupervisor struct {
	options     ProcessSupervisorOptions
	signalGroup func(int, syscall.Signal) error
	groupGone   func(int, time.Duration, time.Duration) bool
}

func NewProcessSupervisor(options ProcessSupervisorOptions) (*ProcessSupervisor, error) {
	if options.MaxOutputBytes == 0 || options.TerminationGrace <= 0 || options.TerminationObserveLimit <= 0 || options.PollInterval <= 0 {
		return nil, errors.New("invalid process supervisor options")
	}
	return &ProcessSupervisor{options: options, signalGroup: signalProcessGroup, groupGone: waitForProcessGroupGone}, nil
}

type processCapture struct {
	mu              sync.Mutex
	limit           uint64
	used            uint64
	dropped         uint64
	stdout          []byte
	stderr          []byte
	stdoutTruncated bool
	stderrTruncated bool
}

type captureWriter struct {
	capture *processCapture
	stdout  bool
}

func (w captureWriter) Write(p []byte) (int, error) {
	c := w.capture
	c.mu.Lock()
	defer c.mu.Unlock()
	remaining := c.limit - c.used
	kept := uint64(len(p))
	if kept > remaining {
		kept = remaining
	}
	if kept > 0 {
		if w.stdout {
			c.stdout = append(c.stdout, p[:int(kept)]...)
		} else {
			c.stderr = append(c.stderr, p[:int(kept)]...)
		}
		c.used += kept
	}
	dropped := uint64(len(p)) - kept
	if dropped > 0 {
		c.dropped += dropped
		if w.stdout {
			c.stdoutTruncated = true
		} else {
			c.stderrTruncated = true
		}
	}
	// Always report the whole write as consumed so os/exec continues draining
	// the pipe after the capture budget is exhausted.
	return len(p), nil
}

func (c *processCapture) snapshot() ProcessOutput {
	c.mu.Lock()
	defer c.mu.Unlock()
	return ProcessOutput{
		Stdout: append([]byte(nil), c.stdout...), Stderr: append([]byte(nil), c.stderr...),
		StdoutTruncated: c.stdoutTruncated, StderrTruncated: c.stderrTruncated, BytesDropped: c.dropped,
	}
}

// Run starts one trusted executable in a new process group. The environment
// is explicit and never inherited from the worker host. On timeout/cancel or
// normal leader exit, remaining group members are killed and checked before
// TerminationObserved is set. This is process supervision only; it does not
// provide the container isolation required for user source.
func (s *ProcessSupervisor) Run(parent context.Context, spec ProcessSpec) (TerminationEvidence, ProcessOutput) {
	evidence := TerminationEvidence{Reason: TerminationNotStarted}
	if spec.Path == "" || spec.Timeout <= 0 || spec.OutputLimitBytes == 0 || spec.OutputLimitBytes > s.options.MaxOutputBytes {
		evidence.SpawnFailureCode = "PROCESS_SPEC_INVALID"
		return evidence, ProcessOutput{}
	}
	if err := parent.Err(); err != nil {
		evidence.Reason = cancellationReason(parent)
		return evidence, ProcessOutput{}
	}
	ctx, cancel := context.WithTimeoutCause(parent, spec.Timeout, ErrBuildTimeout)
	defer cancel()

	cmd := exec.Command(spec.Path, spec.Args...)
	cmd.Dir = spec.Dir
	cmd.Env = append([]string{}, spec.Env...) // never inherit worker credentials
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	capture := &processCapture{limit: spec.OutputLimitBytes}
	cmd.Stdout = captureWriter{capture: capture, stdout: true}
	cmd.Stderr = captureWriter{capture: capture}

	startedAt := time.Now()
	if err := cmd.Start(); err != nil {
		evidence.SpawnFailureCode = "PROCESS_SPAWN_FAILED"
		return evidence, capture.snapshot()
	}
	evidence.ProcessStarted = true
	pid := cmd.Process.Pid
	waitDone := make(chan error, 1)
	go func() { waitDone <- cmd.Wait() }()

	var waitErr error
	select {
	case waitErr = <-waitDone:
		evidence.Reason = TerminationNormalExit
	case <-ctx.Done():
		evidence.Reason = cancellationReason(ctx)
		_ = s.signalGroup(pid, syscall.SIGTERM)
		select {
		case waitErr = <-waitDone:
		case <-time.After(s.options.TerminationGrace):
		}
		if cmd.ProcessState == nil {
			if err := s.signalGroup(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
				evidence.CleanupFailureCode = "PROCESS_GROUP_KILL_FAILED"
			}
			select {
			case waitErr = <-waitDone:
			case <-time.After(s.options.TerminationObserveLimit):
				if evidence.CleanupFailureCode == "" {
					evidence.CleanupFailureCode = "PROCESS_EXIT_NOT_OBSERVED"
				}
				evidence.DurationNanos = time.Since(startedAt).Nanoseconds()
				output := capture.snapshot()
				evidence.StdoutTruncated, evidence.StderrTruncated = output.StdoutTruncated, output.StderrTruncated
				evidence.CapturedBytes = uint64(len(output.Stdout) + len(output.Stderr))
				return evidence, output
			}
		}
	}
	evidence.DurationNanos = time.Since(startedAt).Nanoseconds()
	evidence.ProcessExited = cmd.ProcessState != nil
	if state := cmd.ProcessState; state != nil {
		if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			evidence.Signal = status.Signal().String()
		} else {
			code := state.ExitCode()
			evidence.ExitCode = &code
		}
	}
	if waitErr != nil {
		var exitErr *exec.ExitError
		if !errors.As(waitErr, &exitErr) {
			evidence.WaitFailureCode = "PROCESS_WAIT_FAILED"
		}
	}

	// Even a normally exited compiler may have left descendants. Kill anything
	// still in the attempt's group, then verify the group has disappeared.
	if err := s.signalGroup(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) && evidence.CleanupFailureCode == "" {
		evidence.CleanupFailureCode = "PROCESS_GROUP_KILL_FAILED"
	}
	evidence.ProcessGroupGone = s.groupGone(pid, s.options.TerminationObserveLimit, s.options.PollInterval)
	if !evidence.ProcessGroupGone && evidence.CleanupFailureCode == "" {
		evidence.CleanupFailureCode = "PROCESS_GROUP_REMAINS"
	}
	evidence.TerminationObserved = evidence.ProcessExited && evidence.ProcessGroupGone && evidence.CleanupFailureCode == ""
	output := capture.snapshot()
	outputBytes := uint64(len(output.Stdout) + len(output.Stderr))
	evidence.StdoutTruncated, evidence.StderrTruncated = output.StdoutTruncated, output.StderrTruncated
	evidence.CapturedBytes = outputBytes
	return evidence, output
}

func signalProcessGroup(pid int, signal syscall.Signal) error {
	return syscall.Kill(-pid, signal)
}

func waitForProcessGroupGone(pid int, timeout, interval time.Duration) bool {
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		err := syscall.Kill(-pid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return true
		}
		if err != nil && !errors.Is(err, syscall.EPERM) {
			return false
		}
		select {
		case <-deadline.C:
			return false
		case <-ticker.C:
		}
	}
}

var _ io.Writer = captureWriter{}
