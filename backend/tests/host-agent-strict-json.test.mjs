import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStrictJson, StrictJsonError } from '../dist/src/services/host-agent/strict-json.js';

test('strict JSON accepts exact nested values and rejects duplicate keys at every depth', () => {
  assert.equal(JSON.stringify(parseStrictJson(Buffer.from('{"a":1,"nested":{"b":true}}'))), '{"a":1,"nested":{"b":true}}');
  for (const raw of ['{"a":1,"a":2}', '{"x":{"a":1,"a":2}}', '{} {}', '{"x":1,}', '[1,]']) {
    assert.throws(() => parseStrictJson(Buffer.from(raw)), StrictJsonError);
  }
  assert.throws(() => parseStrictJson(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])), StrictJsonError);
});
