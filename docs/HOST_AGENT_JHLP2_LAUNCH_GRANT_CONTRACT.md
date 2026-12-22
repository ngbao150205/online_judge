# Host Agent — JHLP/2 Launch Grant Contract

**Document status:** `APPROVED — DESIGN BASELINE`
**Recovered design status:** `JHLP2_ORIGINAL_CONTRACT_RECOVERED`
**Implementation status:** `TASK_62.2-6_IMPLEMENTATION_AUTHORIZED`
**Scope:** Owner-approved implementation baseline for TASK 62.2-6. This document records the recovered binary contract and the API/persistence decisions approved with amendments A-01 through A-09. It does not authorize later milestones.

## Owner approval and mandatory amendments (2026-12-17)

The owner conditionally approved the API and persistence design and authorized TASK 62.2-6 implementation. Amendments A-01–A-09 below are binding and supersede conflicting proposal wording elsewhere in this document. The approved routes remain `POST /internal/host-agent/v1/launch-grants` and `POST /internal/host-agent/v1/launch-grants/{grantId}/consume`; request bodies are flat JSON, identity/authority is derived and revalidated server-side, successful new requests and permitted replays use HTTP 200 with the existing `{data}` envelope, and idempotency digests are server-computed using versioned, fixed-order, domain-separated encodings.

- **A-01 — Current usability:** issuance replay reports `USABLE`, `EXPIRED`, `CONSUMED`, or `UNUSABLE`, with a stable `currentUsabilityCode` for `UNUSABLE`. `USABLE` requires every current authority condition to permit consume; an unexpired signature alone is insufficient. Historical permit bytes, digest, signature, key ID and expiry are immutable.
- **A-02 — Fresh consume vs. receipt replay:** fresh consume revalidates all current authorities, requires `ISSUED`, unexpired grant, open Parent gate and current lease/reservation, then atomically commits `ISSUED → CONSUMED` with its receipt. An identical already-committed request returns exactly the durable original receipt without another CAS or authority. Replay still requires a valid authenticated Host Agent and current matching incarnation; revoked certificates or stale/superseded callers receive no receipt. Historical replay remains available after later Parent closure, grant expiry or Worker lease expiry. It never authorizes another runtime. Failed/uncommitted consume cannot be treated as a replay.
- **A-03 — Expiration bound:** use authoritative transaction/database time. Expiry is the minimum of configured TTL and applicable Parent deadline, current Worker lease, Host Agent lease and workspace authorization expiry. Convert to Unix seconds by rounding down; reject non-positive remaining lifetime. Replay never extends expiry; consume revalidates current authorities even before signed expiry.
- **A-04 — Lease binding:** issuance verifies the existing Build lease HMAC/digest contract. Consume receives no plaintext lease token and compares current lease ID, digest, key version, Worker Boot ID, generation and reservation ownership against immutable grant/authorization bindings. Never reconstruct or log a raw lease token.
- **A-05 — Historical migration compatibility:** additive versioned fields preserve v1 rows as-is. Before assigning the historical default version, verify payload-header/metadata compatibility. Never rewrite v1 bytes, digest, signature, key ID or expiry; unknown historical formats block safe migration rather than being relabeled. V2-only bindings are conditionally required by version-specific constraints. Preserve legacy foreign keys; do not synthesize WorkerRegistration or backfill Agent identity. Application/Go verifier performs canonical parsing/signature checks beyond SQL shape checks.
- **A-06 — Lock order:** all grant operations follow `WorkerRegistration → Parent → BuildJob → BuildAttempt → Reservation → HostAgentRegistration → Certificate/Incarnation → WorkspaceAuthorization → HostLaunchGrant`. A preliminary non-locking grant lookup may discover the Worker key only; revalidate after acquiring locks in order. Existing writers must be checked for inversion. Reservation is not released merely from lease expiry, cancellation ACK or fencing.
- **A-07 — Strict wire format:** reject duplicate/unknown/missing JSON properties, trailing values, invalid UTF-8, NUL or invalid identifiers, noncanonical UUID/decimal/digest/signature encodings, and bodies over the existing 64 KiB limit. Use the actual terminating NUL byte in signing and request-digest domains. TLS handshake rejection before HTTP is valid; do not disclose unrelated resource existence. Preserve existing registration/activation/heartbeat/workspace-auth semantics except validated parser changes.
- **A-08 — Key/version isolation:** preserve JHLP/1 keys and verifier. JHLP/2 uses a separately configured valid v2 signing key; version dispatch is explicit with no fallback or cross-version substitution. Historical replay returns the persisted signature and does not re-sign. Test seed is never production configuration.
- **A-09 — Durable receipt:** generate `receiptId` and `consumedAt` once in the consume transaction. Reconstruct the approved receipt only from durable immutable fields using canonical UTC time at database precision. Preserve receipt evidence after authority expires. No Docker/Containerd side effect is part of consume.

The binary JHLP/2 field order, canonical encoding, signing domain and recovered deterministic vector in §§1–2 are unchanged by this approval.

The JHLP/2 binary contract in §1 and original vector in §2 are recovered approved inputs. The API schemas and additive persistence delta below are approved design decisions as amended by A-01–A-09; they are not claims about historical wire behavior before this approval.

## 1. Recovered approved JHLP/2 canonical contract

### 1.1 Binary layout

The binary format is versioned independently of the JSON API. All strings are ASCII and use a two-byte unsigned big-endian byte-length prefix. The maximum canonical payload is 790 bytes.

| Order | Field | Encoding and validation |
|---:|---|---|
| Header | Magic | `ASCII("JUDGE-HOST-PERMIT\\0")` |
| Header | Version | `uint16BE(2)` |
| 1 | `grantId` | Length-prefixed, canonical lowercase UUID; 36 ASCII bytes. |
| 2 | `hostId` | Length-prefixed opaque ID, 1–128 ASCII bytes; existing grammar `[A-Za-z0-9][A-Za-z0-9._:-]*`. |
| 3 | `workerId` | Same opaque ID grammar and length as `hostId`. |
| 4 | `workerBootId` | Same opaque ID grammar and length as `hostId`. |
| 5 | `agentInstanceId` | Length-prefixed, canonical lowercase UUID; 36 ASCII bytes. |
| 6 | `hostBootId` | Length-prefixed, canonical lowercase UUID; 36 ASCII bytes. |
| 7 | `executionId` | Length-prefixed, canonical lowercase UUID; 36 ASCII bytes. |
| 8 | `buildJobId` | Length-prefixed, canonical lowercase UUID; 36 ASCII bytes. |
| 9 | `buildAttemptId` | Length-prefixed, canonical lowercase UUID; 36 ASCII bytes. |
| 10 | `generation` | Positive `uint64BE`; maximum `9223372036854775807` to fit PostgreSQL signed `BIGINT`. |
| 11 | `workspaceId` | Length-prefixed, canonical lowercase UUID; 36 ASCII bytes. |
| 12 | `policyDigest` | Exactly 32 raw bytes. |
| 13 | `keyId` | Length-prefixed existing key-ID grammar, 1–64 ASCII bytes: `[A-Za-z0-9][A-Za-z0-9._-]*`. |
| 14 | `expiresAtUnixSeconds` | Positive `uint64BE`; also constrained by runtime/PostgreSQL timestamp range and configured permit TTL. |

Reject unknown fields, missing fields, invalid UTF-8/ASCII, embedded NUL, uppercase/noncanonical UUIDs, invalid ID grammar, overlong fields, integer overflow, unsupported versions, trailing bytes and malformed digest/signature encodings. Do not represent generation, fencing epoch or expiry as JavaScript `number` in JSON; use canonical decimal strings. Fencing epoch is checked and persisted as a durable authority binding, but it is **not** a fifteenth JHLP/2 field.

### 1.2 Cryptographic rules

- Digest: `SHA256(canonicalBytes)`.
- Signing domain: `ASCII("JUDGE-HOST-LAUNCH-GRANT-SIG\\0")`.
- Signing input: `signingDomain || canonicalBytes`.
- Signature: Ed25519 over the full signing input.
- Envelope/database version, binary header version and payload version must agree. A version-specific verifier rejects cross-version substitution; there is no v1↔v2 fallback.
- Preserve JHLP/1 canonical bytes, digest, signing/verification behavior, historical records and verification keys. Never rewrite a JHLP/1 grant as JHLP/2.

## 2. Original deterministic vector — independently verified

The following is the recovered vector, not a replacement vector.

### 2.1 Input

```json
{
  "grantId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "hostId": "host-01",
  "workerId": "worker-01",
  "workerBootId": "boot-01",
  "agentInstanceId": "11111111-1111-4111-8111-111111111111",
  "hostBootId": "22222222-2222-4222-8222-222222222222",
  "executionId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "buildJobId": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  "buildAttemptId": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  "generation": "7",
  "workspaceId": "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  "policyDigestHex": "abababababababababababababababababababababababababababababababab",
  "keyId": "test-v2-1",
  "expiresAtUnixSeconds": "2000000123"
}
```

Test-only Ed25519 seed (RFC 8032 public test seed):

```text
9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60
```

Expected raw public key:

```text
d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a
```

### 2.2 Canonical bytes

```text
4a554447452d484f53542d5045524d4954000002002461616161616161612d616161612d346161612d386161612d6161616161616161616161610007686f73742d30310009776f726b65722d30310007626f6f742d3031002431313131313131312d313131312d343131312d383131312d313131313131313131313131002432323232323232322d323232322d343232322d383232322d323232323232323232323232002462626262626262622d626262622d346262622d386262622d626262626262626262626262002463636363636363632d636363632d346363632d386363632d636363636363636363636363002464646464646464642d646464642d346464642d386464642d6464646464646464646464640000000000000007002465656565656565652d656565652d346565652d386565652d656565656565656565656565abababababababababababababababababababababababababababababababab0009746573742d76322d31000000007735947b
```

### 2.3 Observed verification

Node.js `v24.11.0` independently encoded the supplied field order, decoded the resulting layout to the end of the byte string, re-encoded it, compared every byte with the original hex, computed SHA-256, derived the Ed25519 public key from the test seed, signed the domain-separated message and verified the supplied signature. Go `go1.27.1 darwin/arm64` independently repeated encoding, digest, key derivation, signing and verification using only the standard library.

| Check | Expected | Observed |
|---|---|---|
| Canonical bytes | 374 bytes and exact supplied hex | PASS — 374 bytes; byte-for-byte equal. |
| Decode/re-encode | Consume all input and reproduce original bytes | PASS. |
| Canonical SHA-256 | `682b436d48dc749a60ae53ff2da0e658c61ef8029592cea120b1f009a4b6f768` | PASS in Node and Go. |
| Signing input | 402 bytes | PASS in Node and Go. |
| Derived raw public key | `d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a` | PASS in Node and Go. |
| Deterministic signature | Supplied 64-byte signature | PASS — generated signature exactly matches and verifies in Node and Go. |
| Negative checks | Mutated claim, v1 header substitution, corrupted signature, trailing byte | PASS — original signature rejected for each altered signed message in Node; Go rejected a tampered message. |

The Go scratch verifier was `/private/tmp/jhlp2_vector_62_2_6r.go`; it is outside the repository and is not production source. Node verification ran as an in-memory script. These checks verify the recovered vector; they do not implement a reusable TypeScript or Go JHLP/2 library.

The existing JHLP/1 suite was also run with an inert database guard URL and no database connection:

```text
DATABASE_URL=postgresql://acceptance_guard:acceptance_guard@127.0.0.1:1/acceptance_guard
JWT_SECRET=<test-only value>
node --test backend/tests/host-agent-permit.test.mjs
8 passed, 0 failed, 0 skipped
```

An initial run without the required environment failed during module initialization on missing `DATABASE_URL` (0 tests executed). The guard-URL rerun passed all eight tests, including the fixed JHLP/1 byte/digest vector. This is targeted JHLP/1 regression evidence, not TASK 62.2-6 implementation acceptance.

## 3. Approved route design and JSON API

### 3.1 Route and trust boundary

Recovered route design:

- `POST /internal/host-agent/v1/launch-grants`
- `POST /internal/host-agent/v1/launch-grants/{grantId}/consume`

Both are private HTTPS endpoints on the dedicated Host Agent mTLS listener. They are not public Express routes and do not change WorkerGateway or Worker protobuf/gRPC. `hostId` comes from the authenticated certificate principal and provisioned registration; the request never supplies it as an authority source.

The route names are recovered from the design resolution. The JSON field schemas below are approved for this implementation milestone.

### 3.2 Approved issuance request

```json
{
  "requestId": "grant-issue-<unique-request-id>",
  "workspaceAuthorizationId": "<lowercase-uuid>",
  "agentInstanceId": "<lowercase-uuid>",
  "hostBootId": "<lowercase-uuid>",
  "fencingEpoch": "12",
  "executionId": "<lowercase-uuid>",
  "buildJobId": "<lowercase-uuid>",
  "buildAttemptId": "<lowercase-uuid>",
  "generation": "7",
  "workerId": "build-worker-01",
  "workerBootId": "worker-boot-01",
  "leaseId": "<lease-id>",
  "leaseToken": "<opaque-lease-token>"
}
```

| JSON field | Type / validation | Authority and use |
|---|---|---|
| `requestId` | Required ASCII opaque ID, 1–128 bytes, existing ID grammar. | Host Agent idempotency key; persisted as `issuanceRequestId`, scoped by authenticated `hostId`. |
| `workspaceAuthorizationId` | Required lowercase UUID. | Selects the durable authorization row; Backend re-reads and locks it, then verifies all fields. Client does not choose its workspace or policy. |
| `agentInstanceId`, `hostBootId` | Required lowercase UUIDs. | Compared with TLS principal’s registered active incarnation and durable incarnation row. |
| `fencingEpoch` | Required canonical positive decimal string, up to signed PostgreSQL `BIGINT` max. | Compared with durable host and incarnation epochs; never trusted by itself. |
| `executionId`, `buildJobId`, `buildAttemptId` | Required lowercase UUIDs. | Cross-checked against Parent → BuildJob → BuildAttempt and the selected workspace authorization. |
| `generation` | Required canonical positive decimal string, up to signed `BIGINT` max. | Compared to current BuildJob/BuildAttempt generation. |
| `workerId`, `workerBootId` | Required ASCII opaque IDs, 1–128 bytes. | Compared with WorkerRegistration, BuildAttempt, workspace authorization and reservation. |
| `leaseId` | Required ASCII opaque ID, 1–128 bytes. | Compared with the current attempt lease. |
| `leaseToken` | Required opaque string, 16–512 bytes, sent only over authenticated TLS. | HMAC/digest verified by Backend; never echoed, persisted raw, or logged. Its SHA-256 is included in the server-computed idempotency digest. |

The request deliberately has no `hostId`, `workspaceId`, `policyDigest`, `reservationId`, or client-provided request digest. Backend derives these from the certificate principal and locked database rows, preventing a caller from substituting authority data. The workspace authorization ID is the reference; its workspace/policy and expiry are revalidated inside the issuance transaction.

### 3.3 Approved issuance response

HTTP `200` with the existing private-server success envelope:

```json
{
  "data": {
    "requestId": "grant-issue-<unique-request-id>",
    "grantId": "<lowercase-uuid>",
    "replayed": false,
    "currentUsability": "USABLE",
    "currentUsabilityCode": null,
    "permit": {
      "payload": {
        "formatVersion": 2,
        "grantId": "<lowercase-uuid>",
        "hostId": "host-01",
        "workerId": "build-worker-01",
        "workerBootId": "worker-boot-01",
        "agentInstanceId": "<lowercase-uuid>",
        "hostBootId": "<lowercase-uuid>",
        "executionId": "<lowercase-uuid>",
        "buildJobId": "<lowercase-uuid>",
        "buildAttemptId": "<lowercase-uuid>",
        "generation": "7",
        "workspaceId": "<lowercase-uuid>",
        "policyDigestHex": "<64-lowercase-hex-chars>",
        "keyId": "permit-2026-02",
        "expiresAtUnixSeconds": "<canonical-positive-decimal>"
      },
      "digestHex": "<64-lowercase-hex-chars>",
      "signatureBase64url": "<unpadded-canonical-base64url>"
    }
  }
}
```

`payload.formatVersion` is numeric `2`; `generation` and `expiresAtUnixSeconds` remain decimal strings. `policyDigestHex` and `digestHex` are lowercase 64-character hex strings. Signature is exactly 64 raw bytes encoded as canonical unpadded base64url, following the existing JHLP/1 encoding convention. The response does not carry fencing epoch as a JHLP/2 claim. Host Agent re-encodes the payload and checks digest/signature/version before accepting it.

Replay behavior: same `(hostId, requestId)` and same server-computed normalized request digest returns the persisted grant and exact original signature/payload; it never re-signs or extends expiry. Return `replayed=true`, `currentUsability` in `USABLE | EXPIRED | CONSUMED | UNUSABLE`, and `currentUsabilityCode` when `UNUSABLE`. The permit is exposed only to a currently valid caller bound to its host and active incarnation. A different request ID for an already-granted attempt generation returns conflict and never creates a second grant.

### 3.4 Approved consume request

```http
POST /internal/host-agent/v1/launch-grants/<grantId>/consume
```

```json
{
  "requestId": "grant-consume-<unique-request-id>",
  "agentInstanceId": "<lowercase-uuid>",
  "hostBootId": "<lowercase-uuid>",
  "fencingEpoch": "12",
  "workspaceAuthorizationId": "<lowercase-uuid>",
  "executionId": "<lowercase-uuid>",
  "buildJobId": "<lowercase-uuid>",
  "buildAttemptId": "<lowercase-uuid>",
  "generation": "7",
  "workspaceId": "<lowercase-uuid>",
  "permitDigestHex": "<64-lowercase-hex-chars>"
}
```

The path supplies `grantId`; a body copy is not accepted. Request ID is host-scoped and persisted as `consumeRequestId`. Identity, attempt and workspace fields are canonical and compared with the permit, grant, authorization and authoritative current rows. `permitDigestHex` must decode to exactly 32 bytes and equal the stored digest. The Worker identity and lease are not client authority at consume time: Backend reloads the grant’s worker binding and revalidates current WorkerRegistration, lease, attempt and reservation. No client request digest is accepted.

### 3.5 Approved consume response

HTTP `200` with `{ "data": ... }`:

```json
{
  "data": {
    "replayed": false,
    "receipt": {
      "receiptId": "<lowercase-uuid>",
      "requestId": "grant-consume-<unique-request-id>",
      "grantId": "<lowercase-uuid>",
      "permitDigestHex": "<64-lowercase-hex-chars>",
      "formatVersion": 2,
      "hostId": "host-01",
      "agentInstanceId": "<lowercase-uuid>",
      "hostBootId": "<lowercase-uuid>",
      "fencingEpoch": "12",
      "executionId": "<lowercase-uuid>",
      "buildJobId": "<lowercase-uuid>",
      "buildAttemptId": "<lowercase-uuid>",
      "generation": "7",
      "workspaceAuthorizationId": "<lowercase-uuid>",
      "workspaceId": "<lowercase-uuid>",
      "consumedAt": "<UTC RFC3339 timestamp>"
    }
  }
}
```

`receiptId`, request identity/digest and `consumedAt` are created/persisted atomically with `ISSUED → CONSUMED`. Repeating the same request ID and digest returns the same persisted receipt with `replayed=true`; no second state transition or receipt is created. A different request after consumption is rejected. Receipt replay records the durable fact that consumption committed; it is not authority to create a second BuildRun/container. The future Host Agent local journal/runtime must enforce one run per grant before any sandbox side effect; runtime launch is outside this contract milestone.

## 4. Proposed request digests, parsing, and errors

### 4.1 Server-computed idempotency digests

Neither endpoint accepts a client-supplied request digest. Backend validates strict fields, normalizes UUIDs/decimals, binds the authenticated `hostId`, reloads the selected authorization/grant, and computes the digest itself. Comparing a client-provided digest is never a substitute for validating each authority field.

Proposed digest encoding is a versioned, domain-separated fixed-order tuple. Text is canonical ASCII with the same `uint16BE length || bytes` framing as JHLP/2. Numeric fields are bounded decimal strings encoded as `uint64BE`. The lease token is represented only by `SHA256(UTF8(leaseToken))` raw bytes, never by token plaintext.

Issuance digest domain: the ASCII bytes `JUDGE-HOST-LAUNCH-GRANT-ISSUE-REQUEST` followed by one actual `0x00` byte and `uint16BE(1)`, followed by `requestId`, principal `hostId`, `workspaceAuthorizationId`, `agentInstanceId`, `hostBootId`, `fencingEpoch`, `executionId`, `buildJobId`, `buildAttemptId`, `generation`, `workerId`, `workerBootId`, `leaseId`, lease-token SHA-256, and the locked authorization’s `workspaceId` and `policyDigest`.

Consume digest domain: the ASCII bytes `JUDGE-HOST-LAUNCH-GRANT-CONSUME-REQUEST` followed by one actual `0x00` byte and `uint16BE(1)`, followed by `requestId`, principal `hostId`, path `grantId`, `agentInstanceId`, `hostBootId`, `fencingEpoch`, `executionId`, `buildJobId`, `buildAttemptId`, `generation`, `workspaceAuthorizationId`, `workspaceId`, and raw 32-byte permit digest.

These digest domains/order are approved. Persist the resulting SHA-256 in the existing `issuanceRequestDigest` or `consumeRequestDigest`. Idempotency scope is `(hostId, requestId)` separately for issuance and consume. Same scope/same digest replays; same scope/different digest conflicts.

### 4.2 Strict request rules

- Preserve the private listener’s 64 KiB maximum body and `application/json` requirement.
- Reject unknown and missing properties; no numeric JSON values for 64-bit quantities.
- Require canonical lowercase UUIDs and canonical decimal strings without leading zeroes.
- Reject duplicate JSON object keys and trailing JSON values. Go’s current `json_strict.go` rejects duplicates; the current Backend `JSON.parse` path does not, so the private listener must gain equivalent strict parsing before these endpoints are implemented.
- Never log lease tokens, permit signatures, private key material, certificate secrets or full authorization payloads. Errors expose stable codes only.

### 4.3 Approved HTTP error mapping

Use the existing private listener error envelope `{ "error": "STABLE_CODE" }`; do not expose database or cryptographic internals.

| HTTP | Stable code examples | Meaning |
|---:|---|---|
| 400 | `REQUEST_INVALID`, `JSON_INVALID` | Invalid shape, encoding, UUID, decimal, digest or unsupported format. |
| 401 | `CLIENT_CERTIFICATE_REQUIRED` | No authenticated client certificate. |
| 403 | `HOST_CERTIFICATE_NOT_AUTHORIZED`, `HOST_CERTIFICATE_REVOKED`, `HOST_IDENTITY_NOT_AUTHORIZED` | Certificate/host principal is not authorized. |
| 404 | `WORKSPACE_AUTHORIZATION_NOT_FOUND`, `GRANT_NOT_FOUND` | Referenced resource absent; avoid leaking unrelated records. |
| 409 | `IDEMPOTENCY_CONFLICT`, `GRANT_ALREADY_EXISTS`, `STALE_AGENT_INSTANCE`, `FENCING_EPOCH_MISMATCH`, `PARENT_GATE_CLOSED`, `BUILD_LEASE_INVALID`, `BUILD_RESERVATION_INVALID`, `WORKSPACE_AUTHORIZATION_MISMATCH`, `GRANT_ALREADY_CONSUMED` | Current authority/state conflicts with request. |
| 410 | `WORKSPACE_AUTHORIZATION_EXPIRED`, `GRANT_EXPIRED` | Previously valid authority has expired. |
| 413 / 415 | `REQUEST_TOO_LARGE` / `CONTENT_TYPE_UNSUPPORTED` | Existing private API body/content-type limits. |
| 503 | `HOST_AGENT_CONTROL_UNAVAILABLE` | Durable authority store unavailable; fail closed, no partial grant/consume. |
| 500 | `HOST_AGENT_REQUEST_FAILED` | Generic unexpected failure only. |

All successful responses use HTTP 200 and the existing `{ "data": ... }` envelope; `replayed` and `currentUsability` distinguish a new result from a historical response. A TLS handshake may reject an absent/untrusted client certificate before HTTP. Do not disclose unrelated resources. Stable codes are mapped as in the approved table.

## 5. Issuance and consumption transaction invariants

### 5.1 Issuance

Inside one PostgreSQL transaction, use authoritative database time; validate certificate status and principal; lock and revalidate the current WorkerRegistration, Parent gate/deadline, BuildJob, current BuildAttempt/generation, claimed Reservation, active HostAgentRegistration/incarnation and fencing epoch, workspace authorization, and existing grant/idempotency row in the approved order. Verify the Build lease token against the stored HMAC digest/key version. Set expiry to the floor-rounded Unix second of the minimum applicable configured TTL, Parent deadline, current Worker lease, Host Agent lease and workspace authorization expiry; reject when no positive lifetime remains. Workspace authorization is necessary but is not launch authority.

If request ID/digest matches, return the immutable persisted permit and its current usability only; never re-sign or extend expiry. If the request ID conflicts, reject. If any grant already exists for `(buildAttemptId, generation)` under another request, reject. Otherwise derive claims exclusively from the locked authority rows, sign JHLP/2, persist canonical bytes/signature/digest/version/key ID and all identity bindings, then commit. Do not return a permit if the transaction fails.

### 5.2 Consumption

Inside one PostgreSQL transaction, revalidate authenticated certificate, current registration/incarnation/boot/epoch, grant version/status/expiry/digest, Parent gate/deadline, attempt/generation/fence, current Worker registration/boot/lease, reservation ownership, and the exact authorized workspace/policy binding. Verify the permit version and digest consistency. Atomically CAS `ISSUED → CONSUMED`, store request ID/digest, consume timestamp and durable receipt identity, and commit. No partial receipt or consumption survives rollback.

An identical request ID/digest returns the original persisted receipt only when that exact consumption already committed and the caller still has a valid certificate and matching current incarnation. This replay does not re-run current Parent/grant/Worker-lease eligibility because it creates no authority. Fresh consume with an expired permit, superseded agent, revoked certificate, epoch mismatch, closed Parent gate, invalid lease/reservation or workspace mismatch is rejected. Receipt replay does not restart, recreate or authorize a second runtime.

## 6. Approved transaction lock order and race semantics

The authoritative order is the corrected 62.2-4R.2 order; do not reuse the older 62.2-4R.1 order:

```text
WorkerRegistration
  → Parent
  → BuildJob
  → BuildAttempt
  → Reservation
  → HostAgentRegistration
  → Certificate / Incarnation
  → WorkspaceAuthorization
  → HostLaunchGrant
  → Command (only when that operation/milestone includes a Command)
```

The order is exact: lock WorkerRegistration before Parent, then BuildJob, BuildAttempt, Reservation, HostAgentRegistration, certificate/incarnation rows, WorkspaceAuthorization, and finally HostLaunchGrant. A preliminary non-locking grant lookup may discover the Worker key only; revalidate after acquiring locks in order. Every writer must use a compatible order. Host activation/heartbeat must never acquire Parent or WorkerRegistration after HostAgentRegistration. Grant operations must never take WorkerRegistration after Parent/HostAgentRegistration. Reservation is not released merely from lease expiry, cancellation ACK or fencing. Runtime deadlock/concurrency acceptance remains a test requirement.

Stop and consume linearize on the Parent lock plus the grant CAS:

- If Stop closes the Parent gate first, consume observes the closed gate and rejects without changing the grant.
- If consume commits first, the durable `CONSUMED` fact remains. A later Stop cannot undo it or free the reservation based only on cancellation; cancellation/settlement belongs to TASK 62.2-7/62.2-8.
- A transaction that has locked Parent must never subsequently request WorkerRegistration. This avoids inversion against issuance/consume, which takes WorkerRegistration first.
- No timestamp decides the race. PostgreSQL lock/CAS commit order does.

## 7. Approved additive persistence delta

Existing `HostLaunchGrant` already provides: grant UUID, execution/job/attempt/generation, host/worker/boot IDs, workspace ID, lease ID and token digest/key version, policy digest, signing key ID, canonical permit bytes/signature/digest, issuance/consume request IDs and digests, consumed/expiry/status timestamps, state version and uniqueness on `(buildAttemptId, generation)`, `(hostId, issuanceRequestId)`, and `(hostId, consumeRequestId)`.

Approved additive fields/relations for JHLP/2:

| Delta | Purpose / compatibility |
|---|---|
| `permitFormatVersion SMALLINT NOT NULL DEFAULT 1` | Existing rows remain JHLP/1; new rows explicitly store 2. Never rewrite old payloads. |
| Nullable `agentInstanceId UUID`, `hostBootId UUID`, `fencingEpoch BIGINT` | Required by application/check constraint when format is 2; nullable for historical v1 grants. Epoch is positive and bounded to signed `BIGINT`. |
| Nullable `workspaceAuthorizationId UUID` | FK to the exact authorization row; required for v2, nullable for v1. Backend still verifies the complete tuple and policy. |
| Host Agent FK | Composite FK from `(hostId, agentInstanceId)` to `HostAgentIncarnation`; preserve existing host FK to WorkerRegistration. `hostBootId` is independently checked against current durable incarnation/registration authority. |
| `consumeReceiptId UUID UNIQUE NULL` | Generated once during successful consume and replayed from the same grant. Existing `consumeRequestId`, `consumeRequestDigest` and `consumedAt` carry request/timing data. |
| Versioned shape checks | V1 rows retain old shape. V2 rows require incarnation, epoch, authorization, 32-byte digest, 64-byte signature, canonical v2 payload and receipt consistency on consumption. |

Existing uniqueness is sufficient to prohibit two grants per attempt generation and duplicate request IDs per host; retain it, with issuance and consume request-ID uniqueness scoped independently. Add required FK/reverse relations in Prisma. Do not backfill Agent identity from Worker identity. This is an approved schema delta; implementation creates a new chronological migration and preserves historical migrations.

### Expand-and-contract proposal

1. Add nullable v2 bindings, `permitFormatVersion` defaulting to 1, nullable receipt ID, additive FKs/indexes/checks that preserve v1 rows.
2. Deploy readers/verifiers that dispatch strictly by stored/versioned v1 or v2 metadata; retain both verification paths and historical keys.
3. Enable v2 issuance only behind the existing disabled Host Agent feature gate after owner approval; newly written v2 rows populate every v2 field in one transaction.
4. Audit v1/v2 counts, constraints and replay behavior. Do not make v2 columns globally NOT NULL while historical v1 rows exist. Any later tightening must be a separate approved migration and preserve v1 verification/history.

## 8. Current architecture and compatibility

- Keep D-01 through D-17 unchanged. Docker Engine remains the current legacy/development adapter; production direction remains Host Agent-owned Containerd/cgroup v2 on dedicated EKS Build nodes.
- JHLP/2 authorizes an attempt and is independent of Docker/Containerd implementation. It does not create/start a sandbox.
- Keep the existing Worker gRPC/protobuf, Build claim/lease and Build/Artifact contract unchanged.
- At the start of this implementation task, the private listener and Go BackendControlClient expose registration, activation, heartbeat and workspace authorization only. Grant APIs, reusable JHLP/2 crypto, persistence bindings and receipt handling are authorized in this milestone.
- Keep runtime feature flags disabled. This contract task did not inspect or change the runtime `.env`.

## 9. Implementation and acceptance plan

Implementation sequence under the owner approval above:

1. Implement versioned JHLP/1/JHLP/2 TypeScript and Go crypto, shared vector fixtures and strict version dispatch; preserve the existing JHLP/1 test unchanged.
2. Add additive Prisma schema and migration for v2 grant bindings/receipt; validate and test only in isolated fresh and legacy databases.
3. Implement private mTLS issuance and consume services/routes with server-computed idempotency digests and the approved global lock order.
4. Add Go BackendControlClient issuance/consume methods and JHLP/2 verification/binding checks; do not connect receipt to sandbox launch in this milestone.
5. Add H1–H16 PostgreSQL, concurrency, rollback, mTLS and replay tests; run targeted and sequential Backend/Go regression.
6. Preserve disabled feature flags; report macOS ARM64 evidence separately from Linux amd64/production acceptance.

Cancellation command delivery is TASK 62.2-7/62.2-8. SQLite journal/runtime recovery, Docker/Containerd launch, EKS, dispatcher, S3 and Build Pipeline E2E remain out of scope.

## 10. Implementation approval boundary

The owner approved the API and additive persistence baseline for TASK 62.2-6 with mandatory amendments A-01–A-09 in the opening section. Implementation may proceed only within this milestone. This approval does not authorize command polling/ACK, cancellation authority, runtime settlement, sandbox launch, dispatcher, S3 upload, production rollout, or TASK 62.2-7 and later work.

## 11. Verification and environment limits

- JHLP/2 original vector: `JHLP2_ORIGINAL_VECTOR_VERIFIED`.
- Node and Go canonical bytes, digest, public key and deterministic signature: all matched the recovered values.
- Negative mutated-message/version/signature checks: rejected as expected.
- Existing JHLP/1 targeted tests: 8 pass, 0 fail, 0 skipped using a non-routable guard database URL; no database connection was made.
- Repository checkpoint: `/Users/nbao/62.2-6-checkpoints/62.2-6-20261217-182756-preimplementation`. Archive checksum, all 61 scoped source hashes, 14 migration hashes and 8 frozen-contract hashes match. The current pre-existing working-tree status matches that checkpoint, except for the prior blocked 62.2-6 acceptance record and this document.
- Docker context is `desktop-linux`, endpoint `unix:///Users/nbao/.docker/run/docker.sock`; Docker daemon returns permission denied. No permission changes or database connections were attempted. PostgreSQL integration remains `DATABASE_ACCEPTANCE_PENDING`.
- Process enumeration for stale TypeScript compilers is unavailable (`sysmond` missing / process listing denied); status is `NOT VERIFIED`.
- No source, schema, migration, dependency, feature flag, Docker, or prior acceptance file was modified. This document is the only repository file created by TASK 62.2-6R.
