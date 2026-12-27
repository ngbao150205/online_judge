package main

import (
	"context"
	"fmt"
	"time"

	workerv1 "kltn-worker/gen/judge/worker/v1"
)

type leaseRenewalRejectedError struct {
	disposition        workerv1.ClaimDisposition
	seq                uint64
	leaseUntilUnixMs   int64
	fencingGeneration  uint64
	expectedGeneration uint64
}

func (e *leaseRenewalRejectedError) Error() string {
	return fmt.Sprintf(
		"renew build lease rejected: disposition=%s seq=%d leaseUntilUnixMs=%d fencingGeneration=%d expectedGeneration=%d",
		e.disposition.String(),
		e.seq,
		e.leaseUntilUnixMs,
		e.fencingGeneration,
		e.expectedGeneration,
	)
}

type renewResult struct {
	seq uint64
	err error
}

func validateLeaseResponse(resp *workerv1.LeaseResponse, seq, expectedGeneration uint64) error {
	if resp == nil {
		return &leaseRenewalRejectedError{
			disposition:        workerv1.ClaimDisposition_CLAIM_UNSPECIFIED,
			seq:                seq,
			expectedGeneration: expectedGeneration,
		}
	}
	if resp.GetDisposition() != workerv1.ClaimDisposition_CLAIMED ||
		resp.GetLeaseUntilUnixMs() <= 0 ||
		resp.GetFencingGeneration() != expectedGeneration {
		return &leaseRenewalRejectedError{
			disposition:        resp.GetDisposition(),
			seq:                seq,
			leaseUntilUnixMs:   resp.GetLeaseUntilUnixMs(),
			fencingGeneration:  resp.GetFencingGeneration(),
			expectedGeneration: expectedGeneration,
		}
	}
	return nil
}

func runLeaseRenewLoop(
	renewCtx context.Context,
	renewInterval time.Duration,
	connection *workerv1.ConnectionMetadata,
	ref *workerv1.AttemptRef,
	attemptID string,
	leaseID string,
	leaseToken string,
	expectedGeneration uint64,
	renewFn func(context.Context, *workerv1.RenewLeaseRequest) (*workerv1.LeaseResponse, error),
	cancelWork context.CancelCauseFunc,
) renewResult {
	ticker := time.NewTicker(renewInterval)
	defer ticker.Stop()
	var seq uint64
	for {
		select {
		case <-renewCtx.Done():
			return renewResult{seq: seq}
		case <-ticker.C:
			seq++
			resp, renewErr := renewFn(renewCtx, &workerv1.RenewLeaseRequest{
				Connection:      connection,
				Attempt:         ref,
				RequestId:       fmt.Sprintf("bw-renew-%s-%d", attemptID, seq),
				LeaseId:         leaseID,
				LeaseToken:      leaseToken,
				RenewalSequence: seq,
			})
			if renewErr != nil {
				if renewCtx.Err() != nil {
					return renewResult{seq: seq - 1}
				}
				cause := fmt.Errorf("renew build lease: %w", renewErr)
				cancelWork(cause)
				return renewResult{seq: seq - 1, err: cause}
			}
			if valErr := validateLeaseResponse(resp, seq, expectedGeneration); valErr != nil {
				if renewCtx.Err() != nil {
					return renewResult{seq: seq - 1}
				}
				cancelWork(valErr)
				return renewResult{seq: seq - 1, err: valErr}
			}
		}
	}
}
