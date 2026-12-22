import { createPrivateKey, createPublicKey, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { KeyObject } from 'node:crypto';

const UINT64_MAX = 18_446_744_073_709_551_615n;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type PermitCryptoEnvironment = {
  HOST_AGENT_PERMIT_CRYPTO_ENABLED: boolean;
  HOST_AGENT_PERMIT_ACTIVE_KEY_ID?: string;
  HOST_AGENT_PERMIT_PRIVATE_KEY_FILE?: string;
  HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE?: string;
  HOST_AGENT_PERMIT_FORMAT_VERSION?: string;
  HOST_AGENT_PERMIT_MAX_TTL_SECONDS?: string;
};

export class PermitKeyConfigError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'PermitKeyConfigError';
    this.code = code;
  }
}

export type PermitCryptoConfig = {
  readonly formatVersion: 1;
  readonly activeSigningKeyId: string;
  readonly privateSigningKey: KeyObject;
  readonly verificationKeyRing: ReadonlyMap<string, KeyObject>;
  readonly maxPermitLifetimeSeconds: bigint;
};

type VerificationKeyFile = { keyId: string; publicKeyPem: string };

function exactObject(value: unknown, expectedKeys: readonly string[], code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PermitKeyConfigError(code);
  const object = value as Record<string, unknown>;
  const prototype = Object.getPrototypeOf(object);
  if (prototype !== Object.prototype && prototype !== null) throw new PermitKeyConfigError(code);
  const ownKeys = Reflect.ownKeys(object);
  if (ownKeys.some(key => typeof key !== 'string') || ownKeys.length !== expectedKeys.length
    || expectedKeys.some(key => !Object.hasOwn(object, key))) throw new PermitKeyConfigError(code);
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor)) throw new PermitKeyConfigError(code);
  }
  return object;
}

function validateKeyId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !KEY_ID.test(value)) throw new PermitKeyConfigError('PERMIT_KEY_ID_INVALID');
}

function parseVerificationRing(text: string): VerificationKeyFile[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new PermitKeyConfigError('PERMIT_KEY_RING_INVALID'); }
  const ring = exactObject(parsed, ['formatVersion', 'keys'], 'PERMIT_KEY_RING_INVALID');
  if (ring.formatVersion !== 1 || !Array.isArray(ring.keys) || ring.keys.length === 0) {
    throw new PermitKeyConfigError('PERMIT_KEY_RING_INVALID');
  }
  const seen = new Set<string>();
  return ring.keys.map(item => {
    const entry = exactObject(item, ['keyId', 'publicKeyPem'], 'PERMIT_KEY_RING_INVALID');
    validateKeyId(entry.keyId);
    if (seen.has(entry.keyId)) throw new PermitKeyConfigError('PERMIT_KEY_ID_DUPLICATE');
    seen.add(entry.keyId);
    if (typeof entry.publicKeyPem !== 'string' || !entry.publicKeyPem.includes('-----BEGIN PUBLIC KEY-----')
      || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(entry.publicKeyPem)) {
      throw new PermitKeyConfigError('PERMIT_PUBLIC_KEY_INVALID');
    }
    return { keyId: entry.keyId, publicKeyPem: entry.publicKeyPem };
  });
}

/** Loads keys only when the Host Agent permit capability is explicitly enabled. */
export function loadHostPermitCryptoConfig(environment: PermitCryptoEnvironment): PermitCryptoConfig {
  if (!environment.HOST_AGENT_PERMIT_CRYPTO_ENABLED) throw new PermitKeyConfigError('PERMIT_CRYPTO_DISABLED');
  const activeKeyId = environment.HOST_AGENT_PERMIT_ACTIVE_KEY_ID;
  const privateKeyFile = environment.HOST_AGENT_PERMIT_PRIVATE_KEY_FILE;
  const verificationKeysFile = environment.HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE;
  const formatVersion = environment.HOST_AGENT_PERMIT_FORMAT_VERSION;
  const maxTtlText = environment.HOST_AGENT_PERMIT_MAX_TTL_SECONDS;
  if (!activeKeyId || !privateKeyFile || !verificationKeysFile || !formatVersion || !maxTtlText) {
    throw new PermitKeyConfigError('PERMIT_CRYPTO_CONFIGURATION_MISSING');
  }
  validateKeyId(activeKeyId);
  if (formatVersion !== '1') throw new PermitKeyConfigError('PERMIT_FORMAT_VERSION_UNSUPPORTED');
  if (!/^[1-9][0-9]*$/.test(maxTtlText)) throw new PermitKeyConfigError('PERMIT_MAX_TTL_INVALID');
  const maxPermitLifetimeSeconds = BigInt(maxTtlText);
  if (maxPermitLifetimeSeconds > UINT64_MAX) throw new PermitKeyConfigError('PERMIT_MAX_TTL_INVALID');

  let privateKeyPem: string;
  let keyRingText: string;
  try {
    const metadata = statSync(privateKeyFile);
    if (process.platform !== 'win32' && (metadata.mode & 0o077) !== 0) {
      throw new PermitKeyConfigError('PERMIT_PRIVATE_KEY_FILE_PERMISSIONS');
    }
    privateKeyPem = readFileSync(privateKeyFile, 'utf8');
    keyRingText = readFileSync(verificationKeysFile, 'utf8');
  } catch (error) {
    if (error instanceof PermitKeyConfigError) throw error;
    throw new PermitKeyConfigError('PERMIT_KEY_FILE_UNAVAILABLE');
  }

  let privateSigningKey: KeyObject;
  try { privateSigningKey = createPrivateKey(privateKeyPem); }
  catch { throw new PermitKeyConfigError('PERMIT_PRIVATE_KEY_INVALID'); }
  if (privateSigningKey.asymmetricKeyType !== 'ed25519') {
    throw new PermitKeyConfigError('PERMIT_PRIVATE_KEY_TYPE_INVALID');
  }

  const entries = parseVerificationRing(keyRingText);
  const verificationKeyRing = new Map<string, KeyObject>();
  for (const entry of entries) {
    let publicKey: KeyObject;
    try { publicKey = createPublicKey(entry.publicKeyPem); }
    catch { throw new PermitKeyConfigError('PERMIT_PUBLIC_KEY_INVALID'); }
    if (publicKey.asymmetricKeyType !== 'ed25519') throw new PermitKeyConfigError('PERMIT_PUBLIC_KEY_TYPE_INVALID');
    verificationKeyRing.set(entry.keyId, publicKey);
  }

  const activePublicKey = verificationKeyRing.get(activeKeyId);
  if (!activePublicKey) throw new PermitKeyConfigError('PERMIT_ACTIVE_KEY_NOT_IN_RING');
  const derivedPublicKey = createPublicKey(privateSigningKey).export({ type: 'spki', format: 'der' });
  const configuredPublicKey = activePublicKey.export({ type: 'spki', format: 'der' });
  if (derivedPublicKey.length !== configuredPublicKey.length
    || !timingSafeEqual(derivedPublicKey, configuredPublicKey)) {
    throw new PermitKeyConfigError('PERMIT_ACTIVE_KEY_PAIR_MISMATCH');
  }

  return Object.freeze({
    formatVersion: 1 as const,
    activeSigningKeyId: activeKeyId,
    privateSigningKey,
    verificationKeyRing,
    maxPermitLifetimeSeconds,
  });
}

/**
 * Rotation guard for the future durable-grant caller. `protectedKeyIds` must
 * come from outstanding, still-valid HostLaunchGrant rows; this module does not
 * query the database or infer permit lifetimes.
 */
export function assertSafeVerificationKeyRotation(
  currentKeyIds: readonly string[],
  nextKeyIds: readonly string[],
  protectedKeyIds: readonly string[],
): void {
  const current = new Set(currentKeyIds);
  const next = new Set(nextKeyIds);
  if (current.size !== currentKeyIds.length || next.size !== nextKeyIds.length) {
    throw new PermitKeyConfigError('PERMIT_KEY_ID_DUPLICATE');
  }
  for (const keyId of protectedKeyIds) {
    if (!current.has(keyId)) throw new PermitKeyConfigError('PERMIT_ROTATION_STATE_INCONSISTENT');
    if (!next.has(keyId)) throw new PermitKeyConfigError('PERMIT_KEY_HAS_OUTSTANDING_PERMITS');
  }
}
