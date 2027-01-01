import { createServer, type Server } from 'node:https';
import { X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { env } from '../../config/env.js';
import prisma from '../../config/db.js';
import { loadHostPermitCryptoConfig } from '../../security/host-agent/key-config.js';
import { loadHostPermitV2CryptoConfig } from '../../security/host-agent/key-config-v2.js';
import {
  activateHostAgent, authorizeWorkspace, heartbeatHostAgent, HostAgentError,
  registerHostAgent, type HostAgentPrincipal, type HostAgentSettings,
} from './registration.service.js';
import { consumeHostLaunchGrant, issueHostLaunchGrant, settleHostLaunchGrant, settlePregrantWorkspace, type GrantSettings } from './launch-grant.service.js';
import { acknowledgeHostAgentCommand, pollHostAgentCommands, reportHostAgentCommandSettlement } from './command.service.js';
import { reconcileReportedHostAgentSettlements } from './settlement-reconciler.js';
import { parseStrictJson, StrictJsonError } from './strict-json.js';

const UUID = z.string().uuid();
const OPAQUE = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const DECIMAL = z.string().regex(/^(0|[1-9][0-9]*)$/).max(19);
const HEX256 = z.string().regex(/^[a-f0-9]{64}$/);
const CANONICAL_UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const POSITIVE_DECIMAL = z.string().regex(/^[1-9][0-9]*$/).max(19);
const registrationSchema = z.object({ requestId: OPAQUE, agentInstanceId: UUID, hostBootId: UUID }).strict();
const activationSchema = z.object({ requestId: OPAQUE, agentInstanceId: UUID, hostBootId: UUID, expectedFencingEpoch: DECIMAL, reconciliationReady: z.literal(true) }).strict();
const heartbeatSchema = z.object({ agentInstanceId: UUID, hostBootId: UUID, fencingEpoch: DECIMAL, sequence: DECIMAL }).strict();
const authorizationSchema = z.object({
  requestId: OPAQUE, agentInstanceId: UUID, hostBootId: UUID, fencingEpoch: DECIMAL,
  executionId: UUID, buildJobId: UUID, buildAttemptId: UUID, generation: DECIMAL,
  workerId: OPAQUE, workerBootId: OPAQUE, leaseId: OPAQUE, leaseToken: z.string().min(16).max(512),
  resourcePolicyId: OPAQUE, policyDigest: HEX256,
}).strict();
const grantIssueSchema = z.object({
  requestId: OPAQUE, workspaceAuthorizationId: CANONICAL_UUID, agentInstanceId: CANONICAL_UUID, hostBootId: CANONICAL_UUID,
  fencingEpoch: POSITIVE_DECIMAL, executionId: CANONICAL_UUID, buildJobId: CANONICAL_UUID, buildAttemptId: CANONICAL_UUID,
  generation: POSITIVE_DECIMAL, workerId: OPAQUE, workerBootId: OPAQUE, leaseId: OPAQUE, leaseToken: z.string().min(16).max(512),
}).strict();
const commandsPollSchema = z.object({
  agentInstanceId: CANONICAL_UUID, hostBootId: CANONICAL_UUID, fencingEpoch: POSITIVE_DECIMAL,
  afterCursor: DECIMAL.optional(), limit: z.number().int().min(1).max(100).optional(),
}).strict();
const commandAckSchema = z.object({
  agentInstanceId: CANONICAL_UUID, hostBootId: CANONICAL_UUID, fencingEpoch: POSITIVE_DECIMAL,
}).strict();
const commandSettlementReportSchema = z.object({
  agentInstanceId: CANONICAL_UUID, hostBootId: CANONICAL_UUID, fencingEpoch: POSITIVE_DECIMAL,
  evidenceDigestHex: HEX256, evidenceReference: OPAQUE.optional(),
  resourceCleanupVerified: z.boolean().optional(),
}).strict();
const grantSettleSchema = z.object({
  agentInstanceId: CANONICAL_UUID, hostBootId: CANONICAL_UUID, fencingEpoch: POSITIVE_DECIMAL,
  evidenceDigestHex: HEX256, evidenceReference: OPAQUE,
  releaseReason: z.enum(['BUILD_COMPLETE', 'BUILD_FAILED', 'CANCELLED', 'RECOVERY']),
}).strict();
const pregrantSettlementSchema = z.object({
  agentInstanceId: CANONICAL_UUID, hostBootId: CANONICAL_UUID, fencingEpoch: POSITIVE_DECIMAL,
  executionId: CANONICAL_UUID, buildJobId: CANONICAL_UUID, buildAttemptId: CANONICAL_UUID, generation: POSITIVE_DECIMAL,
  workspaceAuthorizationId: CANONICAL_UUID, workspaceId: CANONICAL_UUID, workerId: OPAQUE, cleanupReference: OPAQUE,
}).strict();
const grantConsumeSchema = z.object({
  requestId: OPAQUE, agentInstanceId: CANONICAL_UUID, hostBootId: CANONICAL_UUID, fencingEpoch: POSITIVE_DECIMAL,
  workspaceAuthorizationId: CANONICAL_UUID, executionId: CANONICAL_UUID, buildJobId: CANONICAL_UUID,
  buildAttemptId: CANONICAL_UUID, generation: POSITIVE_DECIMAL, workspaceId: CANONICAL_UUID, permitDigestHex: HEX256,
}).strict();

export type HostAgentPrivateServerHandle = { address: AddressInfo; close(): Promise<void> };
export type PrivateHostAgentServerSettings = HostAgentSettings & { host: string; port: number; caFile: string; certFile: string; keyFile: string; hostTrustDomain: string; grantSettings?: GrantSettings };

function safeHostIdentity(cert: X509Certificate, trustDomain: string): { hostId: string; identity: string } | null {
  const sans = cert.subjectAltName?.split(/, (?=(?:URI|DNS|IP Address):)/).filter(value => value.startsWith('URI:')) ?? [];
  if (sans.length !== 1) return null;
  const uri = sans[0]!.slice(4);
  const prefix = `spiffe://${trustDomain}/host-agent/`;
  if (!uri.startsWith(prefix)) return null;
  const encoded = uri.slice(prefix.length);
  if (!encoded || encoded.includes('/') || encoded.includes('%2f') || encoded.includes('%2F')) return null;
  try {
    const host = decodeURIComponent(encoded);
    return host.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(host) ? { hostId: host, identity: uri } : null;
  } catch { return null; }
}

type DerNode = { tag: number; valueStart: number; end: number };
function readDerNode(bytes: Buffer, offset: number, parentEnd: number): DerNode | null {
  if (offset + 2 > parentEnd || parentEnd > bytes.length) return null;
  const tag = bytes[offset]!;
  let length = bytes[offset + 1]!;
  let cursor = offset + 2;
  if ((length & 0x80) !== 0) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || cursor + count > parentEnd) return null;
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + bytes[cursor++]!;
    if (length < 128) return null;
  }
  const end = cursor + length;
  return end <= parentEnd ? { tag, valueStart: cursor, end } : null;
}

function hasClientAuthExtendedKeyUsage(cert: X509Certificate): boolean {
  const der = cert.raw;
  const outer = readDerNode(der, 0, der.length);
  if (!outer || outer.tag !== 0x30) return false;
  const tbs = readDerNode(der, outer.valueStart, outer.end);
  if (!tbs || tbs.tag !== 0x30) return false;
  let cursor = tbs.valueStart;
  while (cursor < tbs.end) {
    const field = readDerNode(der, cursor, tbs.end);
    if (!field) return false;
    cursor = field.end;
    if (field.tag !== 0xa3) continue;
    const extensionSequence = readDerNode(der, field.valueStart, field.end);
    if (!extensionSequence || extensionSequence.tag !== 0x30) return false;
    let extensionCursor = extensionSequence.valueStart;
    while (extensionCursor < extensionSequence.end) {
      const extension = readDerNode(der, extensionCursor, extensionSequence.end);
      if (!extension || extension.tag !== 0x30) return false;
      extensionCursor = extension.end;
      let itemCursor = extension.valueStart;
      const oid = readDerNode(der, itemCursor, extension.end);
      if (!oid || oid.tag !== 0x06) return false;
      const isExtendedKeyUsage = der.subarray(oid.valueStart, oid.end).equals(Buffer.from([0x55, 0x1d, 0x25]));
      itemCursor = oid.end;
      const next = readDerNode(der, itemCursor, extension.end);
      if (next?.tag === 0x01) itemCursor = next.end;
      const value = readDerNode(der, itemCursor, extension.end);
      if (!value || value.tag !== 0x04) return false;
      if (!isExtendedKeyUsage) continue;
      const inner = der.subarray(value.valueStart, value.end);
      const ekuSequence = readDerNode(inner, 0, inner.length);
      if (!ekuSequence || ekuSequence.tag !== 0x30) return false;
      let ekuCursor = ekuSequence.valueStart;
      while (ekuCursor < ekuSequence.end) {
        const eku = readDerNode(inner, ekuCursor, ekuSequence.end);
        if (!eku || eku.tag !== 0x06) return false;
        if (inner.subarray(eku.valueStart, eku.end).equals(Buffer.from([0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x02]))) return true;
        ekuCursor = eku.end;
      }
      return false;
    }
    return false;
  }
  return false;
}

function response(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(bytes.byteLength), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(bytes);
}

async function readJson(req: import('node:http').IncomingMessage): Promise<unknown> {
  const contentType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') throw new HostAgentError(415, 'CONTENT_TYPE_UNSUPPORTED');
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 64 * 1024) throw new HostAgentError(413, 'REQUEST_TOO_LARGE');
    chunks.push(bytes);
  }
  try { return parseStrictJson(Buffer.concat(chunks)); }
  catch (error) { if (error instanceof StrictJsonError) throw new HostAgentError(400, 'JSON_INVALID'); throw error; }
}

function exactPrincipal(req: IncomingMessage, settings: PrivateHostAgentServerSettings): HostAgentPrincipal {
  const socket = req.socket as import('node:tls').TLSSocket;
  if (!socket.authorized) throw new HostAgentError(401, 'CLIENT_CERTIFICATE_REQUIRED');
  const peer = socket.getPeerCertificate(true);
  if (!peer?.raw) throw new HostAgentError(401, 'CLIENT_CERTIFICATE_REQUIRED');
  const cert = new X509Certificate(peer.raw);
  if (!hasClientAuthExtendedKeyUsage(cert)) throw new HostAgentError(403, 'HOST_CERTIFICATE_EKU_INVALID');
  const identity = safeHostIdentity(cert, settings.hostTrustDomain);
  if (!identity) throw new HostAgentError(403, 'HOST_CERTIFICATE_SAN_INVALID');
  const fingerprint = cert.fingerprint256.replaceAll(':', '').toLowerCase();
  const now = Date.now();
  if (Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) <= now) throw new HostAgentError(403, 'HOST_CERTIFICATE_EXPIRED');
  return { hostId: identity.hostId, certificateIdentity: identity.identity, certificateFingerprint: fingerprint };
}

export async function createHostAgentPrivateServer(settings: PrivateHostAgentServerSettings): Promise<Server> {
  const [ca, cert, key] = await Promise.all([readFile(settings.caFile), readFile(settings.certFile), readFile(settings.keyFile)]);
  // Parse key/certificate material during startup so an invalid TLS setup fails closed.
  createSecureContext({ ca, cert, key, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' });
  const server = createServer({ ca, cert, key, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', sessionTimeout: 0 }, async (req, res) => {
    if (req.method !== 'POST') return response(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    const paths: Record<string, { schema: z.ZodType; run: (principal: HostAgentPrincipal, body: never) => Promise<unknown> }> = {
      '/internal/host-agent/v1/registration/register': { schema: registrationSchema, run: (p, b) => registerHostAgent(p, b, settings) },
      '/internal/host-agent/v1/registration/activate': { schema: activationSchema, run: (p, b) => activateHostAgent(p, b, settings) },
      '/internal/host-agent/v1/registration/heartbeat': { schema: heartbeatSchema, run: (p, b) => heartbeatHostAgent(p, b, settings) },
      '/internal/host-agent/v1/workspaces/settle-pregrant': { schema: pregrantSettlementSchema, run: (p, b) => settlePregrantWorkspace(p, b, settings) },
      '/internal/host-agent/v1/workspaces/authorize': { schema: authorizationSchema, run: (p, b) => authorizeWorkspace(p, b, settings) },
      '/internal/host-agent/v1/commands/poll': { schema: commandsPollSchema, run: (p, b) => pollHostAgentCommands(p, b, settings) },
    };
    let consumeGrantId: string | null = null;
    let requestPath: string | undefined;
    try { requestPath = req.url ? new URL(req.url, 'https://host-agent.invalid').pathname : undefined; } catch { requestPath = undefined; }
    if (requestPath && settings.grantSettings && requestPath === '/internal/host-agent/v1/launch-grants') {
      paths[requestPath] = { schema: grantIssueSchema, run: (p, b) => issueHostLaunchGrant(p, b, settings.grantSettings!) };
    }
    const consumeMatch = requestPath?.match(/^\/internal\/host-agent\/v1\/launch-grants\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/consume$/);
    if (consumeMatch && settings.grantSettings) {
      consumeGrantId = consumeMatch[1]!;
      paths[requestPath!] = { schema: grantConsumeSchema, run: (p, b) => consumeHostLaunchGrant(p, consumeGrantId!, b, settings.grantSettings!) };
    }
    const settleMatch = requestPath?.match(/^\/internal\/host-agent\/v1\/launch-grants\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/settle$/);
    if (settleMatch && settings.grantSettings) {
      const settleGrantId = settleMatch[1]!;
      paths[requestPath!] = { schema: grantSettleSchema, run: (p, b) => settleHostLaunchGrant(p, settleGrantId, b, settings.grantSettings!) };
    }
    const ackMatch = requestPath?.match(/^\/internal\/host-agent\/v1\/commands\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/ack$/);
    if (ackMatch) {
      const ackCommandId = ackMatch[1]!;
      paths[requestPath!] = { schema: commandAckSchema, run: (p, b) => acknowledgeHostAgentCommand(p, ackCommandId, b, settings) };
    }
    const settlementReportMatch = requestPath?.match(/^\/internal\/host-agent\/v1\/commands\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/settlement-report$/);
    if (settlementReportMatch) {
      const reportCommandId = settlementReportMatch[1]!;
      paths[requestPath!] = { schema: commandSettlementReportSchema, run: (p, b) => reportHostAgentCommandSettlement(p, reportCommandId, b, settings) };
    }
    const route = requestPath ? paths[requestPath] : undefined;
    if (!route) return response(res, 404, { error: 'NOT_FOUND' });
    try {
      const principal = exactPrincipal(req, settings);
      const body = route.schema.safeParse(await readJson(req));
      if (!body.success) return response(res, 400, { error: 'REQUEST_INVALID' });
      const result = await route.run(principal, body.data as never);
      return response(res, 200, { data: result });
    } catch (error) {
      if (error instanceof HostAgentError) return response(res, error.status, { error: error.code });
      const errObj = error instanceof Error ? (error as Error & { code?: unknown }) : null;
      console.error(JSON.stringify({
        level: 'error',
        event: 'host_agent_private_request_failed',
        code: 'HOST_AGENT_REQUEST_FAILED',
        errorName: errObj?.name ?? typeof error,
        errorCode: typeof errObj?.code === 'string' ? errObj.code : undefined,
      }));
      return response(res, 500, { error: 'HOST_AGENT_REQUEST_FAILED' });
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

export async function startHostAgentPrivateServer(): Promise<HostAgentPrivateServerHandle | null> {
  if (!env.HOST_AGENT_API_ENABLED) return null;
  const [hostCa, workerCa] = await Promise.all([readFile(env.HOST_AGENT_API_CA_FILE!), readFile(env.WORKER_GRPC_CA_FILE!)]);
  const fingerprints = (bundle: Buffer): Set<string> => {
    const certs = [...bundle.toString('utf8').matchAll(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)];
    if (certs.length === 0) throw new Error('HOST_AGENT_CA_BUNDLE_INVALID');
    return new Set(certs.map(match => new X509Certificate(match[0]).fingerprint256.replaceAll(':', '').toLowerCase()));
  };
  const workerFingerprints = fingerprints(workerCa);
  if ([...fingerprints(hostCa)].some(fingerprint => workerFingerprints.has(fingerprint))) throw new Error('HOST_AGENT_CA_MUST_BE_SEPARATE_FROM_WORKER_CA');
  let grantSettings: GrantSettings | undefined;
  if (env.HOST_AGENT_PERMIT_CRYPTO_ENABLED) {
    const jhlp1 = loadHostPermitCryptoConfig({
      HOST_AGENT_PERMIT_CRYPTO_ENABLED: true,
      HOST_AGENT_PERMIT_ACTIVE_KEY_ID: env.HOST_AGENT_PERMIT_ACTIVE_KEY_ID,
      HOST_AGENT_PERMIT_PRIVATE_KEY_FILE: env.HOST_AGENT_PERMIT_PRIVATE_KEY_FILE,
      HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE: env.HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE,
      HOST_AGENT_PERMIT_FORMAT_VERSION: env.HOST_AGENT_PERMIT_FORMAT_VERSION,
      HOST_AGENT_PERMIT_MAX_TTL_SECONDS: env.HOST_AGENT_PERMIT_MAX_TTL_SECONDS,
    });
    const permitV2 = loadHostPermitV2CryptoConfig({
      HOST_AGENT_PERMIT_V2_ACTIVE_KEY_ID: env.HOST_AGENT_PERMIT_V2_ACTIVE_KEY_ID,
      HOST_AGENT_PERMIT_V2_PRIVATE_KEY_FILE: env.HOST_AGENT_PERMIT_V2_PRIVATE_KEY_FILE,
      HOST_AGENT_PERMIT_V2_VERIFICATION_KEYS_FILE: env.HOST_AGENT_PERMIT_V2_VERIFICATION_KEYS_FILE,
      HOST_AGENT_PERMIT_V2_MAX_TTL_SECONDS: env.HOST_AGENT_PERMIT_V2_MAX_TTL_SECONDS,
    }, [...jhlp1.verificationKeyRing.keys()]);
    grantSettings = { db: prisma, buildLeaseHmacKey: env.WORKER_BUILD_LEASE_HMAC_KEY, buildLeaseHmacKeyVersion: env.WORKER_BUILD_LEASE_HMAC_KEY_VERSION,
      grantTtlSeconds: Number(env.HOST_AGENT_PERMIT_V2_MAX_TTL_SECONDS), permitV2 };
  }
  const server = await createHostAgentPrivateServer({
    db: prisma,
    host: env.HOST_AGENT_API_HOST!, port: env.HOST_AGENT_API_PORT,
    caFile: env.HOST_AGENT_API_CA_FILE!, certFile: env.HOST_AGENT_API_TLS_CERT_FILE!, keyFile: env.HOST_AGENT_API_TLS_KEY_FILE!,
    hostTrustDomain: env.HOST_AGENT_API_TRUST_DOMAIN!, workerTrustDomain: env.WORKER_GRPC_TRUST_DOMAIN ?? '',
    leaseSeconds: env.HOST_AGENT_API_LEASE_SECONDS, authorizationSeconds: env.HOST_AGENT_API_AUTHORIZATION_SECONDS,
    backendInstanceId: process.env.BACKEND_INSTANCE_ID ?? 'backend-private-api',
    buildLeaseHmacKey: env.WORKER_BUILD_LEASE_HMAC_KEY,
    buildLeaseHmacKeyVersion: env.WORKER_BUILD_LEASE_HMAC_KEY_VERSION,
    grantSettings,
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(env.HOST_AGENT_API_PORT, env.HOST_AGENT_API_HOST!, () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('HOST_AGENT_PRIVATE_LISTENER_ADDRESS_INVALID');
  let closed = false;
  let reconciling = false;
  let inflightReconcile: Promise<void> | null = null;
  const hostAgentSettings: HostAgentSettings = {
    db: prisma,
    leaseSeconds: env.HOST_AGENT_API_LEASE_SECONDS,
    authorizationSeconds: env.HOST_AGENT_API_AUTHORIZATION_SECONDS,
    workerTrustDomain: env.WORKER_GRPC_TRUST_DOMAIN ?? '',
    backendInstanceId: process.env.BACKEND_INSTANCE_ID ?? 'backend-private-api',
    buildLeaseHmacKey: env.WORKER_BUILD_LEASE_HMAC_KEY,
    buildLeaseHmacKeyVersion: env.WORKER_BUILD_LEASE_HMAC_KEY_VERSION,
  };
  const runReconcile = (): Promise<void> => {
    if (closed || reconciling) return Promise.resolve();
    reconciling = true;
    const task = reconcileReportedHostAgentSettlements(hostAgentSettings)
      .then(result => {
        if (result.failed.length > 0) {
          console.warn('[HostAgent] settlement reconcile failures:', result.failed);
        }
      })
      .catch(() => {
        console.error('[HostAgent] settlement reconcile error');
      })
      .finally(() => {
        reconciling = false;
        inflightReconcile = null;
      });
    inflightReconcile = task;
    return task;
  };
  const reconcileTimer = setInterval(() => { void runReconcile(); }, 2_000);
  reconcileTimer.unref();
  void runReconcile();
  return {
    address,
    close: async () => {
      if (closed) return;
      closed = true;
      clearInterval(reconcileTimer);
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (inflightReconcile) await inflightReconcile;
    },
  };
}
