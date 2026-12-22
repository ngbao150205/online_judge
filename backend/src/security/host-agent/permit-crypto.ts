import { createHash, createPublicKey, sign as ed25519Sign, timingSafeEqual, verify as ed25519Verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { PermitCryptoConfig } from './key-config.js';

const FORMAT_VERSION = 1;
const UINT64_MAX = 18_446_744_073_709_551_615n;
const INT64_MAX = 9_223_372_036_854_775_807n;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const POLICY_DIGEST = /^[a-f0-9]{64}$/;
const MAGIC = Buffer.from('JUDGE-HOST-PERMIT\0', 'ascii');

export class PermitCryptoError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'PermitCryptoError';
    this.code = code;
  }
}

export type LaunchPermitClaims = {
  grantId: string;
  hostId: string;
  workerId: string;
  workerBootId: string;
  executionId: string;
  buildJobId: string;
  buildAttemptId: string;
  generation: string;
  workspaceId: string;
  policyDigest: string;
  expiresAtUnixSeconds: string;
};

export type LaunchPermitPayload = LaunchPermitClaims & {
  formatVersion: 1;
  keyId: string;
};

export type SignedLaunchPermit = {
  payload: LaunchPermitPayload;
  signature: string;
};

export type PermitVerification = {
  payload: LaunchPermitPayload;
  canonicalBytes: Buffer;
  permitDigest: Buffer;
};

const claimKeys = [
  'grantId', 'hostId', 'workerId', 'workerBootId', 'executionId', 'buildJobId',
  'buildAttemptId', 'generation', 'workspaceId', 'policyDigest', 'expiresAtUnixSeconds',
] as const;
const payloadKeys = ['formatVersion', 'keyId', ...claimKeys] as const;

function exactObject(value: unknown, expectedKeys: readonly string[], code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PermitCryptoError(code);
  const object = value as Record<string, unknown>;
  const prototype = Object.getPrototypeOf(object);
  if (prototype !== Object.prototype && prototype !== null) throw new PermitCryptoError(code);
  const ownKeys = Reflect.ownKeys(object);
  if (ownKeys.some(key => typeof key !== 'string') || ownKeys.length !== expectedKeys.length
    || expectedKeys.some(key => !Object.hasOwn(object, key))) throw new PermitCryptoError(code);
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor)) throw new PermitCryptoError(code);
  }
  return object;
}

function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new PermitCryptoError('PERMIT_UUID_INVALID');
  return value.toLowerCase();
}

function opaqueId(value: unknown): string {
  if (typeof value !== 'string' || !OPAQUE_ID.test(value)) throw new PermitCryptoError('PERMIT_ID_INVALID');
  return value;
}

function keyId(value: unknown): string {
  if (typeof value !== 'string' || !KEY_ID.test(value)) throw new PermitCryptoError('PERMIT_KEY_ID_INVALID');
  return value;
}

function unsignedDecimal(value: unknown, code: string, max: bigint): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw new PermitCryptoError(code);
  const parsed = BigInt(value);
  if (parsed === 0n || parsed > max) throw new PermitCryptoError(code);
  return parsed;
}

function normalizeClaims(value: unknown): LaunchPermitClaims {
  const claims = exactObject(value, claimKeys, 'PERMIT_PAYLOAD_INVALID');
  const generation = unsignedDecimal(claims.generation, 'PERMIT_GENERATION_INVALID', INT64_MAX);
  const expiresAtUnixSeconds = unsignedDecimal(claims.expiresAtUnixSeconds, 'PERMIT_EXPIRY_INVALID', UINT64_MAX);
  if (typeof claims.policyDigest !== 'string' || !POLICY_DIGEST.test(claims.policyDigest)) {
    throw new PermitCryptoError('PERMIT_POLICY_DIGEST_INVALID');
  }
  return {
    grantId: uuid(claims.grantId),
    hostId: opaqueId(claims.hostId),
    workerId: opaqueId(claims.workerId),
    workerBootId: opaqueId(claims.workerBootId),
    executionId: uuid(claims.executionId),
    buildJobId: uuid(claims.buildJobId),
    buildAttemptId: uuid(claims.buildAttemptId),
    generation: generation.toString(),
    workspaceId: uuid(claims.workspaceId),
    policyDigest: claims.policyDigest,
    expiresAtUnixSeconds: expiresAtUnixSeconds.toString(),
  };
}

function normalizePayload(value: unknown): LaunchPermitPayload {
  const payload = exactObject(value, payloadKeys, 'PERMIT_PAYLOAD_INVALID');
  if (payload.formatVersion !== FORMAT_VERSION) throw new PermitCryptoError('PERMIT_FORMAT_VERSION_UNSUPPORTED');
  return {
    formatVersion: FORMAT_VERSION,
    keyId: keyId(payload.keyId),
    ...normalizeClaims(Object.fromEntries(claimKeys.map(key => [key, payload[key]]))),
  };
}

function encodeText(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length === 0 || bytes.length > 0xffff) throw new PermitCryptoError('PERMIT_FIELD_LENGTH_INVALID');
  const length = Buffer.allocUnsafe(2);
  length.writeUInt16BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function encodeUint64(value: bigint): Buffer {
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeBigUInt64BE(value);
  return bytes;
}

/**
 * Canonical format JHLP/1: fixed field order, UTF-8 strings prefixed by an
 * unsigned 16-bit big-endian byte length, generation/expiry as unsigned
 * 64-bit big-endian integers, and the 32-byte policy digest in raw form.
 * The domain prefix and version are signed. This is a narrow binary format,
 * not a general JSON canonicalizer; changing it requires a new format version.
 */
export function canonicalizeLaunchPermit(payloadInput: unknown): Buffer {
  const payload = normalizePayload(payloadInput);
  return Buffer.concat([
    MAGIC,
    Buffer.from([0, FORMAT_VERSION]),
    encodeText(payload.grantId),
    encodeText(payload.hostId),
    encodeText(payload.workerId),
    encodeText(payload.workerBootId),
    encodeText(payload.executionId),
    encodeText(payload.buildJobId),
    encodeText(payload.buildAttemptId),
    encodeUint64(BigInt(payload.generation)),
    encodeText(payload.workspaceId),
    Buffer.from(payload.policyDigest, 'hex'),
    encodeText(payload.keyId),
    encodeUint64(BigInt(payload.expiresAtUnixSeconds)),
  ]);
}

export function calculateLaunchPermitDigest(payload: unknown): Buffer {
  return createHash('sha256').update(canonicalizeLaunchPermit(payload)).digest();
}

export function permitDigestMatches(expectedDigest: Uint8Array, actualDigest: Uint8Array): boolean {
  if (!(expectedDigest instanceof Uint8Array) || !(actualDigest instanceof Uint8Array)
    || expectedDigest.byteLength !== 32 || actualDigest.byteLength !== 32) {
    throw new PermitCryptoError('PERMIT_DIGEST_INVALID');
  }
  return timingSafeEqual(Buffer.from(expectedDigest), Buffer.from(actualDigest));
}

function nowSeconds(value?: bigint): bigint {
  const now = value ?? BigInt(Math.floor(Date.now() / 1000));
  if (typeof now !== 'bigint' || now < 0n || now > UINT64_MAX) throw new PermitCryptoError('PERMIT_CLOCK_INVALID');
  return now;
}

function assertSigningConfig(config: PermitCryptoConfig): KeyObject {
  if (config.formatVersion !== FORMAT_VERSION) throw new PermitCryptoError('PERMIT_FORMAT_VERSION_UNSUPPORTED');
  if (!config.privateSigningKey || config.privateSigningKey.asymmetricKeyType !== 'ed25519') {
    throw new PermitCryptoError('PERMIT_SIGNING_KEY_INVALID');
  }
  if (config.privateSigningKey.type !== 'private') throw new PermitCryptoError('PERMIT_SIGNING_KEY_INVALID');
  if (!(config.verificationKeyRing instanceof Map) || config.verificationKeyRing.size === 0) {
    throw new PermitCryptoError('PERMIT_VERIFICATION_RING_MISSING');
  }
  if (typeof config.activeSigningKeyId !== 'string' || !KEY_ID.test(config.activeSigningKeyId)) {
    throw new PermitCryptoError('PERMIT_KEY_ID_INVALID');
  }
  const activePublicKey = config.verificationKeyRing.get(config.activeSigningKeyId);
  if (!activePublicKey || activePublicKey.asymmetricKeyType !== 'ed25519' || activePublicKey.type !== 'public') {
    throw new PermitCryptoError('PERMIT_ACTIVE_KEY_NOT_IN_RING');
  }
  if (typeof config.maxPermitLifetimeSeconds !== 'bigint'
    || config.maxPermitLifetimeSeconds <= 0n || config.maxPermitLifetimeSeconds > UINT64_MAX) {
    throw new PermitCryptoError('PERMIT_MAX_TTL_INVALID');
  }
  const derivedPublicKey = createPublicKey(config.privateSigningKey).export({ type: 'spki', format: 'der' });
  const configuredPublicKey = activePublicKey.export({ type: 'spki', format: 'der' });
  if (derivedPublicKey.length !== configuredPublicKey.length
    || !timingSafeEqual(derivedPublicKey, configuredPublicKey)) {
    throw new PermitCryptoError('PERMIT_ACTIVE_KEY_PAIR_MISMATCH');
  }
  return config.privateSigningKey;
}

export function signLaunchPermit(
  claimsInput: LaunchPermitClaims,
  config: PermitCryptoConfig,
  options: { nowUnixSeconds?: bigint } = {},
): { permit: SignedLaunchPermit; canonicalBytes: Buffer; permitDigest: Buffer } {
  const privateKey = assertSigningConfig(config);
  const claims = normalizeClaims(claimsInput);
  const payload = normalizePayload({
    formatVersion: config.formatVersion,
    keyId: config.activeSigningKeyId,
    ...claims,
  });
  const now = nowSeconds(options.nowUnixSeconds);
  const expiry = BigInt(payload.expiresAtUnixSeconds);
  if (expiry <= now) throw new PermitCryptoError('PERMIT_EXPIRED');
  if (expiry > now + config.maxPermitLifetimeSeconds) throw new PermitCryptoError('PERMIT_LIFETIME_EXCEEDED');
  const canonicalBytes = canonicalizeLaunchPermit(payload);
  const signature = ed25519Sign(null, canonicalBytes, privateKey).toString('base64url');
  const permitDigest = createHash('sha256').update(canonicalBytes).digest();
  return {
    permit: { payload, signature },
    canonicalBytes,
    permitDigest,
  };
}

function decodeSignature(value: unknown): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(value)) {
    throw new PermitCryptoError('PERMIT_SIGNATURE_INVALID');
  }
  const signature = Buffer.from(value, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== value) {
    throw new PermitCryptoError('PERMIT_SIGNATURE_INVALID');
  }
  return signature;
}

export function verifyLaunchPermit(
  permitInput: unknown,
  config: PermitCryptoConfig,
  options: { nowUnixSeconds?: bigint; expectedDigest?: Uint8Array } = {},
): PermitVerification {
  if (config.formatVersion !== FORMAT_VERSION) throw new PermitCryptoError('PERMIT_FORMAT_VERSION_UNSUPPORTED');
  if (!(config.verificationKeyRing instanceof Map) || config.verificationKeyRing.size === 0) {
    throw new PermitCryptoError('PERMIT_VERIFICATION_RING_MISSING');
  }
  const permitObject = exactObject(permitInput, ['payload', 'signature'], 'PERMIT_ENVELOPE_INVALID');
  const payload = normalizePayload(permitObject.payload);
  const publicKey = config.verificationKeyRing.get(payload.keyId);
  if (!publicKey) throw new PermitCryptoError('PERMIT_KEY_ID_UNKNOWN');
  if (publicKey.asymmetricKeyType !== 'ed25519' || publicKey.type !== 'public') {
    throw new PermitCryptoError('PERMIT_VERIFICATION_KEY_INVALID');
  }
  const signature = decodeSignature(permitObject.signature);
  const canonicalBytes = canonicalizeLaunchPermit(payload);
  if (!ed25519Verify(null, canonicalBytes, publicKey, signature)) {
    throw new PermitCryptoError('PERMIT_SIGNATURE_INVALID');
  }
  if (BigInt(payload.expiresAtUnixSeconds) <= nowSeconds(options.nowUnixSeconds)) {
    throw new PermitCryptoError('PERMIT_EXPIRED');
  }
  const permitDigest = createHash('sha256').update(canonicalBytes).digest();
  if (options.expectedDigest !== undefined && !permitDigestMatches(options.expectedDigest, permitDigest)) {
    throw new PermitCryptoError('PERMIT_DIGEST_MISMATCH');
  }
  return { payload, canonicalBytes, permitDigest };
}
