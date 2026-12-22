import { status } from '@grpc/grpc-js';
import type { X509Certificate } from 'node:crypto';
import {
  canonicalWorkerUri, certificateFingerprint, certificateWorkerUri, type WorkerPoolName,
  WorkerAuthError,
} from './worker-auth.js';
import prisma from '../config/db.js';
import { registerProvisionedWorker, WorkerRegistryError } from './worker-registry.persistence.js';

const poolByWire = new Map<string | number, WorkerPoolName>([
  ['BUILD', 'BUILD'], ['INTERACTIVE', 'INTERACTIVE'], ['CHECKER', 'CHECKER'], [1, 'BUILD'], [2, 'INTERACTIVE'], [3, 'CHECKER'],
]);

export type RegistrationSettings = { trustDomain: string; backendInstanceId: string; leaseSeconds: number; db?: typeof prisma };

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\r\n\0]/.test(value);
}

function capacityFrom(value: Record<string, unknown> | undefined): Record<string, number> {
  if (!value) throw new WorkerAuthError('Worker capacity is required', status.INVALID_ARGUMENT);
  const output: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'boolean') continue;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new WorkerAuthError('Worker capacity is invalid', status.INVALID_ARGUMENT);
    output[key] = parsed;
  }
  return output;
}

export async function registerWorker(input: Record<string, unknown>, certificate: X509Certificate, settings: RegistrationSettings, db: typeof prisma = prisma) {
  const pool = poolByWire.get(input.pool as string | number);
  if (!pool || !validText(input.workerId, 128) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(input.workerId)) || !validText(input.bootId, 128)
    || !validText(input.stableHostIdentity, 256) || !validText(input.profile, 128)
    || !validText(input.requestId, 128) || Number(input.protocolMajor) !== 1
    || Number(input.minMinor ?? 0) > 0 || Number(input.maxMinor ?? 0) < 0 || Number(input.minMinor ?? 0) > Number(input.maxMinor ?? 0)
    || !/^[a-z0-9.-]+(?::[0-9]+)?$/.test(settings.trustDomain)) {
    throw new WorkerAuthError('Worker registration payload is invalid or protocol is unsupported', status.INVALID_ARGUMENT);
  }
  const uri = certificateWorkerUri(certificate);
  const expectedUri = canonicalWorkerUri(settings.trustDomain, input.workerId, pool);
  if (uri !== expectedUri) throw new WorkerAuthError('Client certificate URI SAN does not match worker identity');
  const capabilities = input.capabilities;
  if (!Array.isArray(capabilities) || capabilities.length > 64
    || capabilities.some(value => !validText(value, 128))) throw new WorkerAuthError('Worker capabilities are invalid', status.INVALID_ARGUMENT);

  try {
    return await registerProvisionedWorker({
      workerId: input.workerId, bootId: input.bootId, pool, stableHostIdentity: input.stableHostIdentity,
      profile: input.profile, certificateIdentity: uri, fingerprint: certificateFingerprint(certificate),
      capabilities: capabilities as string[], capacity: capacityFrom(input.capacity as Record<string, unknown> | undefined),
    }, settings.backendInstanceId, settings.leaseSeconds, settings.db ?? db);
  } catch (error) {
    if (error instanceof WorkerRegistryError) {
      const code = error.code === 'NOT_FOUND' ? status.NOT_FOUND : error.code === 'OWNER_LEASE' ? status.RESOURCE_EXHAUSTED : status.PERMISSION_DENIED;
      throw new WorkerAuthError(error.message, code);
    }
    throw error;
  }
}
