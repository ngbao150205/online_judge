import { createHash } from 'node:crypto';

const ISSUE_DOMAIN = Buffer.from('JUDGE-HOST-LAUNCH-GRANT-ISSUE-REQUEST\0', 'ascii');
const CONSUME_DOMAIN = Buffer.from('JUDGE-HOST-LAUNCH-GRANT-CONSUME-REQUEST\0', 'ascii');

function text(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8'); const length = Buffer.allocUnsafe(2);
  if (!bytes.length || bytes.length > 0xffff || bytes.toString('utf8') !== value || value.includes('\0')) throw new Error('GRANT_REQUEST_DIGEST_INPUT_INVALID');
  length.writeUInt16BE(bytes.length); return Buffer.concat([length, bytes]);
}
function uint64(value: string): Buffer {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error('GRANT_REQUEST_DIGEST_INPUT_INVALID');
  const n = BigInt(value); if (n > 18_446_744_073_709_551_615n) throw new Error('GRANT_REQUEST_DIGEST_INPUT_INVALID');
  const bytes = Buffer.allocUnsafe(8); bytes.writeBigUInt64BE(n); return bytes;
}
function digest(domain: Buffer, values: Buffer[]): Buffer {
  const version = Buffer.allocUnsafe(2); version.writeUInt16BE(1);
  return createHash('sha256').update(Buffer.concat([domain, version, ...values])).digest();
}

export function launchGrantIssuanceRequestDigest(input: {
  requestId: string; hostId: string; workspaceAuthorizationId: string; agentInstanceId: string; hostBootId: string;
  fencingEpoch: string; executionId: string; buildJobId: string; buildAttemptId: string; generation: string;
  workerId: string; workerBootId: string; leaseId: string; leaseTokenSha256: Uint8Array; workspaceId: string; policyDigest: Uint8Array;
}): Buffer {
  if (input.leaseTokenSha256.byteLength !== 32 || input.policyDigest.byteLength !== 32) throw new Error('GRANT_REQUEST_DIGEST_INPUT_INVALID');
  return digest(ISSUE_DOMAIN, [
    text(input.requestId), text(input.hostId), text(input.workspaceAuthorizationId), text(input.agentInstanceId), text(input.hostBootId),
    uint64(input.fencingEpoch), text(input.executionId), text(input.buildJobId), text(input.buildAttemptId), uint64(input.generation),
    text(input.workerId), text(input.workerBootId), text(input.leaseId), Buffer.from(input.leaseTokenSha256), text(input.workspaceId), Buffer.from(input.policyDigest),
  ]);
}

export function launchGrantConsumptionRequestDigest(input: {
  requestId: string; hostId: string; grantId: string; agentInstanceId: string; hostBootId: string; fencingEpoch: string;
  executionId: string; buildJobId: string; buildAttemptId: string; generation: string; workspaceAuthorizationId: string;
  workspaceId: string; permitDigest: Uint8Array;
}): Buffer {
  if (input.permitDigest.byteLength !== 32) throw new Error('GRANT_REQUEST_DIGEST_INPUT_INVALID');
  return digest(CONSUME_DOMAIN, [
    text(input.requestId), text(input.hostId), text(input.grantId), text(input.agentInstanceId), text(input.hostBootId), uint64(input.fencingEpoch),
    text(input.executionId), text(input.buildJobId), text(input.buildAttemptId), uint64(input.generation), text(input.workspaceAuthorizationId),
    text(input.workspaceId), Buffer.from(input.permitDigest),
  ]);
}
