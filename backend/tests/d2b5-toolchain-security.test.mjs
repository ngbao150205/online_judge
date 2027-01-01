import assert from 'node:assert/strict';
import test from 'node:test';

import { requiredBuildCapability } from '../dist/src/services/build/build-control.service.js';
import {
  resolveLanguageProfiles,
  selectedImageDigest,
} from '../dist/src/services/execution/acceptance.service.js';

function assertThrowsCode(fn, expectedCode) {
  assert.throws(fn, err => {
    const hay = `${err?.code ?? ''} ${err?.details ?? ''} ${err?.message ?? ''}`;
    assert.ok(hay.includes(expectedCode), `expected error containing ${expectedCode}, got ${hay}`);
    return true;
  });
}

test('D2-B5 requiredBuildCapability matches exact approved profiles only', () => {
  assert.equal(requiredBuildCapability('cpp', 'linux-amd64-cpp-gcc14'), 'cpp.gcc14');
  assert.equal(requiredBuildCapability('cpp', 'linux-arm64-cpp-gcc14'), 'cpp.gcc14');
  assert.equal(requiredBuildCapability('python', 'linux-amd64-python312'), 'python.3.12');
  assert.equal(requiredBuildCapability('python', 'linux-arm64-python312'), 'python.3.12');

  assert.equal(requiredBuildCapability('c', 'linux-amd64-c-gcc14'), 'c.gcc14');

  for (const [lang, profile] of [
    ['cpp', 'evil-cpp-gcc14'],
    ['cpp', 'linux-riscv64-cpp-gcc14'],
    ['cpp', 'linux-amd64-python312'],
    ['python', 'evil-python312'],
    ['python', 'linux-riscv64-python312'],
    ['python', 'linux-amd64-cpp-gcc14'],
    ['c', 'linux-arm64-c-gcc14'],
    ['c', 'linux-amd64-cpp-gcc14'],
    ['cpp', 'linux-amd64-c-gcc14'],
    ['js', 'linux-amd64-node20'],
    ['ts', 'linux-amd64-ts'],
    ['cpp', ''],
  ]) {
    assertThrowsCode(() => requiredBuildCapability(lang, profile), 'BUILD_TOOLCHAIN_PROFILE_UNSUPPORTED');
  }
});

test('D2-B5 selectedImageDigest fails closed on unsupported language and invalid/uppercase digests', () => {
  const validLower = `sha256:${'a'.repeat(64)}`;
  const settings = { cppImageDigest: validLower, pythonImageDigest: validLower };
  assert.equal(selectedImageDigest({ language: 'cpp' }, settings), validLower);
  assert.equal(selectedImageDigest({ language: 'python' }, settings), validLower);

  assert.equal(selectedImageDigest({ language: 'c' }, settings), validLower);
  assertThrowsCode(() => selectedImageDigest({ language: 'cpp' }, { ...settings, targetPlatform: 'linux/arm64' }), 'EXECUTION_LANGUAGE_UNSUPPORTED');
  assertThrowsCode(() => selectedImageDigest({ language: 'python' }, { ...settings, targetPlatform: 'linux/arm64' }), 'EXECUTION_LANGUAGE_UNSUPPORTED');
  assertThrowsCode(() => selectedImageDigest({ language: 'c' }, { ...settings, targetPlatform: 'linux/arm64' }), 'EXECUTION_LANGUAGE_UNSUPPORTED');
  for (const lang of ['js', 'ts', 'javascript', 'typescript', '']) {
    assertThrowsCode(() => selectedImageDigest({ language: lang }, settings), 'EXECUTION_LANGUAGE_UNSUPPORTED');
  }
  for (const bad of [
    undefined,
    '',
    'gcc:14',
    'gcc:latest',
    'deadbeef',
    `sha512:${'a'.repeat(128)}`,
    `sha256:${'a'.repeat(63)}`,
    `sha256:${'a'.repeat(65)}`,
    `sha256:${'A'.repeat(64)}`,
  ]) {
    assertThrowsCode(() => selectedImageDigest({ language: 'c' }, { cppImageDigest: bad, pythonImageDigest: validLower }), 'EXECUTION_TOOLCHAIN_NOT_CONFIGURED');
    assertThrowsCode(
      () => selectedImageDigest({ language: 'cpp' }, { cppImageDigest: bad, pythonImageDigest: validLower }),
      'EXECUTION_TOOLCHAIN_NOT_CONFIGURED',
    );
    assertThrowsCode(
      () => selectedImageDigest({ language: 'python' }, { cppImageDigest: validLower, pythonImageDigest: bad }),
      'EXECUTION_TOOLCHAIN_NOT_CONFIGURED',
    );
  }
});

test('D2-B5 resolveLanguageProfiles fails closed without falling back to python', () => {
  assert.deepEqual(resolveLanguageProfiles('cpp', 'amd64'), {
    imageProfile: 'linux-amd64-cpp-gcc14',
    abiProfile: 'gcc-14-linux-amd64',
  });
  assert.deepEqual(resolveLanguageProfiles('python', 'arm64'), {
    imageProfile: 'linux-arm64-python312',
    abiProfile: 'python-3.12-linux-arm64',
  });
  assert.deepEqual(resolveLanguageProfiles('c', 'amd64'), { imageProfile: 'linux-amd64-c-gcc14', abiProfile: 'gcc-14-linux-amd64' });
  assertThrowsCode(() => resolveLanguageProfiles('c', 'arm64'), 'EXECUTION_LANGUAGE_UNSUPPORTED');
  for (const lang of ['js', 'ts', 'javascript', 'typescript', '']) {
    assertThrowsCode(() => resolveLanguageProfiles(lang, 'amd64'), 'EXECUTION_LANGUAGE_UNSUPPORTED');
  }
});

test('SPV2 Node build planning is opt-in, exact, pinned and AMD64 only', async () => {
  const { selectNewBuildPlan } = await import('../dist/src/services/execution/acceptance.service.js');
  const digest = `sha256:${'a'.repeat(64)}`;
  for (const [language, suffix, capability] of [
    ['javascript', 'js', 'javascript.node24'], ['typescript', 'ts59', 'typescript.tsc59'],
  ]) {
    const imageProfile = 'linux-amd64-node24-' + suffix;
    const settings = { nodeBuildsEnabled: true, nodeImageDigest: digest };
    assert.deepEqual(selectNewBuildPlan(language, settings), {
      targetPlatform: 'linux/amd64', imageProfile, abiProfile: 'node-24-linux-amd64', toolchainDigest: digest,
    });
    assert.equal(requiredBuildCapability(language, imageProfile), capability);
    assertThrowsCode(() => requiredBuildCapability(language === 'javascript' ? 'typescript' : 'javascript', imageProfile),
      'BUILD_TOOLCHAIN_PROFILE_UNSUPPORTED');
    assertThrowsCode(() => selectNewBuildPlan(language, { nodeImageDigest: digest }), 'EXECUTION_LANGUAGE_UNSUPPORTED');
    assertThrowsCode(() => selectNewBuildPlan(language, { ...settings, targetPlatform: 'linux/arm64' }), 'EXECUTION_LANGUAGE_UNSUPPORTED');
    for (const nodeImageDigest of [undefined, 'node:24', digest.toUpperCase()]) {
      assertThrowsCode(() => selectNewBuildPlan(language, { ...settings, nodeImageDigest }), 'EXECUTION_TOOLCHAIN_NOT_CONFIGURED');
    }
  }
});


test('Node admission stays off when only the digest is configured', async () => {
  const { readEnvironment } = await import('../dist/src/config/env.js');
  const env = { DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/unused', JWT_SECRET: 'test-only-secret' };
  const digest = `sha256:${'a'.repeat(64)}`;
  assert.equal(readEnvironment({ ...env, EXECUTION_NODE_IMAGE_DIGEST: digest }).EXECUTION_NODE_BUILDS_ENABLED, false);
  assert.equal(readEnvironment({ ...env, EXECUTION_NODE_IMAGE_DIGEST: digest, EXECUTION_NODE_BUILDS_ENABLED: 'true' }).EXECUTION_NODE_BUILDS_ENABLED, true);
  assert.throws(() => readEnvironment({ ...env, EXECUTION_NODE_BUILDS_ENABLED: 'true' }), /EXECUTION_NODE_IMAGE_DIGEST/);
});
