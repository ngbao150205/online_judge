import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculateGrantUsability } from '../dist/src/services/host-agent/grant-usability.js';

const NOW = new Date('2026-12-17T12:00:00.000Z');
const EXPIRY = new Date('2026-12-17T12:01:00.000Z');

test('issuance replay is usable only for a currently issued grant with open authority', () => {
  assert.deepEqual(calculateGrantUsability('ISSUED', null, EXPIRY, null, NOW), {
    currentUsability: 'USABLE', currentUsabilityCode: null,
  });
  assert.deepEqual(calculateGrantUsability('ISSUED', null, EXPIRY, 'PARENT_GATE_CLOSED', NOW), {
    currentUsability: 'UNUSABLE', currentUsabilityCode: 'PARENT_GATE_CLOSED',
  });
  for (const status of ['CANCEL_REQUESTED', 'SETTLED', 'DENIED', 'UNRESOLVED']) {
    assert.deepEqual(calculateGrantUsability(status, null, EXPIRY, null, NOW), {
      currentUsability: 'UNUSABLE', currentUsabilityCode: 'GRANT_NOT_ISSUABLE',
    }, `${status} cannot be reported usable`);
  }
  assert.deepEqual(calculateGrantUsability('ISSUED', null, NOW, null, NOW), {
    currentUsability: 'EXPIRED', currentUsabilityCode: null,
  });
  assert.deepEqual(calculateGrantUsability('SETTLED', NOW, EXPIRY, null, NOW), {
    currentUsability: 'CONSUMED', currentUsabilityCode: null,
  });
});
