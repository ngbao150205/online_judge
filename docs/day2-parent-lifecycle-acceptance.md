# Day 2 — Parent Lifecycle and Fairness Acceptance

## 1. Scope and baseline

- Date: 2026-12-29.
- Branch: backend-dev.
- Base commit: ed2d95cd2e917395a0953d658a33e8532e3f1626.
- Environment: isolated disposable PostgreSQL on Docker Desktop ARM64.
- PostgreSQL image:
  sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1.
- No schema or migration changes.
- The existing distributed Live Stack was not redeployed by this acceptance.

## 2. Confirmed starvation defect

The original Parent Lifecycle candidate query repeatedly selected
the earliest waiting parents using a fixed LIMIT.

With batch limit 2:

- Parent A remained STOPPING with pending settlement.
- Parent B remained STOPPING with pending settlement.
- Parent C had settled runtime and was eligible for cancellation.
- Five reconciliation rounds repeatedly selected A and B.
- C was finalized only when a larger batch was used as a positive control.

Diagnostic result: FAIL_STARVATION_CONFIRMED.

Evidence:
- day2-lifecycle-fairness.cDe6Na.
- Run ID: 49ac00de1c2849159d7a7ad2c906467c.

## 3. Correctness fix

Parent Lifecycle reconciliation now supports keyset pagination using:

    (deadlineAt, createdAt, id)

The production dispatcher loop retains the returned cursor between
ticks and resets it at the end of a sweep.

The fix preserves:

- Existing batch limits.
- Parent -> BuildJob -> BuildAttempt locking order.
- Generation fencing.
- Settlement verification and reservation safety.
- Existing terminal state transitions.
- Idempotent finalization and official evaluation semantics.

The cursor is per dispatcher process and not persisted.
Backend restart begins a new sweep.

## 4. Acceptance results

| Suite | Tests | Passed | Failed | Skipped |
|---|---:|---:|---:|---:|
| Existing unit regressions | 19 | 19 | 0 | 0 |
| PostgreSQL Build Reclaim | 13 | 13 | 0 | 0 |
| PostgreSQL Stop/Cancellation | 15 | 15 | 0 | 0 |
| PostgreSQL Parent Lifecycle Fairness | 2 | 2 | 0 | 0 |
| PostgreSQL Parent Lifecycle Terminal | 6 | 6 | 0 | 0 |
| Total | 55 | 55 | 0 | 0 |

Counts use Node TAP accounting, including integration parent tests.

TypeScript typecheck and backend build passed.

## 5. Business acceptance matrix

| Requirement | Result | Evidence scope |
|---|---|---|
| LC-01 BUILDING -> DISPATCHING | PASS | PostgreSQL upstream result fixture |
| LC-02 COMPILE_ERROR -> COMPLETED | PASS | PostgreSQL upstream result fixture |
| LC-03 USER_STOP -> CANCELLED | PASS | PostgreSQL Stop/Cancellation |
| LC-04 PARENT_DEADLINE -> EXPIRED | PASS | Natural deadline on short-lived test parent |
| LC-05 UNRESOLVED -> INTERRUPTED | PASS | Recovery-exhausted logical closure fixture |
| LC-06 SYSTEM_FAILURE -> SYSTEM_ERROR | PASS | Production no-grant reclaim after test-only expiry injection |
| LC-07 Block unsettled finalization | PASS | PostgreSQL pending settlement checks |
| LC-08 Concurrent and replay finalization | PASS | Concurrent reconciliation and replay |
| LC-09 Official Evaluation exactly once | PASS | One evaluation, two projection intents, one notification |
| LC-10 Bounded batch fairness | PASS | Sequential cursor and production dispatcher loop |

## 6. Regression safety

Reclaim and Stop/Cancellation integration suites were rerun after
the fairness fix. All tests passed.

Outstanding host grants in fairness fixtures remained CANCEL_REQUESTED;
their reservations remained CLAIMED, and no physical settlement
evidence was invented for those blockers.

The terminal acceptance suite uses explicitly synthetic upstream
build outcomes and test-only no-launch evidence for unclaimed fixtures
with no host grants, authorization, or reservations.

These fixtures validate lifecycle persistence and are not evidence
of real compiler execution, artifact storage, or physical host cleanup.

All disposable acceptance containers were removed.

## 7. Initial fairness acceptance failure

The first strict acceptance failed before the cursor assertions because
a ready fixture still had PENDING settlement.

The test was hardened to wait for actual cancellation ACK with a
bounded timeout and to assert consumer results and durable event state.

The production fix was unchanged. The retest passed, with all events
acknowledged during the first consumer invocation.

The exact cause of the initial failure was not conclusively established.

## 8. Evidence directories

Under the repository owner's home directory:

- day2-fairness-fixed.j47Xk0
  - typecheck.log
  - build.log
  - regression.tap
  - fairness.tap (initial failed acceptance)
- day2-fairness-retry.nV3UnJ
  - fairness.tap
  - Run ID: d239180370e94bb1ac2caaf040d60f40
- day2-cross-regression.bEatTO
  - day2-reclaim.tap
  - Run ID: 4e5b6b435a9140acbff49ace1758c1cb
  - day2-cancellation.tap
  - Run ID: 846afbc9ebd34fbfa8f1c5d58e1e17ae
- day2-lifecycle-terminal.SiMwwX
  - terminal.tap
  - Run ID: 74be93cbd5af46f3923797ec2661d236

## 9. Limitations and remaining work

- The cursor is in memory, not a durable distributed scan checkpoint.
- Fairness under continuous overload, repeated restarts, or all possible
  multi-instance schedules is not established by these tests.
- Official evaluation and projection intent persistence are verified;
  complete asynchronous business projection is not verified here.
- Physical cancellation of newly launched containers using the complete
  Day 2 Stop endpoint path is outside this isolated acceptance scope.
- Legacy acknowledged commands with missing host journal evidence remain
  a separate reconciliation issue. No manual settlement is authorized.
- The new fairness fix has not been deployed to the distributed Live
  Stack used in the earlier Reclaim/capacity-reuse acceptance.

## 10. Conclusion

D2-2C PostgreSQL Parent Lifecycle acceptance: PASS within stated scope.

The reproduced bounded-batch starvation defect is corrected and
regression-tested against the production dispatcher loop.

This checkpoint does not independently establish full Day 2
distributed lifecycle acceptance or production readiness.
