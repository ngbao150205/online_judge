import { createHash, X509Certificate } from 'node:crypto';
import { status } from '@grpc/grpc-js';
import type { ServerDuplexStream, ServerUnaryCall } from '@grpc/grpc-js';
import type { WorkerControlFrame } from './worker-types.js';

export type WorkerPoolName = 'BUILD' | 'INTERACTIVE' | 'CHECKER';

export class WorkerAuthError extends Error {
  constructor(message: string, readonly grpcStatus = status.UNAUTHENTICATED) { super(message); }
}

export function authenticatedCertificate(call: ServerDuplexStream<WorkerControlFrame, unknown> | ServerUnaryCall<unknown, unknown>): X509Certificate {
  const peer = call.getAuthContext()?.sslPeerCertificate;
  if (!peer?.raw?.length) throw new WorkerAuthError('Authenticated client certificate is required');
  try {
    const certificate = new X509Certificate(peer.raw);
    const now = Date.now();
    if (Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) <= now) {
      throw new WorkerAuthError('Client certificate is not currently valid');
    }
    return certificate;
  } catch (error) {
    if (error instanceof WorkerAuthError) throw error;
    throw new WorkerAuthError('Client certificate is invalid');
  }
}

export function certificateFingerprint(certificate: X509Certificate): string {
  return createHash('sha256').update(certificate.raw).digest('hex');
}

export function certificateWorkerUri(certificate: X509Certificate): string | undefined {
  const matches = [...(certificate.subjectAltName ?? '').matchAll(/(?:^|,\s*)URI:([^,]+)/g)];
  return matches.length === 1 ? matches[0]?.[1] : undefined;
}

export function canonicalWorkerUri(trustDomain: string, workerId: string, pool: WorkerPoolName): string {
  return `spiffe://${trustDomain}/worker/${workerId}/pool/${pool}`;
}
