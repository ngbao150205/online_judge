import { createHash, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import prisma from '../config/db.js';
import { canonicalWorkerUri, certificateWorkerUri, type WorkerPoolName } from '../grpc/worker-auth.js';

type ProvisionDocument = {
  workerId: string; stableHostIdentity: string; pool: WorkerPoolName; profile: string;
  certificateKeyRef: string; certificateFile: string; capabilities: string[]; resourceCapacity: Record<string, number>;
};

async function main() {
  const [operation, documentPath] = process.argv.slice(2);
  if (!['provision', 'rotate', 'disable'].includes(operation ?? '') || !documentPath) {
    throw new Error('Usage: node dist/src/workers/provision-worker.entry.js provision|rotate|disable <worker.json>');
  }
  const input = JSON.parse(await readFile(documentPath, 'utf8')) as ProvisionDocument;
  if (!input.workerId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.workerId) || !input.stableHostIdentity || !input.profile || !input.certificateKeyRef) throw new Error('Worker identity fields are required');
  const pool = input.pool;
  if (!['BUILD', 'INTERACTIVE', 'CHECKER'].includes(pool)) throw new Error('Worker pool is invalid');
  if (operation === 'disable') {
    await prisma.$transaction(async tx => {
      const rows = await tx.$queryRaw<Array<{ workerId: string }>>`SELECT "workerId" FROM "worker_registrations" WHERE "workerId" = ${input.workerId} FOR UPDATE`;
      if (!rows.length) throw new Error('Worker is not provisioned');
      await tx.$executeRaw`UPDATE "worker_registrations" SET "status"='DISABLED', "draining"=true, "connectionEpoch"="connectionEpoch"+1, "ownerBackendId"=NULL, "ownerLeaseUntil"=NULL, "updatedAt"=clock_timestamp() WHERE "workerId"=${input.workerId}`;
    });
    return;
  }
  const trustDomain = process.env.WORKER_GRPC_TRUST_DOMAIN?.trim();
  if (!trustDomain || !/^[a-z0-9.-]+(?::[0-9]+)?$/.test(trustDomain)) throw new Error('WORKER_GRPC_TRUST_DOMAIN is invalid');
  const certBytes = await readFile(input.certificateFile);
  const certificate = new X509Certificate(certBytes);
  const certificateIdentity = canonicalWorkerUri(trustDomain, input.workerId, pool);
  if (certificateWorkerUri(certificate) !== certificateIdentity) throw new Error('Certificate URI SAN does not match worker identity');
  if (Date.parse(certificate.validTo) <= Date.now() || Date.parse(certificate.validFrom) > Date.now()) throw new Error('Certificate is outside its validity period');
  const fingerprint = createHash('sha256').update(certificate.raw).digest('hex');
  if (!Array.isArray(input.capabilities) || !input.resourceCapacity || typeof input.resourceCapacity !== 'object' || Array.isArray(input.resourceCapacity)) throw new Error('Worker capabilities and resourceCapacity are required');
  if (input.capabilities.length > 64 || input.capabilities.some(value => typeof value !== 'string' || value.length > 128)
    || Object.keys(input.resourceCapacity).length === 0 || Object.values(input.resourceCapacity).some(value => !Number.isSafeInteger(value) || value < 0)
    || JSON.stringify(input.resourceCapacity).length > 4096) throw new Error('Worker capabilities or resourceCapacity exceed safe bounds');
  if (operation === 'provision') {
    await prisma.$executeRaw`INSERT INTO "worker_registrations" ("workerId","stableHostIdentity","pool","profile","certificateIdentity","certificateKeyRef","certificateFingerprint","bootId","ownerBackendId","connectionEpoch","ownerLeaseUntil","reconciliationReady","heartbeatSequence","lastHeartbeatAt","renewalSequence","capabilities","resourceCapacity","status","draining","createdAt","updatedAt") VALUES (${input.workerId},${input.stableHostIdentity},${pool}::"WorkerPool",${input.profile},${certificateIdentity},${input.certificateKeyRef},${fingerprint},NULL,NULL,0,NULL,false,0,NULL,0,${JSON.stringify(input.capabilities)}::jsonb,${JSON.stringify(input.resourceCapacity)}::jsonb,'OFFLINE',false,clock_timestamp(),clock_timestamp())`;
    return;
  }
  await prisma.$transaction(async tx => {
    const rows = await tx.$queryRaw<Array<{ status: string; stableHostIdentity: string; pool: string }>>`SELECT "status"::text,"stableHostIdentity","pool"::text FROM "worker_registrations" WHERE "workerId"=${input.workerId} FOR UPDATE`;
    const row = rows[0];
    if (!row) throw new Error('Worker is not provisioned');
    if (row.status !== 'DRAINING') throw new Error('Certificate rotation requires Worker status DRAINING');
    if (row.stableHostIdentity !== input.stableHostIdentity || row.pool !== pool) throw new Error('Rotation cannot change stable host identity or pool');
    const reservations = await tx.$queryRaw<Array<{ count: bigint }>>`SELECT count(*)::bigint AS count FROM "execution_reservations" WHERE "workerId"=${input.workerId} AND "status" IN ('RESERVED','CLAIMED')`;
    if (reservations[0]!.count !== 0n) throw new Error('Certificate rotation is blocked while execution reservations are live');
    await tx.$executeRaw`UPDATE "worker_registrations" SET "certificateIdentity"=${certificateIdentity},"certificateKeyRef"=${input.certificateKeyRef},"certificateFingerprint"=${fingerprint},"bootId"=NULL,"ownerBackendId"=NULL,"ownerLeaseUntil"=NULL,"connectionEpoch"="connectionEpoch"+1,"heartbeatSequence"=0,"renewalSequence"=0,"status"='OFFLINE',"draining"=false,"updatedAt"=clock_timestamp() WHERE "workerId"=${input.workerId}`;
  });
}

main().catch(error => { console.error(`Worker provisioning failed: ${error instanceof Error ? error.message : 'unknown error'}`); process.exitCode = 1; }).finally(async () => { await prisma.$disconnect(); });
