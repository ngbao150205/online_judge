import { startBuildDispatcherLoop } from './services/build/build-dispatcher.loop.js';
import { startCheckerOrchestratorLoop } from './services/checker/checker-orchestrator.loop.js';
import { runMaintenanceWorker } from './workers/maintenance.worker.js';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { closeInfrastructure } from './config/shutdown.js';
import { runResultWorker } from './workers/result.worker.js';
import { startWorkerGrpcServer } from './grpc/worker-server.js';
import { loadHostPermitCryptoConfig } from './security/host-agent/key-config.js';
import { startHostAgentPrivateServer } from './services/host-agent/private-server.js';

const abort = new AbortController();
if (env.HOST_AGENT_PERMIT_CRYPTO_ENABLED) loadHostPermitCryptoConfig(env);
const workerGrpc = await startWorkerGrpcServer();
const hostAgentPrivate = await startHostAgentPrivateServer();
const buildDispatcherLoop = (env.BUILD_DISPATCHER_ENABLED || env.BUILD_OUTBOX_PUBLISHER_ENABLED)
  ? startBuildDispatcherLoop({
      enableDispatchScan: env.BUILD_DISPATCHER_ENABLED,
      enableReclaim: env.BUILD_DISPATCHER_ENABLED,
      enableParentCancellation: true,
      enableParentLifecycle: true,
      ...(env.BUILD_OUTBOX_PUBLISHER_ENABLED
        ? {
            outboxPublisher: {
              enabled: true,
              queueUrl: env.BUILD_COMMAND_QUEUE_URL!,
              batchSize: env.BUILD_OUTBOX_BATCH_SIZE,
              leaseSeconds: env.BUILD_OUTBOX_LEASE_SECONDS,
              sendTimeoutMs: env.BUILD_OUTBOX_SEND_TIMEOUT_MS,
              maxBackoffSeconds: env.BUILD_OUTBOX_MAX_BACKOFF_SECONDS,
            },
          }
        : {}),
    })
  : null;
if (buildDispatcherLoop) {
  console.info(`[API] Build loop enabled (dispatcher=${env.BUILD_DISPATCHER_ENABLED}, outboxPublisher=${env.BUILD_OUTBOX_PUBLISHER_ENABLED}).`);
}
const checkerOrchestratorLoop = (env.CHECKER_ORCHESTRATOR_ENABLED || env.CHECKER_OUTBOX_PUBLISHER_ENABLED)
  ? startCheckerOrchestratorLoop({
      enableOrchestrator: env.CHECKER_ORCHESTRATOR_ENABLED,
      shardCount: env.CHECKER_SHARD_COUNT,
      dispatchTtlSeconds: env.CHECKER_DISPATCH_TTL_SECONDS,
      ...(env.CHECKER_OUTBOX_PUBLISHER_ENABLED
        ? {
            outboxPublisher: {
              enabled: true,
              queueUrl: env.CHECKER_COMMAND_QUEUE_URL!,
              batchSize: env.CHECKER_OUTBOX_BATCH_SIZE,
              leaseSeconds: env.CHECKER_OUTBOX_LEASE_SECONDS,
              sendTimeoutMs: env.CHECKER_OUTBOX_SEND_TIMEOUT_MS,
              maxBackoffSeconds: env.CHECKER_OUTBOX_MAX_BACKOFF_SECONDS,
            },
          }
        : {}),
    })
  : null;
if (checkerOrchestratorLoop) {
  console.info(`[API] Checker orchestrator loop enabled (orchestrator=${env.CHECKER_ORCHESTRATOR_ENABLED}, outboxPublisher=${env.CHECKER_OUTBOX_PUBLISHER_ENABLED}).`);
}
const server = createApp({ workerGrpcReady: () => workerGrpc.ready }).listen(env.PORT, () => console.info(`[API] Listening on http://localhost:${env.PORT}`));
let stopping = false;
const worker = env.RESULT_WORKER_ENABLED ? Promise.all([runResultWorker(abort.signal), runMaintenanceWorker(abort.signal)]) : Promise.resolve();
if (env.RESULT_WORKER_ENABLED) console.info('[API] Result consumer and maintenance worker enabled in this process.');

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  abort.abort();
  const workerGrpcStopped = workerGrpc.close();
  const deadline = setTimeout(() => { console.error('[API] Shutdown timeout'); process.exit(1); }, 15000);
  deadline.unref();
  try {
    const httpStopped = new Promise<void>((resolve, reject) => server.close(error => error && !('code' in error && error.code === 'ERR_SERVER_NOT_RUNNING') ? reject(error) : resolve()));
    const hostAgentStopped = hostAgentPrivate?.close() ?? Promise.resolve();
    const dispatcherStopped = buildDispatcherLoop?.close() ?? Promise.resolve();
    const checkerStopped = checkerOrchestratorLoop?.close() ?? Promise.resolve();
    await Promise.all([httpStopped, worker, workerGrpcStopped, hostAgentStopped, dispatcherStopped, checkerStopped]);
    await closeInfrastructure();
    clearTimeout(deadline);
  } catch {
    console.error('[API] Lỗi shutdown'); process.exitCode = 1;
    try { await workerGrpc.close(); await hostAgentPrivate?.close(); await buildDispatcherLoop?.close(); await checkerOrchestratorLoop?.close(); await closeInfrastructure(); clearTimeout(deadline); } catch { /* deadline terminates stuck connections */ }
  }
}

server.on('error', () => { console.error('[API] Không thể mở HTTP server'); void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
process.once('SIGINT', () => { void shutdown(); });
