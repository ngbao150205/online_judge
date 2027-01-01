import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import {
  buildSlotCleanupFailuresTotal,
  buildSlotsActive,
  buildSlotsClaimed,
  buildSlotsReclaimedTotal,
  buildSlotsReleasedTotal,
  buildSlotsReserved,
  metricsRegistry,
  recordBuildSlotCleanupFailure,
  recordBuildSlotsReclaimed,
  recordBuildSlotsReleased,
  setBuildSlotCounts,
} from '../dist/src/monitoring/metrics.js';
import { refreshBuildSlotGauges } from '../dist/src/services/build/build-dispatcher.service.js';

async function gaugeValue(metric) {
  const data = await metric.get();
  return data.values[0]?.value ?? 0;
}

async function counterValue(metric, labels = {}) {
  const data = await metric.get();
  const entry = data.values.find((v) =>
    Object.entries(labels).every(([k, val]) => v.labels[k] === val),
  );
  return entry?.value ?? 0;
}

test('exposes all 6 build slot metrics with bounded labels in Prometheus output', async () => {
  const body = await metricsRegistry.metrics();
  for (const name of [
    'build_slots_active',
    'build_slots_reserved',
    'build_slots_claimed',
    'build_slots_reclaimed_total',
    'build_slots_released_total',
    'build_slot_cleanup_failures_total',
  ]) {
    assert.match(body, new RegExp(`^# TYPE ${name} (gauge|counter)$`, 'm'));
  }
  for (const reason of ['reclaim', 'parent_cancel', 'settle']) {
    assert.match(body, new RegExp(`build_slots_released_total\\{reason="${reason}"\\}`));
  }
  for (const stage of ['reclaim', 'parent_cancel', 'refresh']) {
    assert.match(body, new RegExp(`build_slot_cleanup_failures_total\\{stage="${stage}"\\}`));
  }
});

test('setBuildSlotCounts updates reserved, claimed, active and rejects invalid input', async () => {
  setBuildSlotCounts({ reserved: 2, claimed: 3 });
  assert.equal(await gaugeValue(buildSlotsReserved), 2);
  assert.equal(await gaugeValue(buildSlotsClaimed), 3);
  assert.equal(await gaugeValue(buildSlotsActive), 5);

  setBuildSlotCounts({ reserved: -1, claimed: 10 });
  setBuildSlotCounts({ reserved: Number.NaN, claimed: 10 });
  assert.equal(await gaugeValue(buildSlotsReserved), 2);
  assert.equal(await gaugeValue(buildSlotsClaimed), 3);
  assert.equal(await gaugeValue(buildSlotsActive), 5);
});

test('counter helpers record deltas and ignore zero', async () => {
  const rec0 = await counterValue(buildSlotsReclaimedTotal);
  const rel0 = await counterValue(buildSlotsReleasedTotal, { reason: 'settle' });
  const fail0 = await counterValue(buildSlotCleanupFailuresTotal, { stage: 'parent_cancel' });

  recordBuildSlotsReclaimed(0);
  recordBuildSlotsReleased('settle', 0);
  recordBuildSlotsReclaimed(2);
  recordBuildSlotsReleased('settle', 3);
  recordBuildSlotCleanupFailure('parent_cancel');

  assert.equal((await counterValue(buildSlotsReclaimedTotal)) - rec0, 2);
  assert.equal((await counterValue(buildSlotsReleasedTotal, { reason: 'settle' })) - rel0, 3);
  assert.equal((await counterValue(buildSlotCleanupFailuresTotal, { stage: 'parent_cancel' })) - fail0, 1);
});

test('refreshBuildSlotGauges maps bigint rows, resets missing status, and records refresh failure safely', async () => {
  const okDb = {
    $queryRaw: async () => [{ status: 'CLAIMED', count: 4n }],
    $transaction: async () => { throw new Error('unused'); },
  };
  const snap = await refreshBuildSlotGauges(okDb);
  assert.deepEqual(snap, { reserved: 0, claimed: 4 });
  assert.equal(await gaugeValue(buildSlotsReserved), 0);
  assert.equal(await gaugeValue(buildSlotsClaimed), 4);
  assert.equal(await gaugeValue(buildSlotsActive), 4);

  const fail0 = await counterValue(buildSlotCleanupFailuresTotal, { stage: 'refresh' });
  const badDb = {
    $queryRaw: async () => { throw new Error('db down'); },
    $transaction: async () => { throw new Error('unused'); },
  };
  const res = await refreshBuildSlotGauges(badDb);
  assert.equal(res, null);
  assert.equal(await gaugeValue(buildSlotsReserved), 0, 'failed refresh preserves last known reserved gauge');
  assert.equal(await gaugeValue(buildSlotsClaimed), 4, 'failed refresh preserves last known claimed gauge');
  assert.equal((await counterValue(buildSlotCleanupFailuresTotal, { stage: 'refresh' })) - fail0, 1);

  const recovered = await refreshBuildSlotGauges({
    $queryRaw: async () => [{ status: 'RESERVED', count: 2n }],
    $transaction: async () => { throw new Error('unused'); },
  });
  assert.deepEqual(recovered, { reserved: 2, claimed: 0 });
  assert.equal(await gaugeValue(buildSlotsReserved), 2);
  assert.equal(await gaugeValue(buildSlotsClaimed), 0, 'successful refresh resets a formerly present status');
});

test('new process registry starts fresh while PostgreSQL-backed gauges are restored by refresh', async () => {
  const metricsUrl = pathToFileURL(new URL('../dist/src/monitoring/metrics.js', import.meta.url).pathname).href;
  const child = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const m = await import(${JSON.stringify(metricsUrl)});
    const values = await Promise.all([m.buildSlotsReserved.get(), m.buildSlotsClaimed.get(), m.buildSlotsReclaimedTotal.get()]);
    process.stdout.write(JSON.stringify(values.map(x => x.values[0]?.value ?? 0)));
  `], { encoding: 'utf8', timeout: 10000 });
  assert.deepEqual(JSON.parse(child), [0, 0, 0], 'new process starts with zero gauges and process-local counters');
});
