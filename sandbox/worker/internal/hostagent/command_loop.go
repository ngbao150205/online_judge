package hostagent

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

const (
	CommandTypeCancelBuild = "CANCEL_BUILD"
	defaultPollLimit       = 10
	defaultPollInterval    = 2 * time.Second
)

// CommandClient abstracts BackendControlClient command endpoints for polling, ack, and settlement reporting.
type CommandClient interface {
	PollCommands(ctx context.Context, request CommandsPollRequest) (CommandsPollResponse, error)
	AckCommand(ctx context.Context, commandID string, request CommandAckRequest) (CommandAckResponse, error)
	ReportCommandSettlement(ctx context.Context, commandID string, request CommandSettlementReportRequest) (CommandSettlementReportResponse, error)
}

// SettlementEvidence holds the verified local cleanup evidence produced after executing CANCEL_BUILD.
type SettlementEvidence struct {
	DigestHex               string
	Reference               string
	ResourceCleanupVerified bool
}

// CancelBuildHandler stops/fences the local build attempt, cleans resources, and returns settlement evidence.
type CancelBuildHandler func(ctx context.Context, cmd HostAgentCommand) (SettlementEvidence, error)

// CommandLoopConfig configures the Host Agent CANCEL_BUILD command loop.
type CommandLoopConfig struct {
	Client        CommandClient
	FencingEpoch  string
	InitialCursor string
	PollLimit     int
	PollInterval  time.Duration
	Handler       CancelBuildHandler
	Journal       *Journal
}

// CommandLoop polls CANCEL_BUILD commands from the Backend, acknowledges them, invokes the local handler,
// reports settlement evidence, and advances the cursor only after each command completes safely.
type CommandLoop struct {
	client       CommandClient
	fencingEpoch string
	pollLimit    int
	pollInterval time.Duration
	handler      CancelBuildHandler
	journal      *Journal

	mu     sync.RWMutex
	cursor string
}

func NewCommandLoop(cfg CommandLoopConfig) (*CommandLoop, error) {
	if cfg.Client == nil {
		return nil, errors.New("command loop client is required")
	}
	if cfg.Handler == nil {
		return nil, errors.New("command loop handler is required")
	}
	epoch := strings.TrimSpace(cfg.FencingEpoch)
	if !canonicalPositiveDecimal(epoch) {
		return nil, fmt.Errorf("invalid fencingEpoch: %q", cfg.FencingEpoch)
	}
	cursor := strings.TrimSpace(cfg.InitialCursor)
	if cursor == "" {
		cursor = "0"
	}
	if !canonicalNonNegativeDecimal(cursor) {
		return nil, fmt.Errorf("invalid initial cursor: %q", cfg.InitialCursor)
	}
	limit := cfg.PollLimit
	if limit <= 0 {
		limit = defaultPollLimit
	}
	interval := cfg.PollInterval
	if interval <= 0 {
		interval = defaultPollInterval
	}
	return &CommandLoop{
		client:       cfg.Client,
		fencingEpoch: epoch,
		pollLimit:    limit,
		pollInterval: interval,
		handler:      cfg.Handler,
		journal:      cfg.Journal,
		cursor:       cursor,
	}, nil
}

func (l *CommandLoop) Cursor() string {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.cursor
}

func (l *CommandLoop) advanceCursor(ctx context.Context, next string) error {
	next = strings.TrimSpace(next)
	if !canonicalNonNegativeDecimal(next) {
		return nil
	}
	if l.journal != nil {
		if _, err := l.journal.AdvanceCommandCursor(ctx, next); err != nil {
			return fmt.Errorf("advance journal command cursor: %w", err)
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if compareCanonicalDecimal(next, l.cursor) > 0 {
		l.cursor = next
	}
	return nil
}

func commandToJournal(cmd HostAgentCommand, state string, ev SettlementEvidence, lastErr string) JournalCommand {
	return JournalCommand{
		CommandID:               cmd.CommandID,
		CommandCursor:           cmd.CommandCursor,
		CommandType:             cmd.CommandType,
		ExecutionID:             cmd.ExecutionID,
		BuildJobID:              cmd.BuildJobID,
		BuildAttemptID:          cmd.BuildAttemptID,
		Generation:              cmd.Generation,
		GrantID:                 cmd.GrantID,
		CancellationID:          cmd.CancellationID,
		State:                   state,
		EvidenceDigestHex:       ev.DigestHex,
		EvidenceReference:       ev.Reference,
		ResourceCleanupVerified: ev.ResourceCleanupVerified,
		LastError:               lastErr,
	}
}

// RunOnce executes a single poll -> ack -> handle -> settlement-report cycle.
// It fails closed: if any command fails, the cursor is not advanced past that command.
func (l *CommandLoop) RunOnce(ctx context.Context) (int, error) {
	after := l.Cursor()
	resp, err := l.client.PollCommands(ctx, CommandsPollRequest{
		FencingEpoch: l.fencingEpoch,
		AfterCursor:  after,
		Limit:        l.pollLimit,
	})
	if err != nil {
		return 0, fmt.Errorf("poll commands: %w", err)
	}

	var (
		processed int
		firstErr  error
	)
	for _, cmd := range resp.Commands {
		if cmd.CommandType != CommandTypeCancelBuild {
			if firstErr == nil {
				firstErr = fmt.Errorf("unsupported command type %q for command %s", cmd.CommandType, cmd.CommandID)
			}
			continue
		}

		var (
			existingCmd JournalCommand
			hasExisting bool
		)
		if l.journal != nil {
			jc, err := l.journal.GetCommand(ctx, cmd.CommandID)
			if err == nil {
				existingCmd = jc
				hasExisting = true
			} else if !errors.Is(err, ErrJournalNotFound) {
				if firstErr == nil {
					firstErr = fmt.Errorf("read command journal %s: %w", cmd.CommandID, err)
				}
				continue
			}
		}

		if hasExisting && existingCmd.State == CommandStateSettlementReported {
			processed++
			if firstErr == nil && canonicalNonNegativeDecimal(cmd.CommandCursor) {
				if err := l.advanceCursor(ctx, cmd.CommandCursor); err != nil {
					firstErr = err
				}
			}
			continue
		}

		var evidence SettlementEvidence
		if hasExisting && existingCmd.State == CommandStateExecutionDone {
			evidence = SettlementEvidence{
				DigestHex:               existingCmd.EvidenceDigestHex,
				Reference:               existingCmd.EvidenceReference,
				ResourceCleanupVerified: existingCmd.ResourceCleanupVerified,
			}
		} else {
			if l.journal != nil && !hasExisting {
				if err := l.journal.RecordCommand(ctx, commandToJournal(cmd, CommandStateReceived, SettlementEvidence{}, "")); err != nil {
					if firstErr == nil {
						firstErr = fmt.Errorf("journal RECEIVED %s: %w", cmd.CommandID, err)
					}
					continue
				}
			}
			if !hasExisting || commandStateRank(existingCmd.State) < commandStateRank(CommandStateAcknowledged) {
				if _, err := l.client.AckCommand(ctx, cmd.CommandID, CommandAckRequest{
					FencingEpoch: l.fencingEpoch,
				}); err != nil {
					wrapped := fmt.Errorf("ack command %s: %w", cmd.CommandID, err)
					if isFatalBackendControlError(wrapped) {
						return processed, wrapped
					}
					if firstErr == nil {
						firstErr = wrapped
					}
					continue
				}
				if l.journal != nil {
					if err := l.journal.RecordCommand(ctx, commandToJournal(cmd, CommandStateAcknowledged, SettlementEvidence{}, "")); err != nil {
						if firstErr == nil {
							firstErr = fmt.Errorf("journal ACKNOWLEDGED %s: %w", cmd.CommandID, err)
						}
						continue
					}
				}
			}

			var err error
			evidence, err = l.handler(ctx, cmd)
			if err != nil {
				if firstErr == nil {
					firstErr = fmt.Errorf("handle CANCEL_BUILD %s: %w", cmd.CommandID, err)
				}
				continue
			}
			evidence.DigestHex = strings.TrimSpace(evidence.DigestHex)
			evidence.Reference = strings.TrimSpace(evidence.Reference)
			if evidence.DigestHex == "" || evidence.Reference == "" {
				if firstErr == nil {
					firstErr = fmt.Errorf("empty settlement evidence for command %s", cmd.CommandID)
				}
				continue
			}
			if l.journal != nil {
				if err := l.journal.RecordCommand(ctx, commandToJournal(cmd, CommandStateExecutionDone, evidence, "")); err != nil {
					if firstErr == nil {
						firstErr = fmt.Errorf("journal EXECUTION_DONE %s: %w", cmd.CommandID, err)
					}
					continue
				}
			}
		}

		if _, err := l.client.ReportCommandSettlement(ctx, cmd.CommandID, CommandSettlementReportRequest{
			FencingEpoch:      l.fencingEpoch,
			EvidenceDigestHex: evidence.DigestHex,
			EvidenceReference: evidence.Reference,
		}); err != nil {
			wrapped := fmt.Errorf("report settlement for command %s: %w", cmd.CommandID, err)
			if l.journal != nil {
				_ = l.journal.RecordCommand(ctx, commandToJournal(cmd, CommandStateExecutionDone, evidence, err.Error()))
			}
			if isFatalBackendControlError(wrapped) {
				return processed, wrapped
			}
			if firstErr == nil {
				firstErr = wrapped
			}
			continue
		}

		if l.journal != nil {
			if err := l.journal.RecordCommand(ctx, commandToJournal(cmd, CommandStateSettlementReported, evidence, "")); err != nil {
				if firstErr == nil {
					firstErr = fmt.Errorf("journal SETTLEMENT_REPORTED %s: %w", cmd.CommandID, err)
				}
				continue
			}
		}

		processed++
		if firstErr == nil && canonicalNonNegativeDecimal(cmd.CommandCursor) {
			if err := l.advanceCursor(ctx, cmd.CommandCursor); err != nil {
				firstErr = err
			}
		}
	}

	if firstErr == nil && resp.NextCursor != "" && canonicalNonNegativeDecimal(resp.NextCursor) {
		if err := l.advanceCursor(ctx, resp.NextCursor); err != nil {
			firstErr = err
		}
	}
	return processed, firstErr
}

// Run polls continuously until ctx is cancelled. Transient cycle errors are returned to onError if provided.
func (l *CommandLoop) Run(ctx context.Context, onError func(error)) error {
	if _, err := l.RunOnce(ctx); err != nil && ctx.Err() == nil && onError != nil {
		onError(err)
	}
	ticker := time.NewTicker(l.pollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if _, err := l.RunOnce(ctx); err != nil && ctx.Err() == nil && onError != nil {
				onError(err)
			}
		}
	}
}
