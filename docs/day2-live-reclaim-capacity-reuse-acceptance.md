# Day 2 — Live Reclaim and Capacity Reuse Acceptance Report

## 1. Acceptance identity

- Date: 2026-12-29
- Branch: backend-dev
- Source baseline: e51ba1aa1461edc977d52403a3d6a944fd6e692d
- Production implementation: a400702243317a2af681b08477687c8e93aaac5b
- PostgreSQL integration checkpoint: 9e72dae45f0fcce6585d91e308435ea30228599c
- Autonomous reclaim integration checkpoint: e51ba1aa1461edc977d52403a3d6a944fd6e692d
- Scope: D2-1E no-grant distributed live reclaim and capacity reuse
- Result: PASS (scoped acceptance)

## 2. Runtime environment

- macOS backend host: 192.168.64.1
- Ubuntu UTM host: 192.168.64.3
- Architecture: aarch64
- Kernel: 6.8.0-155-generic
- containerd: 2.2.1
- btrfs-progs: 6.6.3
- Worker profile: linux-arm64-cpp-gcc14
- Worker identity: build-worker-01
- Worker capacity: one build slot
- Host identity: build-host-01
- Host Agent epoch: 25
- Backend dispatcher: enabled
- Build outbox publisher: enabled
- PostgreSQL, ElasticMQ and MinIO: live lab services

## 3. Regression evidence

- TypeScript typecheck: PASS
- Backend build: PASS
- Reclaim unit tests: 8 PASS
- Parent cancellation unit tests: 5 PASS
- Parent lifecycle unit tests: 6 PASS
- Existing PostgreSQL integration foundation: PASS
- PostgreSQL reclaim integration: 11 subtests PASS
- Extended autonomous reclaim integration: 12 subtests PASS
- Disposable PostgreSQL acceptance containers cleaned up

## 4. Build A — fault injection

- Execution: 0e107307-6c56-401c-99a6-ca3ceec188f5
- Build job: aeb23581-f93f-4181-af66-250ea09c9ed7
- Attempt: ede81310-618d-4dd0-aa83-ff51ac53196f
- Generation: 1
- Retry budget: 0
- Worker boot: 65cf9654-7903-47d6-abda-9fc264658025
- Reservation: a32d90d2-d454-4546-9dc0-9c41c27fdf35
- Fault binary exit code: 86
- Host Launch Grant count: 0
- Workspace Authorization count: 0

The test-only worker crashed immediately after successful
ClaimBuildAttempt, before workspace authorization and host grant issuance.

The claim populated launchGrantedAt. This did not represent an
actual HostLaunchGrant record.

The fault binary was built in an isolated source copy.
Production source and deployed production binaries were not modified.

## 5. Autonomous reclaim evidence

All timestamps are UTC.

| Event | Timestamp |
|---|---|
| Reservation claimed | 2026-12-29 08:09:08.216 |
| Lease expired | 2026-12-29 08:10:08.228 |
| Attempt fenced | 2026-12-29 08:10:09.080 |
| Settlement evidence observed | 2026-12-29 08:10:09.091 |
| Reservation released | 2026-12-29 08:10:09.097 |

- Fence delay after lease expiration: 852 ms
- Reservation release delay after expiration: 869 ms
- Final parent status: SYSTEM_ERROR
- Final build job status: FAILED
- Failure code: BUILD_LEASE_EXPIRED_NO_GRANT
- Final attempt settlement: SETTLED
- Final artifact lifecycle: FAILED
- Selected artifact: none
- Reservation status: RELEASED
- Host commands generated for Build A: 0

Settlement evidence:

    reclaim:no-grant:ede81310-618d-4dd0-aa83-ff51ac53196f:g1

Evidence flags:

- noLaunchVerified: false
- fencingVerified: true
- terminationVerified: true
- resourceCleanupVerified: true

Lease expiration occurred naturally. No manual lease adjustment,
settlement insertion, or reservation release was performed.

## 6. Distributed capacity reuse

- Execution B: 9545d522-1925-4212-9461-781304fda181
- Build job B: 17337587-aaaf-4fbc-9bc1-e3921f6252dd
- Attempt B: face1f7e-5692-4ab4-9552-7d7fcfda1472
- Worker boot: 732f09de-f9e9-4df3-a255-5d7b87ef52a3
- Worker connection epoch: 42
- Reservation B: ed424c4b-21bf-43bb-a6da-93bcc6d7d46d

The original production worker restarted with a new boot identity.

The redelivered Build A message was deleted with reason CLAIM_GATE_CLOSED.

Build B successfully claimed capacity on the same one-slot worker.

- Build B reservation claimed: 2026-12-29 08:13:34.276 UTC
- Build B reservation released: 2026-12-29 08:13:35.118 UTC
- Claim-to-release duration: 842 ms
- Build job: SUCCEEDED
- Attempt: SETTLED
- Parent execution: DISPATCHING
- Workspace authorization: AUTHORIZED
- Host permit version: JHLP/2
- Host Launch Grant: SETTLED
- Reservation: RELEASED
- Cleanup evidence: btrfs:0_268:removed
- Selected artifact: 5d07df28-984f-41c2-83a2-fde719797e7b
- Artifact lifecycle: READY

Database acceptance marker:

    DISTRIBUTED_CAPACITY_REUSE_VERIFIED

## 7. Object storage acceptance

- Build A object count: 0
- Build B artifact.bin: downloaded successfully
- Build B manifest.json: downloaded successfully
- Manifest JSON: valid
- Artifact size: 70984 bytes
- Artifact format: ELF 64-bit ARM aarch64
- PostgreSQL SHA-256 and downloaded MinIO SHA-256: identical

SHA-256:

    3579e0fca49a048f2893131c0adb668b0cacb24128a9e870ca44d08ac81d6cfe

## 8. Final queue and Linux resource acceptance

- Main queue visible messages: 0
- Main queue in-flight messages: 0
- Main queue delayed messages: 0
- DLQ visible messages: 0
- DLQ in-flight messages: 0
- DLQ delayed messages: 0
- Live build reservations: 0
- containerd containers: 0
- containerd tasks: 0
- Btrfs subvolumes: 0
- Btrfs workspace contents: empty
- Btrfs qgroups: baseline 0/5 only
- Btrfs inconsistent: 0
- Btrfs disk usage: 1%
- Host Agent: active
- Host Agent restarts: 0
- Original Worker: active at final audit

Production host-agent SHA-256:

    77b2047e7c8528962ccbd4fd8adbcd8cb7a75f1be57aa165f4c15a7149955465

Production build-worker SHA-256:

    3273ba021236611211851dd627ade2504b69395524038588f2235403b7ba738f

Test-only fault worker SHA-256:

    a6e4bfac943cbfb2a10789ea75016605087c07f02c498808b92628809f79b4a2

## 9. Local evidence locations

macOS:

- ~/day2-postgres-acceptance.DPB6vo
- ~/day2-reclaim-acceptance.ytztat
- ~/day2-live-reclaim.TgR0TU
- ~/day2-build-a.9K2lKK
- ~/day2-distributed-reclaim.p17u6d
- ~/day2-build-b.EProt0
- ~/day2-artifact-verified.Ur8Goz

Ubuntu UTM:

- ~/day2-fault-run.5mSg0o/fault-worker.log
- ~/day2-normal-worker.vffwX4/build-worker.log

## 10. Limitations and outstanding work

- Acceptance covers the specific crash-after-claim,
  before-workspace-authorization and before-host-grant scenario.
- Six legacy ACKNOWLEDGED CANCEL_BUILD commands reported
  JOURNAL_NOT_FOUND. Their recovery remains unresolved.
- Legacy settlement records were not modified or fabricated.
- Live retry-budget recovery and host-grant crash recovery
  require separate acceptance scenarios.
- Build B reached DISPATCHING. Full interactive execution
  completion was outside this acceptance scope.
- The queue checks are final observed snapshots, not exhaustive
  verification of every possible SQS or DLQ failure scenario.
- This report records operator-provided runtime evidence;
  it does not independently establish deployed backend binary provenance.

## 11. Conclusion

D2-1E Live Reclaim and Capacity Reuse: PASS within the tested scope.

The backend autonomously fenced and settled an expired no-grant
build attempt, released its reservation, rejected stale message
redelivery, and enabled a new build to reuse the same worker capacity.

The successful replacement build produced a verified ARM64 artifact,
with no remaining build reservations or leaked containerd/Btrfs resources.

This is not a declaration that every Day 2 scenario has passed.
