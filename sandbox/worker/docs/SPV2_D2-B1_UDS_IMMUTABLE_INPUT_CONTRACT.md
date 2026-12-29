# Submission Pipeline V2 — D2-B1 UDS Immutable Input Contract

## Scope

D2-B1 carries the Backend-fetched immutable build configuration across the
Build Worker → Host Agent UDS boundary. It does not wire BuildExecutor or change
Containerd runtime lifecycle; those remain D2-B2 and D2-B3.

## Versioning

- The shared UDS envelope remains `apiVersion: 1` for existing operations.
- `RunBuild` now requires `buildInputVersion: 2` because its request contract is
  not backward-compatible with the previous request shape.
- Worker and Host Agent must be upgraded together. An older Worker is rejected
  for `RunBuild`; other UDS operations are unchanged.

## Required RunBuild fields

In addition to the existing attempt, worker, workspace, lease, profile, policy,
source path, source digest, and deadline fields, `RunBuild` requires:

- `buildJobId`: the claimed BuildJob identity.
- `buildInputVersion`: exactly `2`.
- `language`: the language from the validated Backend BuildInput response.
- `immutableConfig`: the original immutable configuration JSON object, embedded
  as JSON (not a Base64 string).

Limits:

- Complete UDS request: 64 KiB.
- `immutableConfig`: 16 KiB.
- Source file: 64 KiB, matching `build.ValidateBuildInput`.

## Host-side validation sequence

1. Protocol layer validates required fields, UUIDs, language syntax, contract
   version, JSON object shape, duplicate JSON keys, and size limits.
2. Host Agent resolves the source only beneath its authoritative workspace
   path. It accepts only the language-specific filename (`main.cpp` or
   `main.py`) and uses the existing no-follow file open path.
3. Host Agent computes the source SHA-256 and calls
   `build.ValidateBuildInput` with the request's claim identity, language,
   profile, immutable JSON, and the source bytes.
4. The validator rejects unknown immutable-config fields, malformed/trailing
   JSON, claim/config mismatches, digest mismatches, invalid limits, and invalid
   toolchain/runtime digests.
5. Host Agent additionally requires `artifact.platform == "linux/amd64"` and
   requires the request deadline to represent the same instant as the immutable
   `deadlineAt`.
6. Only the validated `build.Input` is passed into the existing session flow.
   D2-B1 intentionally does not create a BuildPlan; D2-B2 will resolve the
   trusted strategy and toolchain registry.

## Security invariants

- Workspace paths are not accepted from the request; the session store supplies
  the authoritative local workspace path.
- The Worker cannot select a different source filename for the declared
  language.
- `ExecutionID`, `BuildJobID`, `BuildAttemptID`, and generation are compared
  against the immutable configuration before execution.
- Language and ToolchainProfile are compared against the immutable config.
- Source bytes are re-read and re-hashed by Host Agent after staging.
- The immutable config is forwarded as raw JSON, preserving its schema rather
  than converting it to a Base64-encoded byte string.
- No database schema, migration, JHLP/2 permit, or ReportBuildResult behavior is
  changed by D2-B1.

## Tests added or extended

- Worker UDS client verifies `buildInputVersion`, `buildJobId`, `language`, and
  that `immutableConfig` is embedded as a JSON object; missing config fails
  locally before transport.
- Host Agent protocol tests require the versioned immutable-input fields and
  reject missing, malformed, wrong-version, wrong-language, and oversized
  inputs.
- Host Agent workspace resolver tests verify valid AMD64 input and reject claim,
  language, path, digest, deadline, config, and target-platform tampering.
- Build input tests reject unknown immutable-config fields.

## Verification status

The source was formatted and parsed with the locally available Go parser. Full
Go tests and Linux/amd64 builds still need to run with the repository's required
Go 1.26+ toolchain. The analysis container only has Go 1.23.2 and cannot fetch the
required toolchain because network access is unavailable. No test is marked
PASS based on static parsing alone.
