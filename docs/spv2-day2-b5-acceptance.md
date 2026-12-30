# Submission Pipeline V2 — D2-B5 Acceptance

## 1. Scope and decision

D2-B5 toolchain security implementation:
PASS.

UTM security and runtime acceptance:
PASS.

Native AMD64 and distributed pipeline acceptance
remain mandatory at D2-E.

## 2. Source traceability

- Branch: backend-dev
- Implementation: e12d04ad97b71f0a97665f0df2b69a55110b2c64
- Tested production baseline: 61b3a2e02ca0e3f68752b1fc71d05add9a8a2c97
- Target platform: linux/amd64

Python runtime integration test was added in the
isolated UTM lab without changing production code.

Accepted test SHA-256:

c5f4f3a3460ebfe0988509d25d0892ea06a518a8b0cb88bc5e02a851f70e172b

## 3. Backend security acceptance

- TypeScript typecheck: PASS
- Backend build: PASS
- Security tests: 3 passed, 0 failed, 0 skipped
- Exact approved profile matching: PASS
- Unsupported language rejection: PASS
- Invalid or uppercase digest rejection: PASS
- Language profile resolution fail-closed: PASS

## 4. Worker security acceptance

- Pinned image digest validation: PASS
- Trusted toolchain registry checks: PASS
- ABI and architecture checks: PASS
- Language/profile cross-pair rejection: PASS
- BuildPlan identity preservation: PASS
- BuildPlan mutation rejection: PASS
- Tampered backend input rejection: PASS
- Host Agent source path validation: PASS
- MacBook full regression: PASS
- Linux full regression: PASS
- Linux Go Vet: PASS

## 5. Tested environment

- Ubuntu UTM ARM64
- Go 1.27.5
- Containerd 2.2.1
- Target containers: linux/amd64 via emulation
- Scratch filesystem: Btrfs

## 6. C++ runtime acceptance

Image:

docker.io/library/gcc@sha256:a689e29bc3adf4663ef9a141d23081252764d1319c63f591a027bd6fd676f4c1

- GCC 14 trusted build pipeline: PASS
- BuildRunner E2E: PASS
- Runtime: 2.59 seconds
- Artifact platform: linux/amd64
- Container/task cleanup: PASS

## 7. Python runtime acceptance

Image:

docker.io/library/python@sha256:c0f2c86bffc717a7b42cb53ff6022ff5f51f25f355ef496fca4b06b316e78fcd

- Python version profile: 3.12
- Validation command: python3.12 -m py_compile main.py
- Artifact type: SOURCE
- Artifact path: main.py

### Valid source

- Build acceptance: PASS
- Original source bytes preserved: PASS
- Artifact checksum: PASS
- Artifact metadata: PASS
- User program not executed during build: PASS

### Invalid source

- Syntax rejection: PASS
- CompilerRejected classification: PASS
- Artifact absence: PASS
- Process termination evidence: PASS
- Container removal: PASS

Total Python integration test duration: 1.81 seconds.

## 8. Linux resource audit

- Remaining containers: 0
- Remaining tasks: 0
- Btrfs qgroups: root 0/5 only
- Remaining Btrfs subvolumes: 0

The BuildRunner runtime tests do not enforce
scratch quota and do not replace full UDS,
Btrfs quota, or distributed acceptance.

## 9. Acceptance evidence locations

MacBook:

- /Users/nbao/spv2-d2b5-backend.ZwN1bO
- /Users/nbao/spv2-d2b5-worker.jn6dkj

Ubuntu UTM:

- /home/nb/spv2-d2b5-linux.bggVch
- /home/nb/spv2-d2b5-runtime.EVXALt
- /home/nb/spv2-d2b5-python.pzbUbx

Acceptance markers:

- D2_B5_1_BACKEND_SECURITY_ACCEPTANCE_PASS
- D2_B5_2_WORKER_SECURITY_ACCEPTANCE_PASS
- D2_B5_4_SOURCE_VERIFICATION_PASS
- D2_B5_4_LINUX_SECURITY_ACCEPTANCE_PASS
- D2_B5_5A_CPP_RUNTIME_ACCEPTANCE_PASS
- D2_B5_5B_PYTHON_RUNTIME_ACCEPTANCE_PASS

## 10. Remaining verification

- Native AMD64 full runtime integration.
- Native CPU quota, isolation and PID verification.
- Deployment target platform consistency.
- Backend database integration regression on
  D2-B5 or a subsequent applicable baseline.
- Full distributed submission pipeline acceptance.

Backend still recognizes approved ARM64 profiles.
The official SPV2 deployment target remains AMD64.

## 11. Conclusion

D2-B5 implementation and UTM acceptance pass.

Both approved language strategies have real
containerd BuildRunner acceptance evidence.

Final Day 2 acceptance remains pending.
