import { createHash, createPublicKey, sign as ed25519Sign, timingSafeEqual, verify as ed25519Verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

const MAGIC = Buffer.from('JUDGE-HOST-PERMIT\0', 'ascii');
const SIGN_DOMAIN = Buffer.from('JUDGE-HOST-LAUNCH-GRANT-SIG\0', 'ascii');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPAQUE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const INT64_MAX = 9_223_372_036_854_775_807n;
const POSTGRES_UNIX_SECONDS_MAX = 253_402_300_799n;
export const JHLP2_MAX_CANONICAL_BYTES = 790;

export class PermitCryptoV2Error extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; this.name = 'PermitCryptoV2Error'; }
}

export type LaunchPermitV2Payload = {
  formatVersion: 2;
  grantId: string;
  hostId: string;
  workerId: string;
  workerBootId: string;
  agentInstanceId: string;
  hostBootId: string;
  executionId: string;
  buildJobId: string;
  buildAttemptId: string;
  generation: string;
  workspaceId: string;
  policyDigestHex: string;
  keyId: string;
  expiresAtUnixSeconds: string;
};

export type PermitV2SigningConfig = {
  readonly activeSigningKeyId: string;
  readonly privateSigningKey: KeyObject;
  readonly verificationKeyRing: ReadonlyMap<string, KeyObject>;
  readonly maxPermitLifetimeSeconds: bigint;
};

export type SignedLaunchPermitV2 = { payload: LaunchPermitV2Payload; digestHex: string; signatureBase64url: string };

const fields = [
  'grantId', 'hostId', 'workerId', 'workerBootId', 'agentInstanceId', 'hostBootId', 'executionId',
  'buildJobId', 'buildAttemptId', 'generation', 'workspaceId', 'policyDigestHex', 'keyId', 'expiresAtUnixSeconds',
] as const;

function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_INVALID');
  const object = value as Record<string, unknown>;
  if (Object.getPrototypeOf(object) !== Object.prototype && Object.getPrototypeOf(object) !== null) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_INVALID');
  const own = Reflect.ownKeys(object);
  if (own.length !== keys.length || own.some(k => typeof k !== 'string' || !keys.includes(k as never))) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_INVALID');
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(object, key);
    if (!d || !('value' in d)) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_INVALID');
  }
  return object;
}

function canonicalUuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new PermitCryptoV2Error('PERMIT_UUID_INVALID');
  return value;
}

function canonicalText(value: unknown, pattern: RegExp, code: string, maxBytes: number): string {
  if (typeof value !== 'string' || !pattern.test(value) || value.includes('\0')) throw new PermitCryptoV2Error(code);
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.toString('utf8') !== value || bytes.byteLength > maxBytes) throw new PermitCryptoV2Error('PERMIT_FIELD_LENGTH_INVALID');
  return value;
}

function canonicalPositiveInt(value: unknown, code: string, max: bigint): bigint {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) throw new PermitCryptoV2Error(code);
  const n = BigInt(value);
  if (n > max) throw new PermitCryptoV2Error(code);
  return n;
}

export function normalizeLaunchPermitV2(value: unknown): LaunchPermitV2Payload {
  const p = exactObject(value, ['formatVersion', ...fields]);
  if (p.formatVersion !== 2) throw new PermitCryptoV2Error('PERMIT_FORMAT_VERSION_UNSUPPORTED');
  const generation = canonicalPositiveInt(p.generation, 'PERMIT_GENERATION_INVALID', INT64_MAX);
  const expiry = canonicalPositiveInt(p.expiresAtUnixSeconds, 'PERMIT_EXPIRY_INVALID', POSTGRES_UNIX_SECONDS_MAX);
  if (typeof p.policyDigestHex !== 'string' || !/^[a-f0-9]{64}$/.test(p.policyDigestHex)) throw new PermitCryptoV2Error('PERMIT_POLICY_DIGEST_INVALID');
  return {
    formatVersion: 2,
    grantId: canonicalUuid(p.grantId),
    hostId: canonicalText(p.hostId, OPAQUE, 'PERMIT_ID_INVALID', 128),
    workerId: canonicalText(p.workerId, OPAQUE, 'PERMIT_ID_INVALID', 128),
    workerBootId: canonicalText(p.workerBootId, OPAQUE, 'PERMIT_ID_INVALID', 128),
    agentInstanceId: canonicalUuid(p.agentInstanceId),
    hostBootId: canonicalUuid(p.hostBootId),
    executionId: canonicalUuid(p.executionId),
    buildJobId: canonicalUuid(p.buildJobId),
    buildAttemptId: canonicalUuid(p.buildAttemptId),
    generation: generation.toString(),
    workspaceId: canonicalUuid(p.workspaceId),
    policyDigestHex: p.policyDigestHex,
    keyId: canonicalText(p.keyId, KEY_ID, 'PERMIT_KEY_ID_INVALID', 64),
    expiresAtUnixSeconds: expiry.toString(),
  };
}

function encodeText(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength < 1 || bytes.byteLength > 0xffff) throw new PermitCryptoV2Error('PERMIT_FIELD_LENGTH_INVALID');
  const size = Buffer.allocUnsafe(2); size.writeUInt16BE(bytes.byteLength);
  return Buffer.concat([size, bytes]);
}

export function canonicalizeLaunchPermitV2(value: unknown): Buffer {
  const p = normalizeLaunchPermitV2(value);
  const u64 = (decimal: string) => { const b = Buffer.allocUnsafe(8); b.writeBigUInt64BE(BigInt(decimal)); return b; };
  const bytes = Buffer.concat([
    MAGIC, Buffer.from([0, 2]),
    encodeText(p.grantId), encodeText(p.hostId), encodeText(p.workerId), encodeText(p.workerBootId),
    encodeText(p.agentInstanceId), encodeText(p.hostBootId), encodeText(p.executionId), encodeText(p.buildJobId),
    encodeText(p.buildAttemptId), u64(p.generation), encodeText(p.workspaceId), Buffer.from(p.policyDigestHex, 'hex'),
    encodeText(p.keyId), u64(p.expiresAtUnixSeconds),
  ]);
  if (bytes.byteLength > JHLP2_MAX_CANONICAL_BYTES) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_TOO_LARGE');
  return bytes;
}

export function launchPermitV2Digest(value: unknown): Buffer {
  return createHash('sha256').update(canonicalizeLaunchPermitV2(value)).digest();
}

export function decodeLaunchPermitV2Canonical(bytes: Uint8Array): LaunchPermitV2Payload {
  const data = Buffer.from(bytes);
  const prefix = Buffer.concat([MAGIC, Buffer.from([0, 2])]);
  if (data.length > JHLP2_MAX_CANONICAL_BYTES || data.length < prefix.length || !data.subarray(0, prefix.length).equals(prefix)) throw new PermitCryptoV2Error('PERMIT_FORMAT_VERSION_UNSUPPORTED');
  let offset = prefix.length;
  const text = (): string => {
    if (offset + 2 > data.length) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_INVALID');
    const size = data.readUInt16BE(offset); offset += 2;
    if (size === 0 || offset + size > data.length) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_INVALID');
    const result = data.subarray(offset, offset + size).toString('utf8'); offset += size;
    if (!Buffer.from(result, 'utf8').equals(data.subarray(offset - size, offset))) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_INVALID');
    return result;
  };
  const integer = (): string => { if (offset + 8 > data.length) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_INVALID'); const n = data.readBigUInt64BE(offset); offset += 8; return n.toString(); };
  const grantId = text(), hostId = text(), workerId = text(), workerBootId = text(), agentInstanceId = text(), hostBootId = text();
  const executionId = text(), buildJobId = text(), buildAttemptId = text(), generation = integer(), workspaceId = text();
  if (offset + 32 > data.length) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_INVALID');
  const policyDigestHex = data.subarray(offset, offset + 32).toString('hex'); offset += 32;
  const keyId = text(), expiresAtUnixSeconds = integer();
  if (offset !== data.length) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_INVALID');
  const payload = normalizeLaunchPermitV2({ formatVersion: 2, grantId, hostId, workerId, workerBootId, agentInstanceId, hostBootId, executionId, buildJobId, buildAttemptId, generation, workspaceId, policyDigestHex, keyId, expiresAtUnixSeconds });
  if (!canonicalizeLaunchPermitV2(payload).equals(data)) throw new PermitCryptoV2Error('PERMIT_PAYLOAD_NONCANONICAL');
  return payload;
}

function signingConfig(config: PermitV2SigningConfig): void {
  if (!config || config.privateSigningKey?.type !== 'private' || config.privateSigningKey.asymmetricKeyType !== 'ed25519'
    || !config.verificationKeyRing?.size || config.maxPermitLifetimeSeconds <= 0n
    || !KEY_ID.test(config.activeSigningKeyId)) throw new PermitCryptoV2Error('PERMIT_SIGNING_CONFIGURATION_INVALID');
  const key = config.verificationKeyRing.get(config.activeSigningKeyId);
  if (!key || key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') throw new PermitCryptoV2Error('PERMIT_ACTIVE_KEY_NOT_IN_RING');
  const privateDer = createPublicKey(config.privateSigningKey).export({ type: 'spki', format: 'der' });
  const publicDer = key.export({ type: 'spki', format: 'der' });
  if (privateDer.length !== publicDer.length || !timingSafeEqual(privateDer, publicDer)) throw new PermitCryptoV2Error('PERMIT_ACTIVE_KEY_PAIR_MISMATCH');
}

export function signLaunchPermitV2(claims: Omit<LaunchPermitV2Payload, 'formatVersion' | 'keyId'>, config: PermitV2SigningConfig, nowUnixSeconds = BigInt(Math.floor(Date.now() / 1000))): SignedLaunchPermitV2 {
  signingConfig(config);
  const payload = normalizeLaunchPermitV2({ formatVersion: 2, keyId: config.activeSigningKeyId, ...claims });
  const now = canonicalPositiveInt(nowUnixSeconds.toString(), 'PERMIT_CLOCK_INVALID', POSTGRES_UNIX_SECONDS_MAX);
  const expires = BigInt(payload.expiresAtUnixSeconds);
  if (expires <= now) throw new PermitCryptoV2Error('PERMIT_EXPIRED');
  if (expires - now > config.maxPermitLifetimeSeconds) throw new PermitCryptoV2Error('PERMIT_LIFETIME_EXCEEDED');
  const canonical = canonicalizeLaunchPermitV2(payload);
  const signature = ed25519Sign(null, Buffer.concat([SIGN_DOMAIN, canonical]), config.privateSigningKey).toString('base64url');
  return { payload, digestHex: createHash('sha256').update(canonical).digest('hex'), signatureBase64url: signature };
}

export function verifyLaunchPermitV2(value: unknown, keyRing: ReadonlyMap<string, KeyObject>, nowUnixSeconds = BigInt(Math.floor(Date.now() / 1000)), expectedDigestHex?: string): LaunchPermitV2Payload {
  const envelope = exactObject(value, ['payload', 'digestHex', 'signatureBase64url']);
  const payload = normalizeLaunchPermitV2(envelope.payload);
  if (typeof envelope.digestHex !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.digestHex)) throw new PermitCryptoV2Error('PERMIT_DIGEST_INVALID');
  if (typeof envelope.signatureBase64url !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(envelope.signatureBase64url)) throw new PermitCryptoV2Error('PERMIT_SIGNATURE_INVALID');
  const signature = Buffer.from(envelope.signatureBase64url, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== envelope.signatureBase64url) throw new PermitCryptoV2Error('PERMIT_SIGNATURE_INVALID');
  const publicKey = keyRing.get(payload.keyId);
  if (!publicKey) throw new PermitCryptoV2Error('PERMIT_KEY_ID_UNKNOWN');
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') throw new PermitCryptoV2Error('PERMIT_VERIFICATION_KEY_INVALID');
  const canonical = canonicalizeLaunchPermitV2(payload);
  const digest = createHash('sha256').update(canonical).digest();
  if (digest.toString('hex') !== envelope.digestHex || (expectedDigestHex !== undefined && digest.toString('hex') !== expectedDigestHex)) throw new PermitCryptoV2Error('PERMIT_DIGEST_MISMATCH');
  if (!ed25519Verify(null, Buffer.concat([SIGN_DOMAIN, canonical]), publicKey, signature)) throw new PermitCryptoV2Error('PERMIT_SIGNATURE_INVALID');
  if (BigInt(payload.expiresAtUnixSeconds) <= nowUnixSeconds) throw new PermitCryptoV2Error('PERMIT_EXPIRED');
  return payload;
}
