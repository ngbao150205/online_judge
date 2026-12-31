import { isIP } from 'node:net';
import { Counter, Gauge, register } from 'prom-client';

/** The process-wide Prometheus registry shared by all backend metrics. */
export const metricsRegistry = register;

export const admissionQuotaReconciliationFailures = new Counter({
  name: 'admission_quota_reconciliation_failures_total',
  help: 'Admission quota reconciliation and integrity-audit failures.',
  labelNames: ['stage'] as const,
  registers: [metricsRegistry],
});

export const admissionQuotaIntegrityViolations = new Counter({
  name: 'admission_quota_integrity_violations_total',
  help: 'Admission quota integrity violations found by the read-only audit.',
  registers: [metricsRegistry],
});

// Initialize only the bounded stage values used by the quota reconciliation.
admissionQuotaReconciliationFailures.labels('candidate').inc(0);
admissionQuotaReconciliationFailures.labels('integrity_audit').inc(0);

export function recordAdmissionQuotaReconciliationFailure(stage: 'candidate' | 'integrity_audit') {
  try {
    admissionQuotaReconciliationFailures.labels(stage).inc();
  } catch (error) {
    console.error(JSON.stringify({
      level: 'error',
      event: 'metrics_observation_failed',
      metric: 'admission_quota_reconciliation_failures_total',
      code: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
    }));
  }
}

export function recordAdmissionQuotaIntegrityViolation() {
  try {
    admissionQuotaIntegrityViolations.inc();
  } catch (error) {
    console.error(JSON.stringify({
      level: 'error',
      event: 'metrics_observation_failed',
      metric: 'admission_quota_integrity_violations_total',
      code: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
    }));
  }
}

/** Restrict the scrape endpoint to loopback and private-network peers. */
export function isInternalMonitoringPeer(peer: string | undefined): boolean {
  if (!peer) return false;
  const address = peer.startsWith('::ffff:') ? peer.slice('::ffff:'.length) : peer;

  if (isIP(address) === 4) {
    const octets = address.split('.').map(Number);
    const [first, second] = octets;
    return first === 10
      || first === 127
      || (first === 169 && second === 254)
      || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168);
  }

  if (isIP(address) !== 6) return false;
  const normalized = address.toLowerCase();
  return normalized === '::1'
    || normalized.startsWith('fc')
    || normalized.startsWith('fd')
    || /^fe[89ab]/.test(normalized);
}


export type BuildSlotReleaseReason = 'reclaim' | 'parent_cancel' | 'settle';
export type BuildSlotCleanupStage = 'reclaim' | 'parent_cancel' | 'refresh';

export const buildSlotsActive = new Gauge({
  name: 'build_slots_active',
  help: 'Current active BUILD pool slots holding capacity (RESERVED + CLAIMED).',
  registers: [metricsRegistry],
});

export const buildSlotsReserved = new Gauge({
  name: 'build_slots_reserved',
  help: 'Current RESERVED BUILD pool slots in execution_reservations.',
  registers: [metricsRegistry],
});

export const buildSlotsClaimed = new Gauge({
  name: 'build_slots_claimed',
  help: 'Current CLAIMED BUILD pool slots in execution_reservations.',
  registers: [metricsRegistry],
});

export const buildSlotsReclaimedTotal = new Counter({
  name: 'build_slots_reclaimed_total',
  help: 'BUILD pool slots released by expired-lease reclamation after commit.',
  registers: [metricsRegistry],
});

export const buildSlotsReleasedTotal = new Counter({
  name: 'build_slots_released_total',
  help: 'BUILD pool slots transitioned to RELEASED after commit, by reason.',
  labelNames: ['reason'] as const,
  registers: [metricsRegistry],
});

export const buildSlotCleanupFailuresTotal = new Counter({
  name: 'build_slot_cleanup_failures_total',
  help: 'BUILD slot cleanup, reclamation, or gauge-refresh failures by stage.',
  labelNames: ['stage'] as const,
  registers: [metricsRegistry],
});

// Pre-initialize bounded label sets.
buildSlotsActive.set(0);
buildSlotsReserved.set(0);
buildSlotsClaimed.set(0);
buildSlotsReclaimedTotal.inc(0);
buildSlotsReleasedTotal.labels('reclaim').inc(0);
buildSlotsReleasedTotal.labels('parent_cancel').inc(0);
buildSlotsReleasedTotal.labels('settle').inc(0);
buildSlotCleanupFailuresTotal.labels('reclaim').inc(0);
buildSlotCleanupFailuresTotal.labels('parent_cancel').inc(0);
buildSlotCleanupFailuresTotal.labels('refresh').inc(0);

function logMetricsError(metric: string, error: unknown) {
  console.error(JSON.stringify({
    level: 'error',
    event: 'metrics_observation_failed',
    metric,
    code: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
  }));
}

function toNonNegativeInt(value: number): number | null {
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

export function setBuildSlotCounts(counts: { reserved: number; claimed: number }) {
  const reserved = toNonNegativeInt(counts.reserved);
  const claimed = toNonNegativeInt(counts.claimed);
  if (reserved === null || claimed === null) {
    logMetricsError('build_slots_active', new RangeError('INVALID_SLOT_COUNT'));
    return;
  }
  try {
    buildSlotsReserved.set(reserved);
    buildSlotsClaimed.set(claimed);
    buildSlotsActive.set(reserved + claimed);
  } catch (error) {
    logMetricsError('build_slots_active', error);
  }
}

export function recordBuildSlotsReclaimed(count: number) {
  const n = toNonNegativeInt(count);
  if (n === null) {
    logMetricsError('build_slots_reclaimed_total', new RangeError('INVALID_SLOT_COUNT'));
    return;
  }
  if (n === 0) return;
  try {
    buildSlotsReclaimedTotal.inc(n);
  } catch (error) {
    logMetricsError('build_slots_reclaimed_total', error);
  }
}

export function recordBuildSlotsReleased(reason: BuildSlotReleaseReason, count: number) {
  const n = toNonNegativeInt(count);
  if (n === null) {
    logMetricsError('build_slots_released_total', new RangeError('INVALID_SLOT_COUNT'));
    return;
  }
  if (n === 0) return;
  try {
    buildSlotsReleasedTotal.labels(reason).inc(n);
  } catch (error) {
    logMetricsError('build_slots_released_total', error);
  }
}

export function recordBuildSlotCleanupFailure(stage: BuildSlotCleanupStage) {
  try {
    buildSlotCleanupFailuresTotal.labels(stage).inc();
  } catch (error) {
    logMetricsError('build_slot_cleanup_failures_total', error);
  }
}
