import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../dist/src/app.js';
import {
  admissionQuotaReconciliationFailures,
  isInternalMonitoringPeer,
  metricsRegistry,
} from '../dist/src/monitoring/metrics.js';
import { auditAdmissionQuotaIntegrity, reconcileAdmissionQuota } from '../dist/src/persistence/admission-quota.js';
import prisma from '../dist/src/config/db.js';
import { closeInfrastructure } from '../dist/src/config/shutdown.js';

function metricValue(exposition, name, stage) {
  const sample = stage === undefined ? name : `${name}{stage="${stage}"}`;
  const line = exposition.split('\n').find(value => value.startsWith(`${sample} `));
  return line ? Number(line.slice(sample.length + 1)) : 0;
}

test('internal Prometheus endpoint exposes cumulative admission quota counters only', async t => {
  const server = createApp().listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await closeInfrastructure();
  });
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}/metrics`;

  const originalQueryRaw = prisma.$queryRaw;
  const originalPing = (await import('../dist/src/config/redis.js')).redisClient.ping;
  let databaseCalls = 0;
  let redisCalls = 0;
  prisma.$queryRaw = async () => { databaseCalls += 1; throw new Error('DATABASE_SHOULD_NOT_BE_READ'); };
  const { redisClient } = await import('../dist/src/config/redis.js');
  redisClient.ping = async () => { redisCalls += 1; throw new Error('REDIS_SHOULD_NOT_BE_READ'); };

  try {
    const baselineResponse = await fetch(endpoint);
    assert.equal(baselineResponse.status, 200);
    assert.match(baselineResponse.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/);
    const baseline = await baselineResponse.text();
    assert.match(baseline, /# TYPE admission_quota_reconciliation_failures_total counter/);
    assert.match(baseline, /# TYPE admission_quota_integrity_violations_total counter/);

    const failureCounterBefore = metricValue(baseline, 'admission_quota_reconciliation_failures_total', 'candidate');
    const auditFailureBefore = metricValue(baseline, 'admission_quota_reconciliation_failures_total', 'integrity_audit');
    const violationCounterBefore = metricValue(baseline, 'admission_quota_integrity_violations_total');

    let queryCount = 0;
    const failingReconciliationClient = {
      async $queryRaw() {
        queryCount += 1;
        if (queryCount === 1) return [{ executionId: 'f0000000-0000-4000-8000-000000000001' }];
        return [];
      },
      async $transaction(operation) { return operation(this); },
    };
    await assert.doesNotReject(reconcileAdmissionQuota(failingReconciliationClient, 1));

    await auditAdmissionQuotaIntegrity({
      async $queryRaw() { return [{ executionId: 'f0000000-0000-4000-8000-000000000002', code: 'ADMISSION_QUOTA_MISSING' }]; },
    }, 10);

    const auditFailureClient = {
      async $queryRaw() { throw new Error('AUDIT_DATABASE_UNAVAILABLE'); },
    };
    const savedConsoleError = console.error;
    const logs = [];
    console.error = (...values) => logs.push(values.join(' '));
    try {
      await assert.rejects(auditAdmissionQuotaIntegrity(auditFailureClient), /AUDIT_DATABASE_UNAVAILABLE/);
    } finally {
      console.error = savedConsoleError;
    }
    assert.ok(logs.some(line => line.includes('admission_quota_integrity_audit_failed')),
      'database audit failure is logged with its own event');

    const afterResponse = await fetch(endpoint);
    const after = await afterResponse.text();
    assert.equal(metricValue(after, 'admission_quota_reconciliation_failures_total', 'candidate'), failureCounterBefore + 1);
    assert.equal(metricValue(after, 'admission_quota_reconciliation_failures_total', 'integrity_audit'), auditFailureBefore + 1);
    assert.equal(metricValue(after, 'admission_quota_integrity_violations_total'), violationCounterBefore + 1);
    assert.ok(!after.includes('f0000000-0000-4000-8000-000000000002'));
    assert.ok(!after.includes('AUDIT_DATABASE_UNAVAILABLE'));

    const countersBeforeNextCycle = after;
    await reconcileAdmissionQuota({ async $queryRaw() { return []; } }, 1);
    const nextResponse = await fetch(endpoint);
    const nextCycle = await nextResponse.text();
    assert.equal(metricValue(nextCycle, 'admission_quota_reconciliation_failures_total', 'candidate'),
      metricValue(countersBeforeNextCycle, 'admission_quota_reconciliation_failures_total', 'candidate'),
      'a later maintenance reconciliation cycle does not reset counters');
    assert.equal(databaseCalls, 0, 'scraping metrics does not query the database');
    assert.equal(redisCalls, 0, 'scraping metrics does not query Redis');

    assert.equal(isInternalMonitoringPeer('8.8.8.8'), false, 'public peers are denied by the endpoint guard');
    assert.equal(isInternalMonitoringPeer('10.0.2.5'), true, 'private monitoring peers are accepted');

    const originalLabels = admissionQuotaReconciliationFailures.labels;
    admissionQuotaReconciliationFailures.labels = () => ({ inc() { throw new Error('METRICS_UNAVAILABLE'); } });
    try {
      const callbackFailureClient = {
        async $queryRaw() {
          if (this.calls++ === 0) return [{ executionId: 'f0000000-0000-4000-8000-000000000003' }];
          return [];
        },
        calls: 0,
        async $transaction(operation) { return operation(this); },
      };
      await assert.doesNotReject(reconcileAdmissionQuota(callbackFailureClient, 1),
        'a metrics callback error cannot escape and stop reconciliation');
    } finally {
      admissionQuotaReconciliationFailures.labels = originalLabels;
    }
  } finally {
    prisma.$queryRaw = originalQueryRaw;
    redisClient.ping = originalPing;
  }
});
