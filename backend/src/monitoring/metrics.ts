import { isIP } from 'node:net';
import { Counter, register } from 'prom-client';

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
