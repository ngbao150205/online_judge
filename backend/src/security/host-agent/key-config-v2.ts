import { createPrivateKey, createPublicKey, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { KeyObject } from 'node:crypto';
import type { PermitV2SigningConfig } from './permit-crypto-v2.js';

const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UINT64_MAX = 18_446_744_073_709_551_615n;

export type PermitV2KeyEnvironment = {
  HOST_AGENT_PERMIT_V2_ACTIVE_KEY_ID?: string;
  HOST_AGENT_PERMIT_V2_PRIVATE_KEY_FILE?: string;
  HOST_AGENT_PERMIT_V2_VERIFICATION_KEYS_FILE?: string;
  HOST_AGENT_PERMIT_V2_MAX_TTL_SECONDS?: string;
};

export class PermitV2KeyConfigError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; this.name = 'PermitV2KeyConfigError'; }
}

function exact(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PermitV2KeyConfigError('PERMIT_V2_KEY_RING_INVALID');
  const obj = value as Record<string, unknown>;
  if (Reflect.ownKeys(obj).length !== keys.length || keys.some(key => !Object.hasOwn(obj, key))) throw new PermitV2KeyConfigError('PERMIT_V2_KEY_RING_INVALID');
  return obj;
}

export function loadHostPermitV2CryptoConfig(env: PermitV2KeyEnvironment, jhlp1KeyIds: readonly string[] = []): PermitV2SigningConfig {
  const keyId = env.HOST_AGENT_PERMIT_V2_ACTIVE_KEY_ID;
  const privatePath = env.HOST_AGENT_PERMIT_V2_PRIVATE_KEY_FILE;
  const ringPath = env.HOST_AGENT_PERMIT_V2_VERIFICATION_KEYS_FILE;
  const ttlText = env.HOST_AGENT_PERMIT_V2_MAX_TTL_SECONDS;
  if (!keyId || !privatePath || !ringPath || !ttlText) throw new PermitV2KeyConfigError('PERMIT_V2_CONFIGURATION_MISSING');
  if (!KEY_ID.test(keyId) || jhlp1KeyIds.includes(keyId)) throw new PermitV2KeyConfigError('PERMIT_V2_KEY_ID_INVALID_OR_REUSED');
  if (!/^[1-9][0-9]*$/.test(ttlText) || BigInt(ttlText) > UINT64_MAX) throw new PermitV2KeyConfigError('PERMIT_V2_MAX_TTL_INVALID');
  let privatePem: string; let ringText: string;
  try {
    const st = statSync(privatePath);
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) throw new PermitV2KeyConfigError('PERMIT_V2_PRIVATE_KEY_FILE_PERMISSIONS');
    privatePem = readFileSync(privatePath, 'utf8'); ringText = readFileSync(ringPath, 'utf8');
  } catch (error) {
    if (error instanceof PermitV2KeyConfigError) throw error;
    throw new PermitV2KeyConfigError('PERMIT_V2_KEY_FILE_UNAVAILABLE');
  }
  let privateKey: KeyObject;
  try { privateKey = createPrivateKey(privatePem); } catch { throw new PermitV2KeyConfigError('PERMIT_V2_PRIVATE_KEY_INVALID'); }
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new PermitV2KeyConfigError('PERMIT_V2_PRIVATE_KEY_TYPE_INVALID');
  let parsed: unknown;
  try { parsed = JSON.parse(ringText); } catch { throw new PermitV2KeyConfigError('PERMIT_V2_KEY_RING_INVALID'); }
  const ring = exact(parsed, ['formatVersion', 'keys']);
  if (ring.formatVersion !== 2 || !Array.isArray(ring.keys) || ring.keys.length === 0) throw new PermitV2KeyConfigError('PERMIT_V2_KEY_RING_INVALID');
  const verificationKeyRing = new Map<string, KeyObject>();
  for (const raw of ring.keys) {
    const entry = exact(raw, ['keyId', 'publicKeyPem']);
    if (typeof entry.keyId !== 'string' || !KEY_ID.test(entry.keyId) || jhlp1KeyIds.includes(entry.keyId) || verificationKeyRing.has(entry.keyId)) throw new PermitV2KeyConfigError('PERMIT_V2_KEY_ID_INVALID_OR_REUSED');
    if (typeof entry.publicKeyPem !== 'string' || !entry.publicKeyPem.includes('-----BEGIN PUBLIC KEY-----') || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(entry.publicKeyPem)) throw new PermitV2KeyConfigError('PERMIT_V2_PUBLIC_KEY_INVALID');
    let key: KeyObject;
    try { key = createPublicKey(entry.publicKeyPem); } catch { throw new PermitV2KeyConfigError('PERMIT_V2_PUBLIC_KEY_INVALID'); }
    if (key.asymmetricKeyType !== 'ed25519') throw new PermitV2KeyConfigError('PERMIT_V2_PUBLIC_KEY_TYPE_INVALID');
    verificationKeyRing.set(entry.keyId, key);
  }
  const active = verificationKeyRing.get(keyId);
  if (!active) throw new PermitV2KeyConfigError('PERMIT_V2_ACTIVE_KEY_NOT_IN_RING');
  const derived = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const configured = active.export({ type: 'spki', format: 'der' });
  if (derived.length !== configured.length || !timingSafeEqual(derived, configured)) throw new PermitV2KeyConfigError('PERMIT_V2_ACTIVE_KEY_PAIR_MISMATCH');
  return Object.freeze({ activeSigningKeyId: keyId, privateSigningKey: privateKey, verificationKeyRing, maxPermitLifetimeSeconds: BigInt(ttlText) });
}
