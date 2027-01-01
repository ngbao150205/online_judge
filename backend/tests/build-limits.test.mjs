import assert from 'node:assert/strict';
import { test } from 'node:test';
import { status } from '@grpc/grpc-js';
import {
  BuildRpcError,
  DEFAULT_BUILD_RESOURCE_LIMITS,
  resolveBuildLimits,
} from '../dist/src/services/build/build-control.service.js';

test('resolveBuildLimits returns defensive copy of defaults and valid overrides', () => {
  const defaults = resolveBuildLimits(undefined);
  assert.deepEqual(defaults, { timeLimitMs: 60000, memoryLimitMiB: 512, outputLimitBytes: 1048576 });
  assert.notEqual(defaults, DEFAULT_BUILD_RESOURCE_LIMITS);
  defaults.timeLimitMs = 1;
  assert.equal(DEFAULT_BUILD_RESOURCE_LIMITS.timeLimitMs, 60000);

  const custom = resolveBuildLimits({ timeLimitMs: 90000, memoryLimitMiB: 1024, outputLimitBytes: 2097152 });
  assert.deepEqual(custom, { timeLimitMs: 90000, memoryLimitMiB: 1024, outputLimitBytes: 2097152 });
});

test('resolveBuildLimits rejects non-positive or non-integer limits fail-closed', () => {
  const badCases = [
    { timeLimitMs: 0, memoryLimitMiB: 512, outputLimitBytes: 1048576 },
    { timeLimitMs: -1, memoryLimitMiB: 512, outputLimitBytes: 1048576 },
    { timeLimitMs: 1.5, memoryLimitMiB: 512, outputLimitBytes: 1048576 },
    { timeLimitMs: Number.NaN, memoryLimitMiB: 512, outputLimitBytes: 1048576 },
    { timeLimitMs: 60000, memoryLimitMiB: 0, outputLimitBytes: 1048576 },
    { timeLimitMs: 60000, memoryLimitMiB: Number.POSITIVE_INFINITY, outputLimitBytes: 1048576 },
    { timeLimitMs: 60000, memoryLimitMiB: 512, outputLimitBytes: -1024 },
  ];
  for (const invalid of badCases) {
    assert.throws(
      () => resolveBuildLimits(invalid),
      err => err instanceof BuildRpcError &&
        err.grpcCode === status.FAILED_PRECONDITION &&
        err.safeCode === 'BUILD_LIMITS_INVALID',
    );
  }
});
