package main

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	workerv1 "kltn-worker/gen/judge/worker/v1"
)

func TestValidateLeaseResponse(t *testing.T) {
	cases := []struct {
		name      string
		resp      *workerv1.LeaseResponse
		wantError bool
	}{
		{
			name: "valid claimed",
			resp: &workerv1.LeaseResponse{
				Disposition:       workerv1.ClaimDisposition_CLAIMED,
				LeaseUntilUnixMs:  1_800_000_000_000,
				FencingGeneration: 2,
			},
			wantError: false,
		},
		{name: "nil response", resp: nil, wantError: true},
		{
			name: "stale disposition",
			resp: &workerv1.LeaseResponse{
				Disposition:       workerv1.ClaimDisposition_STALE,
				LeaseUntilUnixMs:  0,
				FencingGeneration: 2,
			},
			wantError: true,
		},
		{
			name: "conflict disposition",
			resp: &workerv1.LeaseResponse{
				Disposition:       workerv1.ClaimDisposition_CONFLICT,
				LeaseUntilUnixMs:  0,
				FencingGeneration: 2,
			},
			wantError: true,
		},
		{
			name: "gate closed disposition",
			resp: &workerv1.LeaseResponse{
				Disposition:       workerv1.ClaimDisposition_GATE_CLOSED,
				LeaseUntilUnixMs:  1_800_000_000_000,
				FencingGeneration: 2,
			},
			wantError: true,
		},
		{
			name: "unspecified disposition",
			resp: &workerv1.LeaseResponse{
				Disposition:       workerv1.ClaimDisposition_CLAIM_UNSPECIFIED,
				LeaseUntilUnixMs:  1_800_000_000_000,
				FencingGeneration: 2,
			},
			wantError: true,
		},
		{
			name: "zero leaseUntilUnixMs",
			resp: &workerv1.LeaseResponse{
				Disposition:       workerv1.ClaimDisposition_CLAIMED,
				LeaseUntilUnixMs:  0,
				FencingGeneration: 2,
			},
			wantError: true,
		},
		{
			name: "generation mismatch",
			resp: &workerv1.LeaseResponse{
				Disposition:       workerv1.ClaimDisposition_CLAIMED,
				LeaseUntilUnixMs:  1_800_000_000_000,
				FencingGeneration: 3,
			},
			wantError: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateLeaseResponse(tc.resp, 1, 2)
			if tc.wantError {
				if err == nil {
					t.Fatalf("expected error, got nil")
				}
				var rej *leaseRenewalRejectedError
				if !errors.As(err, &rej) {
					t.Fatalf("expected *leaseRenewalRejectedError, got %T", err)
				}
			} else if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}
}

func TestRunLeaseRenewLoop(t *testing.T) {
	t.Run("cancels workCtx on STALE after one successful renewal", func(t *testing.T) {
		workCtx, cancelWork := context.WithCancelCause(context.Background())
		defer cancelWork(nil)
		renewCtx, cancelRenew := context.WithCancel(context.Background())
		defer cancelRenew()

		var calls atomic.Int32
		rr := runLeaseRenewLoop(
			renewCtx,
			5*time.Millisecond,
			&workerv1.ConnectionMetadata{},
			&workerv1.AttemptRef{},
			"attempt-1",
			"lease-1",
			"tok-1",
			1,
			func(_ context.Context, req *workerv1.RenewLeaseRequest) (*workerv1.LeaseResponse, error) {
				n := calls.Add(1)
				if req.GetRenewalSequence() != uint64(n) {
					t.Errorf("expected seq %d, got %d", n, req.GetRenewalSequence())
				}
				if n == 1 {
					return &workerv1.LeaseResponse{
						Disposition:       workerv1.ClaimDisposition_CLAIMED,
						LeaseUntilUnixMs:  1_800_000_000_000,
						FencingGeneration: 1,
					}, nil
				}
				return &workerv1.LeaseResponse{
					Disposition:       workerv1.ClaimDisposition_STALE,
					LeaseUntilUnixMs:  0,
					FencingGeneration: 1,
				}, nil
			},
			cancelWork,
		)

		if rr.seq != 1 {
			t.Fatalf("expected seq=1, got %d", rr.seq)
		}
		var rej *leaseRenewalRejectedError
		if !errors.As(rr.err, &rej) || rej.disposition != workerv1.ClaimDisposition_STALE {
			t.Fatalf("expected STALE rejection, got %v", rr.err)
		}
		if !errors.Is(context.Cause(workCtx), rr.err) {
			t.Fatalf("expected workCtx canceled with renew error, got %v", context.Cause(workCtx))
		}
	})

	t.Run("cancels workCtx on RPC error", func(t *testing.T) {
		workCtx, cancelWork := context.WithCancelCause(context.Background())
		defer cancelWork(nil)
		renewCtx, cancelRenew := context.WithCancel(context.Background())
		defer cancelRenew()

		sentinel := errors.New("rpc unavailable")
		rr := runLeaseRenewLoop(
			renewCtx,
			5*time.Millisecond,
			&workerv1.ConnectionMetadata{},
			&workerv1.AttemptRef{},
			"attempt-2",
			"lease-2",
			"tok-2",
			1,
			func(context.Context, *workerv1.RenewLeaseRequest) (*workerv1.LeaseResponse, error) {
				return nil, sentinel
			},
			cancelWork,
		)

		if rr.seq != 0 || !errors.Is(rr.err, sentinel) {
			t.Fatalf("unexpected renew result: seq=%d err=%v", rr.seq, rr.err)
		}
		if !errors.Is(context.Cause(workCtx), sentinel) {
			t.Fatalf("expected workCtx canceled with sentinel, got %v", context.Cause(workCtx))
		}
	})

	t.Run("ignores rejected response after renewCtx is canceled", func(t *testing.T) {
		workCtx, cancelWork := context.WithCancelCause(context.Background())
		defer cancelWork(nil)
		renewCtx, cancelRenew := context.WithCancel(context.Background())

		rr := runLeaseRenewLoop(
			renewCtx,
			5*time.Millisecond,
			&workerv1.ConnectionMetadata{},
			&workerv1.AttemptRef{},
			"attempt-3",
			"lease-3",
			"tok-3",
			1,
			func(context.Context, *workerv1.RenewLeaseRequest) (*workerv1.LeaseResponse, error) {
				cancelRenew()
				return &workerv1.LeaseResponse{
					Disposition:       workerv1.ClaimDisposition_CONFLICT,
					LeaseUntilUnixMs:  0,
					FencingGeneration: 1,
				}, nil
			},
			cancelWork,
		)

		if rr.err != nil || rr.seq != 0 {
			t.Fatalf("expected clean stop (seq=0, err=nil), got seq=%d err=%v", rr.seq, rr.err)
		}
		if context.Cause(workCtx) != nil {
			t.Fatalf("workCtx must not be canceled, got %v", context.Cause(workCtx))
		}
	})
}
