import prisma from '../../config/db.js';
import {
  listDispatchableBuildJobs,
  reclaimExpiredBuildLeases,
  refreshBuildSlotGauges,
} from './build-dispatcher.service.js';
import { recordBuildSlotCleanupFailure } from '../../monitoring/metrics.js';
import {
  createSqsBuildCommandSender,
  type BuildCommandSender,
} from './build-command-queue.service.js';
import { publishPendingBuildRequests } from './build-outbox-publisher.service.js';
import { consumeParentCancellationEvents } from './parent-cancellation-consumer.service.js';
import {
  reconcileParentLifecycles,
  type ParentLifecycleCursor,
} from './parent-lifecycle.service.js';

export interface BuildOutboxPublisherLoopOptions {
  enabled: boolean;
  queueUrl?: string;
  sender?: BuildCommandSender;
  intervalMs?: number;
  batchSize?: number;
  leaseSeconds?: number;
  sendTimeoutMs?: number;
  maxBackoffSeconds?: number;
  warnAfterAttempts?: number;
}

export interface BuildDispatcherLoopOptions {
  enableDispatchScan?: boolean;
  enableReclaim?: boolean;
  enableParentCancellation?: boolean;
  enableParentLifecycle?: boolean;
  dispatchIntervalMs?: number;
  reclaimIntervalMs?: number;
  parentCancellationIntervalMs?: number;
  parentLifecycleIntervalMs?: number;
  batchLimit?: number;
  profile?: string;
  outboxPublisher?: BuildOutboxPublisherLoopOptions;
}

export interface BuildDispatcherLoopHandle {
  tick: () => Promise<void>;
  close: () => Promise<void>;
}

export function startBuildDispatcherLoop(
  options: BuildDispatcherLoopOptions = {},
): BuildDispatcherLoopHandle {
  const enableDispatchScan = options.enableDispatchScan ?? true;
  const enableReclaim = options.enableReclaim ?? true;
  const enableParentCancellation = options.enableParentCancellation ?? false;
  const enableParentLifecycle = options.enableParentLifecycle ?? false;
  const dispatchIntervalMs = options.dispatchIntervalMs ?? 5_000;
  const reclaimIntervalMs = options.reclaimIntervalMs ?? 10_000;
  const parentCancellationIntervalMs = options.parentCancellationIntervalMs ?? 2_000;
  const parentLifecycleIntervalMs = options.parentLifecycleIntervalMs ?? 2_000;
  const batchLimit = options.batchLimit ?? 50;
  const profile = options.profile;

  const outboxOpts = options.outboxPublisher;
  const outboxEnabled = Boolean(outboxOpts?.enabled);
  const outboxIntervalMs = outboxOpts?.intervalMs ?? 1_000;
  let outboxSender: BuildCommandSender | null = null;
  if (outboxEnabled) {
    if (outboxOpts?.sender) {
      outboxSender = outboxOpts.sender;
    } else if (outboxOpts?.queueUrl) {
      outboxSender = createSqsBuildCommandSender({
        queueUrl: outboxOpts.queueUrl,
        ...(outboxOpts.sendTimeoutMs !== undefined ? { defaultTimeoutMs: outboxOpts.sendTimeoutMs } : {}),
      });
    } else {
      throw new Error('BUILD_COMMAND_QUEUE_URL chưa được cấu hình cho outbox publisher');
    }
  }

  let closed = false;
  let dispatching = false;
  let reclaiming = false;
  let publishing = false;
  let cancelling = false;
  let reconcilingParents = false;
  let parentLifecycleCursor: ParentLifecycleCursor | null = null;
  let inflightDispatch: Promise<void> | null = null;
  let inflightReclaim: Promise<void> | null = null;
  let inflightPublish: Promise<void> | null = null;
  let inflightCancel: Promise<void> | null = null;
  let inflightParentReconcile: Promise<void> | null = null;
  let lastLoggedSignature = '';
  const abortController = new AbortController();

  const runDispatchTick = (): Promise<void> => {
    if (!enableDispatchScan || closed || dispatching) return inflightDispatch ?? Promise.resolve();
    dispatching = true;
    const task = listDispatchableBuildJobs(prisma, {
      limit: batchLimit,
      ...(profile !== undefined ? { profile } : {}),
    })
      .then((jobs) => {
        if (jobs.length === 0) {
          lastLoggedSignature = '';
          return;
        }
        const sig = jobs
          .map((j) => `${j.id}:${j.profile}:${j.currentGeneration.toString()}`)
          .join(',');
        if (sig !== lastLoggedSignature) {
          lastLoggedSignature = sig;
          console.info(`[BuildDispatcher] dispatchable jobs=${jobs.length}`);
        }
      })
      .catch((error) => {
        console.error('[BuildDispatcher] listDispatchableBuildJobs error:', error);
      })
      .finally(() => {
        dispatching = false;
        inflightDispatch = null;
      });
    inflightDispatch = task;
    return task;
  };

  const runReclaimTick = (): Promise<void> => {
    if (!enableReclaim || closed || reclaiming) return inflightReclaim ?? Promise.resolve();
    reclaiming = true;
    const task = reclaimExpiredBuildLeases(prisma, { limit: batchLimit })
      .then(async (res) => {
        if (res.scanned > 0 || res.failed.length > 0) {
          console.info('[BuildDispatcher] reclaimExpiredBuildLeases:', res);
        }
        await refreshBuildSlotGauges(prisma);
      })
      .catch((error) => {
        recordBuildSlotCleanupFailure('reclaim');
        console.error('[BuildDispatcher] reclaimExpiredBuildLeases error:', error);
      })
      .finally(() => {
        reclaiming = false;
        inflightReclaim = null;
      });
    inflightReclaim = task;
    return task;
  };

  const runOutboxPublishTick = (): Promise<void> => {
    if (!outboxEnabled || !outboxSender || closed || publishing) return inflightPublish ?? Promise.resolve();
    publishing = true;
    const task = publishPendingBuildRequests(prisma, outboxSender, {
      signal: abortController.signal,
      ...(outboxOpts?.batchSize !== undefined ? { batchSize: outboxOpts.batchSize } : {}),
      ...(outboxOpts?.leaseSeconds !== undefined ? { leaseSeconds: outboxOpts.leaseSeconds } : {}),
      ...(outboxOpts?.sendTimeoutMs !== undefined ? { sendTimeoutMs: outboxOpts.sendTimeoutMs } : {}),
      ...(outboxOpts?.maxBackoffSeconds !== undefined ? { maxBackoffSeconds: outboxOpts.maxBackoffSeconds } : {}),
      ...(outboxOpts?.warnAfterAttempts !== undefined ? { warnAfterAttempts: outboxOpts.warnAfterAttempts } : {}),
    })
      .then((res) => {
        if (res.scanned > 0) {
          console.info(JSON.stringify({ level: 'info', event: 'build_outbox_publish_tick', ...res }));
        }
      })
      .catch((error) => {
        console.error(JSON.stringify({
          level: 'error',
          event: 'build_outbox_publish_tick_error',
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }));
      })
      .finally(() => {
        publishing = false;
        inflightPublish = null;
      });
    inflightPublish = task;
    return task;
  };

  const runParentCancellationTick = (): Promise<void> => {
    if (!enableParentCancellation || closed || cancelling) return inflightCancel ?? Promise.resolve();
    cancelling = true;
    const task = consumeParentCancellationEvents(prisma, { batchSize: batchLimit })
      .then((res) => {
        if (res.claimed > 0 || res.failed.length > 0) {
          console.info(JSON.stringify({ level: 'info', event: 'parent_cancellation_tick', ...res }));
        }
      })
      .catch((error) => {
        console.error(JSON.stringify({
          level: 'error',
          event: 'parent_cancellation_tick_error',
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }));
      })
      .finally(() => {
        cancelling = false;
        inflightCancel = null;
      });
    inflightCancel = task;
    return task;
  };

  const runParentLifecycleTick = (): Promise<void> => {
    if (!enableParentLifecycle || closed || reconcilingParents) return inflightParentReconcile ?? Promise.resolve();
    reconcilingParents = true;
    const task = reconcileParentLifecycles(prisma, {
      limit: batchLimit,
      cursor: parentLifecycleCursor,
    })
      .then((res) => {
        parentLifecycleCursor = res.nextCursor;
        const active = res.advancedToDispatching
          + res.closedForDeadlineOrFailure
          + res.finalizedCompleted
          + res.finalizedCancelled
          + res.finalizedExpired
          + res.finalizedInterrupted
          + res.finalizedSystemError
          + res.failed.length;
        if (active > 0) {
          console.info(JSON.stringify({ level: 'info', event: 'parent_lifecycle_tick', ...res }));
        }
      })
      .catch((error) => {
        console.error(JSON.stringify({
          level: 'error',
          event: 'parent_lifecycle_tick_error',
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }));
      })
      .finally(() => {
        reconcilingParents = false;
        inflightParentReconcile = null;
      });
    inflightParentReconcile = task;
    return task;
  };

  const timers: ReturnType<typeof setInterval>[] = [];
  if (enableDispatchScan) {
    const t = setInterval(() => { void runDispatchTick(); }, dispatchIntervalMs);
    t.unref();
    timers.push(t);
    void runDispatchTick();
  }
  if (enableReclaim) {
    const t = setInterval(() => { void runReclaimTick(); }, reclaimIntervalMs);
    t.unref();
    timers.push(t);
    void runReclaimTick();
  }
  if (outboxEnabled) {
    const t = setInterval(() => { void runOutboxPublishTick(); }, outboxIntervalMs);
    t.unref();
    timers.push(t);
    void runOutboxPublishTick();
  }
  if (enableParentCancellation) {
    const t = setInterval(() => { void runParentCancellationTick(); }, parentCancellationIntervalMs);
    t.unref();
    timers.push(t);
    void runParentCancellationTick();
  }
  if (enableParentLifecycle) {
    const t = setInterval(() => { void runParentLifecycleTick(); }, parentLifecycleIntervalMs);
    t.unref();
    timers.push(t);
    void runParentLifecycleTick();
  }

  return {
    tick: async () => {
      await Promise.all([
        runDispatchTick(),
        runReclaimTick(),
        runOutboxPublishTick(),
        runParentCancellationTick(),
        runParentLifecycleTick(),
      ]);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      abortController.abort();
      for (const timer of timers) clearInterval(timer);
      await Promise.allSettled([
        inflightDispatch,
        inflightReclaim,
        inflightPublish,
        inflightCancel,
        inflightParentReconcile,
      ]);
    },
  };
}
