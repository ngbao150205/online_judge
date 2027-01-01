import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import grpc, { ServerCredentials, status } from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import { env } from '../config/env.js';
import { closeWorkerControlStreams, controlHandler, stopAcceptingWorkerRegistrations } from './worker-control.js';
import type { RegistrationSettings } from './worker-registration.js';
import { ArtifactStorageService, artifactStorageConfigFromEnv } from '../services/build/artifact-storage.service.js';
import { claimBuildAttempt, fetchBuildInput, renewBuildLease, reportBuildResult, unaryBuildHandler, type BuildControlSettings } from '../services/build/build-control.service.js';

const PROTO_PATH = path.resolve(process.cwd(), '../proto/judge/worker/v1/worker.proto');
const MAX_FRAME_BYTES = 1024 * 1024;
let acceptingWorkerBuildRequests = true;

export type WorkerGrpcServerHandle = { ready: boolean; close(): Promise<void> };

function unimplementedBidi(call: grpc.ServerDuplexStream<unknown, unknown>): void {
  call.destroy(Object.assign(new Error('This RPC is defined by the contract but not implemented in BE-2.3.1'), { code: status.UNIMPLEMENTED }));
}

function unimplementedUnary(_call: grpc.ServerUnaryCall<unknown, unknown>, callback: grpc.sendUnaryData<unknown>): void {
  callback(Object.assign(new Error('This RPC is defined by the contract but not implemented in BE-2.3.1'), { code: status.UNIMPLEMENTED }));
}

export function workerGatewayHandlers(settings: RegistrationSettings, buildSettings?: Partial<BuildControlSettings>) {
  const buildControl: BuildControlSettings = {
    enabled: buildSettings?.enabled ?? env.WORKER_BUILD_CLAIM_ENABLED,
    accepting: buildSettings?.accepting ?? (() => acceptingWorkerBuildRequests),
    trustDomain: settings.trustDomain,
    backendInstanceId: settings.backendInstanceId,
    leaseSeconds: buildSettings?.leaseSeconds ?? env.WORKER_BUILD_LEASE_SECONDS,
    tokenHmacKey: buildSettings?.tokenHmacKey ?? env.WORKER_BUILD_LEASE_HMAC_KEY,
    tokenKeyVersion: buildSettings?.tokenKeyVersion ?? env.WORKER_BUILD_LEASE_HMAC_KEY_VERSION,
    maxSourceBytes: buildSettings?.maxSourceBytes ?? env.WORKER_BUILD_INPUT_MAX_SOURCE_BYTES,
    buildLimits: buildSettings?.buildLimits ?? {
      timeLimitMs: env.WORKER_BUILD_TIME_LIMIT_MS,
      memoryLimitMiB: env.WORKER_BUILD_MEMORY_LIMIT_MIB,
      outputLimitBytes: env.WORKER_BUILD_OUTPUT_LIMIT_BYTES,
    },
    db: buildSettings?.db ?? settings.db,
    artifactStorage: buildSettings?.artifactStorage,
  };
  return {
    control: controlHandler(settings), runtime: unimplementedBidi,
    claimBuildAttempt: unaryBuildHandler(claimBuildAttempt, buildControl),
    renewBuildLease: unaryBuildHandler(renewBuildLease, buildControl),
    fetchBuildInput: unaryBuildHandler(fetchBuildInput, buildControl),
    reportBuildResult: unaryBuildHandler(reportBuildResult, buildControl),
    claimInteractiveSession: unimplementedUnary,
    renewInteractiveLease: unimplementedUnary,
  };
}

export async function startWorkerGrpcServer(): Promise<WorkerGrpcServerHandle> {
  acceptingWorkerBuildRequests = true;
  if (!env.WORKER_GRPC_ENABLED) return { ready: true, close: async () => undefined };
  const [rootCert, serverCert, serverKey] = await Promise.all([
    readFile(env.WORKER_GRPC_CA_FILE!), readFile(env.WORKER_GRPC_TLS_CERT_FILE!), readFile(env.WORKER_GRPC_TLS_KEY_FILE!),
  ]);
  const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false, longs: String, enums: String, defaults: true, oneofs: true,
  });
  const packageRoot = grpc.loadPackageDefinition(packageDefinition) as unknown as {
    judge: { worker: { v1: { WorkerGateway: { service: grpc.ServiceDefinition } } } };
  };
  const server = new grpc.Server({
    'grpc.max_receive_message_length': MAX_FRAME_BYTES,
    'grpc.max_send_message_length': MAX_FRAME_BYTES,
  });
  const backendInstanceId = randomUUID();
  const settings: RegistrationSettings = {
    trustDomain: env.WORKER_GRPC_TRUST_DOMAIN!, backendInstanceId,
    leaseSeconds: env.WORKER_GRPC_OWNER_LEASE_SECONDS,
  };
  const artifactStorage = env.ARTIFACT_STORAGE_ENABLED
    ? new ArtifactStorageService(artifactStorageConfigFromEnv(env))
    : undefined;
  if (artifactStorage) {
    void artifactStorage.ensureBucketExists().catch(error => {
      console.warn('[WorkerGrpc] artifact bucket init deferred:', error instanceof Error ? error.message : 'unknown');
    });
  }
  server.addService(packageRoot.judge.worker.v1.WorkerGateway.service, workerGatewayHandlers(settings, artifactStorage ? { artifactStorage } : undefined));
  const credentials = ServerCredentials.createSsl(rootCert, [{ cert_chain: serverCert, private_key: serverKey }], true);
  await new Promise<void>((resolve, reject) => {
    server.bindAsync(`${env.WORKER_GRPC_HOST}:${env.WORKER_GRPC_PORT}`, credentials, (error) => error ? reject(error) : resolve());
  });
  let closed = false;
  return {
    ready: true,
    close: async () => {
      if (closed) return;
      closed = true;
      // Close admission before draining streams. In-flight RPCs are then
      // allowed to finish by tryShutdown, while no new Build operation starts.
      acceptingWorkerBuildRequests = false;
      stopAcceptingWorkerRegistrations();
      await closeWorkerControlStreams();
      await new Promise<void>((resolve, reject) => server.tryShutdown(error => error ? reject(error) : resolve()));
      artifactStorage?.destroy();
    },
  };
}
