package main

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
)

type localSlotState string

const (
	slotStateReady       localSlotState = "READY"
	slotStateReserved    localSlotState = "RESERVED"
	slotStateBusy        localSlotState = "BUSY"
	slotStateUploading   localSlotState = "UPLOADING"
	slotStateSettling    localSlotState = "SETTLING"
	slotStateResetting   localSlotState = "RESETTING"
	slotStateQuarantined localSlotState = "QUARANTINED"
)

var allLocalSlotStates = []localSlotState{
	slotStateReady,
	slotStateReserved,
	slotStateBusy,
	slotStateUploading,
	slotStateSettling,
	slotStateResetting,
	slotStateQuarantined,
}

var (
	errSlotQuarantined = errors.New("local build slot quarantined")
	errSlotBusy        = errors.New("local build slot unavailable")
)

type slotTransitionKey struct {
	from localSlotState
	to   localSlotState
}

var allowedLocalSlotTransitions = map[localSlotState]map[localSlotState]bool{
	slotStateReady: {
		slotStateReserved: true,
	},
	slotStateReserved: {
		slotStateBusy:      true,
		slotStateResetting: true,
	},
	slotStateBusy: {
		slotStateUploading: true,
		slotStateSettling:  true,
		slotStateResetting: true,
	},
	slotStateUploading: {
		slotStateSettling:  true,
		slotStateResetting: true,
	},
	slotStateSettling: {
		slotStateResetting: true,
	},
	slotStateResetting: {
		slotStateReady:       true,
		slotStateQuarantined: true,
	},
}

type localSlotTracker struct {
	mu               sync.RWMutex
	slotID           int
	state            localSlotState
	quarantineReason string
	transitions      map[slotTransitionKey]uint64
	quarantinedTotal uint64
	resetFailTotal   uint64
	logf             func(format string, args ...any)
}

func newLocalSlotTracker(slotID int, logf func(format string, args ...any)) *localSlotTracker {
	t := &localSlotTracker{
		slotID:      slotID,
		state:       slotStateReady,
		transitions: make(map[slotTransitionKey]uint64),
		logf:        logf,
	}
	if t.logf != nil {
		t.logf("build-worker: slot_state slotId=%d state=%s reason=WORKER_INIT", t.slotID, t.state)
	}
	return t
}

func sanitizeSlotField(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return "none"
	}
	return strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z',
			r >= 'A' && r <= 'Z',
			r >= '0' && r <= '9',
			r == '-', r == '_', r == '.', r == ':':
			return r
		default:
			return '_'
		}
	}, v)
}

func (t *localSlotTracker) State() localSlotState {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.state
}

func (t *localSlotTracker) Healthy() bool {
	return t.State() != slotStateQuarantined
}

func (t *localSlotTracker) CanAccept() bool {
	return t.State() == slotStateReady
}

func (t *localSlotTracker) ActiveSlots() uint32 {
	if t.State() == slotStateReady {
		return 0
	}
	return 1
}

func (t *localSlotTracker) Reserve(attemptID string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.state == slotStateQuarantined {
		return fmt.Errorf("%w: %s", errSlotQuarantined, sanitizeSlotField(t.quarantineReason))
	}
	if t.state != slotStateReady {
		return fmt.Errorf("%w: current=%s", errSlotBusy, t.state)
	}
	t.transitionLocked(slotStateReserved, "ATTEMPT_START", attemptID)
	return nil
}

func (t *localSlotTracker) EnterBusy(attemptID string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.transitionLocked(slotStateBusy, "BUILD_RUN", attemptID)
}

func (t *localSlotTracker) EnterUploading(attemptID string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.transitionLocked(slotStateUploading, "ARTIFACT_UPLOAD", attemptID)
}

func (t *localSlotTracker) EnterSettling(attemptID string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.transitionLocked(slotStateSettling, "REPORT_RESULT", attemptID)
}

func (t *localSlotTracker) EnterResetting(reason, attemptID string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.state == slotStateReady || t.state == slotStateQuarantined || t.state == slotStateResetting {
		return
	}
	t.transitionLocked(slotStateResetting, reason, attemptID)
}

func (t *localSlotTracker) FinishReset(reason, attemptID string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.state == slotStateReady || t.state == slotStateQuarantined {
		return
	}
	if t.state != slotStateResetting {
		t.transitionLocked(slotStateResetting, reason, attemptID)
	}
	t.transitionLocked(slotStateReady, reason, attemptID)
}

func (t *localSlotTracker) Quarantine(reason, attemptID string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.resetFailTotal++
	if t.state == slotStateQuarantined {
		return
	}
	if t.state != slotStateResetting {
		t.transitionLocked(slotStateResetting, reason, attemptID)
	}
	t.quarantineReason = sanitizeSlotField(reason)
	t.quarantinedTotal++
	t.transitionLocked(slotStateQuarantined, reason, attemptID)
}

func (t *localSlotTracker) transitionLocked(to localSlotState, reason, attemptID string) {
	from := t.state
	if from == to {
		return
	}
	if !allowedLocalSlotTransitions[from][to] {
		if t.logf != nil {
			t.logf("build-worker: slot_transition_rejected slotId=%d from=%s to=%s reason=%s attemptId=%s",
				t.slotID, from, to, sanitizeSlotField(reason), sanitizeSlotField(attemptID))
		}
		return
	}
	t.state = to
	t.transitions[slotTransitionKey{from: from, to: to}]++
	if t.logf != nil {
		t.logf("build-worker: slot_transition slotId=%d from=%s to=%s reason=%s attemptId=%s",
			t.slotID, from, to, sanitizeSlotField(reason), sanitizeSlotField(attemptID))
	}
}

func (t *localSlotTracker) WritePrometheusMetrics(w io.Writer) {
	t.mu.RLock()
	defer t.mu.RUnlock()

	fmt.Fprintln(w, "# HELP build_worker_slot_state Current local build slot lifecycle state (1 = active state).")
	fmt.Fprintln(w, "# TYPE build_worker_slot_state gauge")
	for _, st := range allLocalSlotStates {
		val := 0
		if t.state == st {
			val = 1
		}
		fmt.Fprintf(w, "build_worker_slot_state{slot_id=\"%d\",state=\"%s\"} %d\n", t.slotID, st, val)
	}

	fmt.Fprintln(w, "# HELP build_worker_slot_transitions_total Total local build slot state transitions.")
	fmt.Fprintln(w, "# TYPE build_worker_slot_transitions_total counter")
	for _, from := range allLocalSlotStates {
		for _, to := range allLocalSlotStates {
			if count := t.transitions[slotTransitionKey{from: from, to: to}]; count > 0 {
				fmt.Fprintf(w, "build_worker_slot_transitions_total{slot_id=\"%d\",from=\"%s\",to=\"%s\"} %d\n", t.slotID, from, to, count)
			}
		}
	}

	fmt.Fprintln(w, "# HELP build_worker_slot_quarantined_total Total times the local build slot entered QUARANTINED.")
	fmt.Fprintln(w, "# TYPE build_worker_slot_quarantined_total counter")
	fmt.Fprintf(w, "build_worker_slot_quarantined_total{slot_id=\"%d\"} %d\n", t.slotID, t.quarantinedTotal)

	fmt.Fprintln(w, "# HELP build_worker_slot_reset_failures_total Total local build slot cleanup/reset failures.")
	fmt.Fprintln(w, "# TYPE build_worker_slot_reset_failures_total counter")
	fmt.Fprintf(w, "build_worker_slot_reset_failures_total{slot_id=\"%d\"} %d\n", t.slotID, t.resetFailTotal)
}

func (t *localSlotTracker) metricsHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		t.WritePrometheusMetrics(w)
	})
}
