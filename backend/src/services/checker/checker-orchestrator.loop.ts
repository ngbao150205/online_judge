import prisma from '../../config/db.js';
import {
  createSqsCheckerCommandSender,
  type CheckerCommandSender,
} from './checker-command-queue.service.js';
import {
  materializeCheckerExecutions,
  schedulePendingCheckerTasks,
} from './checker-orchestrator.service.js';
import { publishPendingCheckerRequests } from './checker-outbox-publisher.service.js';

export interface CheckerOutboxPublisherLoopOptions {
  enabled: boolean;
  queueUrl?: string;
  sender?: CheckerCommandSender;
  intervalMs?: number;
  batchSize?: number;
  leaseSeconds?: number;
  sendTimeoutMs?: number;
  maxBackoffSeconds?: number;
}

export interface CheckerOrchestratorLoopOptions {
  enableOrchestrator?: boolean;
  orchestratorIntervalMs?: number;
  batchLimit?: number;
  shardCount?: number;
  dispatchTtlSeconds?: number;
  checkerProfile?: string;
  outboxPublisher?: CheckerOutboxPublisherLoopOptions;
}

export interface CheckerOrchestratorLoopHandle {
  tick: () => Promise<void>;
  close: () => Promise<void>;
}

export function startCheckerOrchestratorLoop(
  options: CheckerOrchestratorLoopOptions = {},
): CheckerOrchestratorLoopHandle {
  const enableOrchestrator = options.enableOrchestrator ?? false;
  const orchestratorIntervalMs = options.orchestratorIntervalMs ?? 2_000;
  const batchLimit = options.batchLimit ?? 50;
  const shardCount = options.shardCount ?? 4;
  const dispatchTtlSeconds = options.dispatchTtlSeconds ?? 60;
  const checkerProfile = options.checkerProfile;

  const outboxOpts = options.outboxPublisher;
  const outboxEnabled = Boolean(outboxOpts?.enabled);
  const outboxIntervalMs = outboxOpts?.intervalMs ?? 1_000;
  let outboxSender: CheckerCommandSender | null = null;
  if (outboxEnabled) {
    if (outboxOpts?.sender) {
      outboxSender = outboxOpts.sender;
    } else if (outboxOpts?.queueUrl) {
      outboxSender = createSqsCheckerCommandSender({
        queueUrl: outboxOpts.queueUrl,
        ...(outboxOpts.sendTimeoutMs !== undefined ? { defaultTimeoutMs: outboxOpts.sendTimeoutMs } : {}),
      });
    } else {
      throw new Error('CHECKER_COMMAND_QUEUE_URL chưa được cấu hình cho checker outbox publisher');
    }
  }

  const abort = new AbortController();
  let stopped = false;
  let orchestratorInFlight: Promise<void> | null = null;
  let outboxInFlight: Promise<void> | null = null;

  const runOrchestratorTick = async () => {
    if (!enableOrchestrator || stopped) return;
    if (orchestratorInFlight) return orchestratorInFlight;
    orchestratorInFlight = (async () => {
      try {
        await materializeCheckerExecutions(prisma, {
          limit: batchLimit,
          shardCount,
          ...(checkerProfile ? { checkerProfile } : {}),
        });
        await schedulePendingCheckerTasks(prisma, {
          limit: batchLimit,
          dispatchTtlSeconds,
        });
      } catch (error) {
        console.error('[CheckerOrchestrator] tick error:', error instanceof Error ? error.message : 'UNKNOWN');
      } finally {
        orchestratorInFlight = null;
      }
    })();
    return orchestratorInFlight;
  };

  const runOutboxTick = async () => {
    if (!outboxEnabled || !outboxSender || stopped) return;
    if (outboxInFlight) return outboxInFlight;
    outboxInFlight = (async () => {
      try {
        await publishPendingCheckerRequests(prisma, outboxSender!, {
          ...(outboxOpts?.batchSize !== undefined ? { batchSize: outboxOpts.batchSize } : {}),
          ...(outboxOpts?.leaseSeconds !== undefined ? { leaseSeconds: outboxOpts.leaseSeconds } : {}),
          ...(outboxOpts?.sendTimeoutMs !== undefined ? { sendTimeoutMs: outboxOpts.sendTimeoutMs } : {}),
          ...(outboxOpts?.maxBackoffSeconds !== undefined ? { maxBackoffSeconds: outboxOpts.maxBackoffSeconds } : {}),
          signal: abort.signal,
        });
      } catch (error) {
        console.error('[CheckerOutbox] tick error:', error instanceof Error ? error.message : 'UNKNOWN');
      } finally {
        outboxInFlight = null;
      }
    })();
    return outboxInFlight;
  };

  const timers: NodeJS.Timeout[] = [];
  if (enableOrchestrator) {
    const t = setInterval(() => { void runOrchestratorTick(); }, orchestratorIntervalMs);
    t.unref();
    timers.push(t);
  }
  if (outboxEnabled) {
    const t = setInterval(() => { void runOutboxTick(); }, outboxIntervalMs);
    t.unref();
    timers.push(t);
  }

  return {
    async tick() {
      await Promise.all([runOrchestratorTick(), runOutboxTick()]);
    },
    async close() {
      stopped = true;
      abort.abort();
      for (const timer of timers) clearInterval(timer);
      await Promise.all([orchestratorInFlight, outboxInFlight]);
    },
  };
}
