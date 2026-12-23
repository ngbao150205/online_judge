import prisma from '../../config/db.js';
import {
  listDispatchableBuildJobs,
  reclaimExpiredBuildLeases,
} from './build-dispatcher.service.js';

export interface BuildDispatcherLoopOptions {
  dispatchIntervalMs?: number;
  reclaimIntervalMs?: number;
  batchLimit?: number;
  profile?: string;
}

export interface BuildDispatcherLoopHandle {
  tick: () => Promise<void>;
  close: () => Promise<void>;
}

export function startBuildDispatcherLoop(
  options: BuildDispatcherLoopOptions = {},
): BuildDispatcherLoopHandle {
  const dispatchIntervalMs = options.dispatchIntervalMs ?? 5_000;
  const reclaimIntervalMs = options.reclaimIntervalMs ?? 10_000;
  const batchLimit = options.batchLimit ?? 50;
  const profile = options.profile;

  let closed = false;
  let dispatching = false;
  let reclaiming = false;
  let inflightDispatch: Promise<void> | null = null;
  let inflightReclaim: Promise<void> | null = null;
  let lastLoggedSignature = '';

  const runDispatchTick = (): Promise<void> => {
    if (closed || dispatching) return inflightDispatch ?? Promise.resolve();
    dispatching = true;
    const task = listDispatchableBuildJobs(prisma, { limit: batchLimit, profile })
      .then((jobs) => {
        if (jobs.length === 0) {
          lastLoggedSignature = '';
          return;
        }
        const sig = jobs
          .map((j) => {
            const rec = j as unknown as Record<string, unknown>;
            const id = String(rec.buildJobId ?? rec.id ?? '');
            const status = String(rec.status ?? rec.jobStatus ?? '');
            return `${id}:${status}`;
          })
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
    if (closed || reclaiming) return inflightReclaim ?? Promise.resolve();
    reclaiming = true;
    const task = reclaimExpiredBuildLeases(prisma, { limit: batchLimit })
      .then((res) => {
        if (res.scanned > 0 || res.failed.length > 0) {
          console.info('[BuildDispatcher] reclaimExpiredBuildLeases:', res);
        }
      })
      .catch((error) => {
        console.error('[BuildDispatcher] reclaimExpiredBuildLeases error:', error);
      })
      .finally(() => {
        reclaiming = false;
        inflightReclaim = null;
      });
    inflightReclaim = task;
    return task;
  };

  const dispatchTimer = setInterval(() => {
    void runDispatchTick();
  }, dispatchIntervalMs);
  dispatchTimer.unref();

  const reclaimTimer = setInterval(() => {
    void runReclaimTick();
  }, reclaimIntervalMs);
  reclaimTimer.unref();

  void runDispatchTick();
  void runReclaimTick();

  return {
    tick: async () => {
      await Promise.all([runDispatchTick(), runReclaimTick()]);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      clearInterval(dispatchTimer);
      clearInterval(reclaimTimer);
      await Promise.allSettled([inflightDispatch, inflightReclaim]);
    },
  };
}
