import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readEnvironment } from '../src/config/env.ts';
import {
  PermitKeyConfigError,
  assertSafeVerificationKeyRotation,
  loadHostPermitCryptoConfig,
} from '../src/security/host-agent/key-config.ts';
import {
  PermitCryptoError,
  calculateLaunchPermitDigest,
  canonicalizeLaunchPermit,
  permitDigestMatches,
  signLaunchPermit,
  verifyLaunchPermit,
} from '../src/security/host-agent/permit-crypto.ts';
import {
  canonicalizeLaunchPermitV2,
  decodeLaunchPermitV2Canonical,
  signLaunchPermitV2,
  verifyLaunchPermitV2,
} from '../src/security/host-agent/permit-crypto-v2.ts';

const NOW = 1_900_000_000n;
const claim = overrides => ({
  grantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  hostId: 'host-01',
  workerId: 'worker-01',
  workerBootId: 'boot-01',
  executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  buildJobId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  buildAttemptId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  generation: '7',
  workspaceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  policyDigest: 'ab'.repeat(32),
  expiresAtUnixSeconds: (NOW + 300n).toString(),
  ...overrides,
});

function pair() {
  return generateKeyPairSync('ed25519');
}

async function testConfig(entries, activeKeyId, activePair, root, maxTtl = '3600') {
  const privateKeyFile = path.join(root, `${activeKeyId}.private.pem`);
  const ringFile = path.join(root, 'verification-keys.json');
  await writeFile(privateKeyFile, activePair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  await chmod(privateKeyFile, 0o600);
  await writeFile(ringFile, JSON.stringify({
    formatVersion: 1,
    keys: entries.map(([keyId, keyPair]) => ({
      keyId, publicKeyPem: keyPair.publicKey.export({ type: 'spki', format: 'pem' }),
    })),
  }));
  return loadHostPermitCryptoConfig({
    HOST_AGENT_PERMIT_CRYPTO_ENABLED: true,
    HOST_AGENT_PERMIT_ACTIVE_KEY_ID: activeKeyId,
    HOST_AGENT_PERMIT_PRIVATE_KEY_FILE: privateKeyFile,
    HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE: ringFile,
    HOST_AGENT_PERMIT_FORMAT_VERSION: '1',
    HOST_AGENT_PERMIT_MAX_TTL_SECONDS: maxTtl,
  });
}

async function tempDirectory(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'host-permit-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const cryptoError = code => error => error instanceof PermitCryptoError && error.code === code;
const configError = code => error => error instanceof PermitKeyConfigError && error.code === code;

test('Ed25519 permit signing is deterministic and matching key verifies the exact canonical bytes', async t => {
  const root = await tempDirectory(t);
  const signing = pair();
  const config = await testConfig([['permit-test-1', signing]], 'permit-test-1', signing, root);
  const first = signLaunchPermit(claim(), config, { nowUnixSeconds: NOW });
  const second = signLaunchPermit(claim(), config, { nowUnixSeconds: NOW });
  assert.deepEqual(first.canonicalBytes, second.canonicalBytes);
  assert.equal(first.permit.signature, second.permit.signature, 'Ed25519 signing is deterministic for identical bytes');
  assert.deepEqual(first.permitDigest, second.permitDigest);
  const verified = verifyLaunchPermit(first.permit, config, {
    nowUnixSeconds: NOW, expectedDigest: first.permitDigest,
  });
  assert.deepEqual(verified.canonicalBytes, first.canonicalBytes);
  assert.deepEqual(verified.permitDigest, first.permitDigest);
  assert.equal(permitDigestMatches(first.permitDigest, verified.permitDigest), true);
  assert.equal(first.permit.payload.keyId, 'permit-test-1');
});

test('fixed JHLP/1 canonical byte vector and SHA-256 payload digest are stable', () => {
  const payload = {
    formatVersion: 1, keyId: 'permit-2026-01', ...claim({ expiresAtUnixSeconds: '2000000123' }),
  };
  const canonical = canonicalizeLaunchPermit(payload);
  assert.equal(canonical.toString('hex'), '4a554447452d484f53542d5045524d4954000001002461616161616161612d616161612d346161612d386161612d6161616161616161616161610007686f73742d30310009776f726b65722d30310007626f6f742d3031002462626262626262622d626262622d346262622d386262622d626262626262626262626262002463636363636363632d636363632d346363632d386363632d636363636363636363636363002464646464646464642d646464642d346464642d386464642d6464646464646464646464640000000000000007002465656565656565652d656565652d346565652d386565652d656565656565656565656565abababababababababababababababababababababababababababababababab000e7065726d69742d323032362d3031000000007735947b');
  assert.equal(canonical.length, 303);
  assert.equal(calculateLaunchPermitDigest(payload).toString('hex'), 'dd64643cc5fa493ca1991fb7b247e130a9a7b3a33b7826d846cb39d078287bcb');
  assert.deepEqual(calculateLaunchPermitDigest(payload), calculateLaunchPermitDigest({
    ...payload,
    grantId: payload.grantId.toUpperCase(),
  }), 'UUID input casing has one canonical representation');
  assert.notDeepEqual(calculateLaunchPermitDigest(payload), calculateLaunchPermitDigest({
    ...payload, generation: '8',
  }));
  assert.notDeepEqual(calculateLaunchPermitDigest(payload), calculateLaunchPermitDigest({
    ...payload, workspaceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  }));
  assert.notDeepEqual(calculateLaunchPermitDigest(payload), calculateLaunchPermitDigest({
    ...payload, policyDigest: 'cd'.repeat(32),
  }));
  assert.equal(calculateLaunchPermitDigest(payload).length, 32);
});

test('fixed JHLP/2 cross-language vector preserves canonical bytes, digest and Ed25519 signature', () => {
  const seed = Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex');
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey);
  assert.equal(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
    'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
  const payload = {
    formatVersion: 2, grantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hostId: 'host-01', workerId: 'worker-01', workerBootId: 'boot-01',
    agentInstanceId: '11111111-1111-4111-8111-111111111111', hostBootId: '22222222-2222-4222-8222-222222222222',
    executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', buildJobId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    buildAttemptId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', generation: '7', workspaceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    policyDigestHex: 'ab'.repeat(32), keyId: 'test-v2-1', expiresAtUnixSeconds: '2000000123',
  };
  const canonical = canonicalizeLaunchPermitV2(payload);
  assert.equal(canonical.length, 374);
  assert.equal(createHash('sha256').update(canonical).digest('hex'), '682b436d48dc749a60ae53ff2da0e658c61ef8029592cea120b1f009a4b6f768');
  assert.deepEqual(decodeLaunchPermitV2Canonical(canonical), payload);
  const config = { activeSigningKeyId: 'test-v2-1', privateSigningKey: privateKey,
    verificationKeyRing: new Map([['test-v2-1', publicKey]]), maxPermitLifetimeSeconds: 1_000_000_000n };
  const signed = signLaunchPermitV2(Object.fromEntries(Object.entries(payload).filter(([key]) => !['formatVersion', 'keyId'].includes(key))), config, 1_900_000_000n);
  assert.equal(signed.signatureBase64url, '17zi6YB5RSYBUoDrhOkNPgz0NT27_ljvsO7JUEjDfnxgOeO28lOxnbQtfjuMhH2oOJfe3yfS4wN4hCiMkXTWDA');
  assert.deepEqual(verifyLaunchPermitV2({ payload: signed.payload, digestHex: signed.digestHex, signatureBase64url: signed.signatureBase64url }, config.verificationKeyRing, 1_900_000_000n), payload);
  assert.throws(() => decodeLaunchPermitV2Canonical(Buffer.concat([canonical, Buffer.from([0])])));
  assert.throws(() => canonicalizeLaunchPermitV2({ ...payload, formatVersion: 1 }));
});

test('verification rejects wrong keys, changed payload/signature, unknown fields and unsupported versions', async t => {
  const root = await tempDirectory(t);
  const signing = pair();
  const wrong = pair();
  const config = await testConfig([['permit-test-1', signing]], 'permit-test-1', signing, root);
  const signed = signLaunchPermit(claim(), config, { nowUnixSeconds: NOW }).permit;
  assert.throws(() => verifyLaunchPermit(signed, {
    ...config, verificationKeyRing: new Map([['permit-test-1', wrong.publicKey]]),
  }, { nowUnixSeconds: NOW }), cryptoError('PERMIT_SIGNATURE_INVALID'));
  assert.throws(() => verifyLaunchPermit({ ...signed, payload: { ...signed.payload, grantId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' } }, config,
    { nowUnixSeconds: NOW }), cryptoError('PERMIT_SIGNATURE_INVALID'));
  const changedSignature = `${signed.signature[0] === 'A' ? 'B' : 'A'}${signed.signature.slice(1)}`;
  let invalidSignatureError;
  assert.throws(() => verifyLaunchPermit({ ...signed, signature: changedSignature }, config,
    { nowUnixSeconds: NOW }), error => {
      invalidSignatureError = error;
      return cryptoError('PERMIT_SIGNATURE_INVALID')(error);
    });
  assert.ok(!JSON.stringify(invalidSignatureError).includes(changedSignature), 'signature is not included in serialized errors');
  assert.ok(!invalidSignatureError.message.includes(changedSignature), 'signature is not included in public error text');
  assert.throws(() => verifyLaunchPermit({ ...signed, unexpected: true }, config,
    { nowUnixSeconds: NOW }), cryptoError('PERMIT_ENVELOPE_INVALID'));
  assert.throws(() => verifyLaunchPermit({ ...signed, payload: { ...signed.payload, unexpected: true } }, config,
    { nowUnixSeconds: NOW }), cryptoError('PERMIT_PAYLOAD_INVALID'));
  const validMutations = [
    { hostId: 'host-02' },
    { workerId: 'worker-02' },
    { workerBootId: 'boot-02' },
    { executionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
    { buildJobId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
    { buildAttemptId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
    { generation: '8' },
    { workspaceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
    { policyDigest: 'cd'.repeat(32) },
    { expiresAtUnixSeconds: (NOW + 301n).toString() },
  ];
  for (const change of validMutations) {
    assert.throws(() => verifyLaunchPermit({
      ...signed, payload: { ...signed.payload, ...change },
    }, config, { nowUnixSeconds: NOW }), cryptoError('PERMIT_SIGNATURE_INVALID'),
    `a signature must bind ${Object.keys(change)[0]}`);
  }
  assert.throws(() => verifyLaunchPermit({ ...signed, payload: { ...signed.payload, formatVersion: 2 } }, config,
    { nowUnixSeconds: NOW }), cryptoError('PERMIT_FORMAT_VERSION_UNSUPPORTED'));
  assert.throws(() => verifyLaunchPermit({ ...signed, payload: { ...signed.payload, keyId: 'unknown-key' } }, config,
    { nowUnixSeconds: NOW }), cryptoError('PERMIT_KEY_ID_UNKNOWN'));
});

test('canonicalization rejects missing fields, malformed UUIDs, unsafe generations and invalid digest values', () => {
  const payload = { formatVersion: 1, keyId: 'permit-test-1', ...claim() };
  const { generation: _generation, ...withoutGeneration } = payload;
  assert.throws(() => canonicalizeLaunchPermit(withoutGeneration), cryptoError('PERMIT_PAYLOAD_INVALID'));
  assert.throws(() => canonicalizeLaunchPermit({ ...payload, grantId: 'not-a-uuid' }), cryptoError('PERMIT_UUID_INVALID'));
  assert.throws(() => canonicalizeLaunchPermit({ ...payload, generation: 7 }), cryptoError('PERMIT_GENERATION_INVALID'));
  assert.throws(() => canonicalizeLaunchPermit({ ...payload, generation: '07' }), cryptoError('PERMIT_GENERATION_INVALID'));
  assert.throws(() => canonicalizeLaunchPermit({ ...payload, generation: '9223372036854775808' }), cryptoError('PERMIT_GENERATION_INVALID'));
  assert.throws(() => canonicalizeLaunchPermit({ ...payload, hostId: 'host/name' }), cryptoError('PERMIT_ID_INVALID'));
  assert.throws(() => canonicalizeLaunchPermit({ ...payload, policyDigest: 'sha256:' + 'ab'.repeat(32) }), cryptoError('PERMIT_POLICY_DIGEST_INVALID'));
  assert.throws(() => canonicalizeLaunchPermit({ ...payload, expiresAtUnixSeconds: '01' }), cryptoError('PERMIT_EXPIRY_INVALID'));
  assert.throws(() => canonicalizeLaunchPermit({ ...payload, formatVersion: 0 }), cryptoError('PERMIT_FORMAT_VERSION_UNSUPPORTED'));
  const customPrototype = Object.assign(Object.create({ inherited: true }), payload);
  assert.throws(() => canonicalizeLaunchPermit(customPrototype), cryptoError('PERMIT_PAYLOAD_INVALID'));
  assert.throws(() => permitDigestMatches(Buffer.alloc(31), Buffer.alloc(32)), cryptoError('PERMIT_DIGEST_INVALID'));
  assert.equal(permitDigestMatches(Buffer.alloc(32), Buffer.alloc(32, 1)), false);
});

test('permit expiry is UTC Unix seconds, strictly enforced, and bounded only by configured maximum lifetime', async t => {
  const root = await tempDirectory(t);
  const signing = pair();
  const config = await testConfig([['permit-test-1', signing]], 'permit-test-1', signing, root, '600');
  const signed = signLaunchPermit(claim({ expiresAtUnixSeconds: (NOW + 600n).toString() }), config,
    { nowUnixSeconds: NOW });
  assert.doesNotThrow(() => verifyLaunchPermit(signed.permit, config, { nowUnixSeconds: NOW }));
  assert.throws(() => signLaunchPermit(claim({ expiresAtUnixSeconds: NOW.toString() }), config,
    { nowUnixSeconds: NOW }), cryptoError('PERMIT_EXPIRED'));
  assert.throws(() => verifyLaunchPermit(signed.permit, config, {
    nowUnixSeconds: NOW + 600n,
  }), cryptoError('PERMIT_EXPIRED'));
  assert.throws(() => signLaunchPermit(claim({ expiresAtUnixSeconds: (NOW + 601n).toString() }), config,
    { nowUnixSeconds: NOW }), cryptoError('PERMIT_LIFETIME_EXCEEDED'));
  assert.throws(() => canonicalizeLaunchPermit({
    formatVersion: 1, keyId: 'permit-test-1', ...claim({ expiresAtUnixSeconds: 'not-a-timestamp' }),
  }), cryptoError('PERMIT_EXPIRY_INVALID'));
});

test('environment defaults preserve legacy startup; enabled capability requires explicit version, files, IDs and TTL', () => {
  const base = {
    DATABASE_URL: 'postgresql://test:test@localhost/test', JWT_SECRET: 'test-secret',
  };
  const v2 = {
    HOST_AGENT_PERMIT_V2_ACTIVE_KEY_ID: 'key-2',
    HOST_AGENT_PERMIT_V2_PRIVATE_KEY_FILE: '/run/secrets/private-v2.pem',
    HOST_AGENT_PERMIT_V2_VERIFICATION_KEYS_FILE: '/run/secrets/public-ring-v2.json',
    HOST_AGENT_PERMIT_V2_MAX_TTL_SECONDS: '120',
  };
  assert.equal(readEnvironment({ ...base, HOST_AGENT_PERMIT_FORMAT_VERSION: 'malformed' }).HOST_AGENT_PERMIT_CRYPTO_ENABLED, false);
  assert.throws(() => readEnvironment({ ...base, HOST_AGENT_PERMIT_CRYPTO_ENABLED: 'true' }),
    /HOST_AGENT_PERMIT_ACTIVE_KEY_ID.*HOST_AGENT_PERMIT_PRIVATE_KEY_FILE/);
  assert.throws(() => readEnvironment({
    ...base, ...v2, HOST_AGENT_PERMIT_CRYPTO_ENABLED: 'true', HOST_AGENT_PERMIT_ACTIVE_KEY_ID: 'key-1',
    HOST_AGENT_PERMIT_PRIVATE_KEY_FILE: '/run/secrets/private.pem',
    HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE: '/run/secrets/public-ring.json',
    HOST_AGENT_PERMIT_FORMAT_VERSION: '2', HOST_AGENT_PERMIT_MAX_TTL_SECONDS: '60',
  }), /HOST_AGENT_PERMIT_FORMAT_VERSION/);
  assert.throws(() => readEnvironment({
    ...base, ...v2, HOST_AGENT_PERMIT_CRYPTO_ENABLED: 'true', HOST_AGENT_PERMIT_ACTIVE_KEY_ID: 'key-1',
    HOST_AGENT_PERMIT_PRIVATE_KEY_FILE: '/run/secrets/private.pem',
    HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE: '/run/secrets/public-ring.json',
    HOST_AGENT_PERMIT_FORMAT_VERSION: '1', HOST_AGENT_PERMIT_MAX_TTL_SECONDS: '0',
  }), /HOST_AGENT_PERMIT_MAX_TTL_SECONDS/);
  const valid = readEnvironment({
    ...base, ...v2, HOST_AGENT_PERMIT_CRYPTO_ENABLED: 'true', HOST_AGENT_PERMIT_ACTIVE_KEY_ID: 'key-1',
    HOST_AGENT_PERMIT_PRIVATE_KEY_FILE: '/run/secrets/private.pem',
    HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE: '/run/secrets/public-ring.json',
    HOST_AGENT_PERMIT_FORMAT_VERSION: '1', HOST_AGENT_PERMIT_MAX_TTL_SECONDS: '120',
  });
  assert.equal(valid.HOST_AGENT_PERMIT_MAX_TTL_SECONDS, '120');
});

test('key loading fails closed for missing, malformed, wrong-type, duplicate and mismatched keys without leaking PEM', async t => {
  const root = await tempDirectory(t);
  const signing = pair();
  const other = pair();
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const base = async (entries, active, privatePair = signing) => {
    const privateKeyFile = path.join(root, 'private.pem');
    const ringFile = path.join(root, 'ring.json');
    await writeFile(privateKeyFile, privatePair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    await chmod(privateKeyFile, 0o600);
    await writeFile(ringFile, JSON.stringify({ formatVersion: 1, keys: entries }));
    return {
      HOST_AGENT_PERMIT_CRYPTO_ENABLED: true, HOST_AGENT_PERMIT_ACTIVE_KEY_ID: active,
      HOST_AGENT_PERMIT_PRIVATE_KEY_FILE: privateKeyFile,
      HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE: ringFile,
      HOST_AGENT_PERMIT_FORMAT_VERSION: '1', HOST_AGENT_PERMIT_MAX_TTL_SECONDS: '600',
    };
  };
  const pub = keyPair => keyPair.publicKey.export({ type: 'spki', format: 'pem' });
  const validRing = [{ keyId: 'key-1', publicKeyPem: pub(signing) }];

  assert.throws(() => loadHostPermitCryptoConfig({ HOST_AGENT_PERMIT_CRYPTO_ENABLED: false }), configError('PERMIT_CRYPTO_DISABLED'));
  assert.throws(() => loadHostPermitCryptoConfig({
    HOST_AGENT_PERMIT_CRYPTO_ENABLED: true, HOST_AGENT_PERMIT_ACTIVE_KEY_ID: 'key-1',
    HOST_AGENT_PERMIT_PRIVATE_KEY_FILE: undefined, HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE: '/missing',
    HOST_AGENT_PERMIT_FORMAT_VERSION: '1', HOST_AGENT_PERMIT_MAX_TTL_SECONDS: '600',
  }), configError('PERMIT_CRYPTO_CONFIGURATION_MISSING'));

  let settings = await base(validRing, 'missing-private');
  settings.HOST_AGENT_PERMIT_PRIVATE_KEY_FILE = path.join(root, 'not-present.pem');
  assert.throws(() => loadHostPermitCryptoConfig(settings), configError('PERMIT_KEY_FILE_UNAVAILABLE'));

  const privatePath = settings.HOST_AGENT_PERMIT_PRIVATE_KEY_FILE;
  const ringPath = settings.HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE;
  const secretPem = '-----BEGIN PRIVATE KEY-----\nTEST-PRIVATE-SECRET\n-----END PRIVATE KEY-----';
  await writeFile(privatePath, secretPem, { mode: 0o600 }); await chmod(privatePath, 0o600);
  let captured = '';
  const oldError = console.error;
  console.error = (...args) => { captured += args.join(' '); };
  let malformedError;
  try { assert.throws(() => loadHostPermitCryptoConfig(settings), error => { malformedError = error; return error.code === 'PERMIT_PRIVATE_KEY_INVALID'; }); }
  finally { console.error = oldError; }
  assert.ok(!malformedError.message.includes(secretPem));
  assert.ok(!JSON.stringify(malformedError).includes('TEST-PRIVATE-SECRET'));
  assert.equal(captured, '', 'key loader does not log cryptographic material');

  await writeFile(privatePath, rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 }); await chmod(privatePath, 0o600);
  settings = await base(validRing, 'key-1', rsa);
  assert.throws(() => loadHostPermitCryptoConfig(settings), configError('PERMIT_PRIVATE_KEY_TYPE_INVALID'));

  settings = await base([{ keyId: 'key-1', publicKeyPem: pub(signing) }, { keyId: 'key-1', publicKeyPem: pub(signing) }], 'key-1');
  assert.throws(() => loadHostPermitCryptoConfig(settings), configError('PERMIT_KEY_ID_DUPLICATE'));
  settings = await base([{ keyId: 'key-1', publicKeyPem: pub(rsa) }], 'key-1');
  assert.throws(() => loadHostPermitCryptoConfig(settings), configError('PERMIT_PUBLIC_KEY_TYPE_INVALID'));
  settings = await base([{ keyId: 'key-1', publicKeyPem: pub(other) }], 'key-1');
  assert.throws(() => loadHostPermitCryptoConfig(settings), configError('PERMIT_ACTIVE_KEY_PAIR_MISMATCH'));
  settings = await base([], 'key-1');
  assert.throws(() => loadHostPermitCryptoConfig(settings), configError('PERMIT_KEY_RING_INVALID'));
  settings = await base([{ keyId: 'bad key', publicKeyPem: pub(signing) }], 'bad key');
  assert.throws(() => loadHostPermitCryptoConfig(settings), configError('PERMIT_KEY_ID_INVALID'));

  const valid = await testConfig([['key-1', signing], ['key-2', other]], 'key-1', signing, root);
  assert.equal(valid.verificationKeyRing.size, 2, 'multiple verification keys are accepted');
  assert.ok((await readFile(privatePath, 'utf8')).includes('PRIVATE KEY'));
});

test('rotation overlaps old public keys, blocks removal with outstanding permits, and removes expired keys safely', async t => {
  const root = await tempDirectory(t);
  const oldPair = pair(); const newPair = pair();
  const overlapping = await testConfig([['old-key', oldPair], ['new-key', newPair]], 'new-key', newPair, root);
  const oldSigned = signLaunchPermit(claim(), {
    ...overlapping, activeSigningKeyId: 'old-key', privateSigningKey: oldPair.privateKey,
  }, { nowUnixSeconds: NOW });
  const newSigned = signLaunchPermit(claim({ grantId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }), overlapping,
    { nowUnixSeconds: NOW });
  assert.equal(newSigned.permit.payload.keyId, 'new-key', 'only the configured active key signs new permits');
  assert.equal(verifyLaunchPermit(oldSigned.permit, overlapping, { nowUnixSeconds: NOW }).payload.keyId, 'old-key');
  assert.equal(verifyLaunchPermit(newSigned.permit, overlapping, { nowUnixSeconds: NOW }).payload.keyId, 'new-key');
  assert.doesNotThrow(() => assertSafeVerificationKeyRotation(['old-key'], ['old-key', 'new-key'], ['old-key']));
  assert.throws(() => assertSafeVerificationKeyRotation(['old-key', 'new-key'], ['new-key'], ['old-key']),
    configError('PERMIT_KEY_HAS_OUTSTANDING_PERMITS'));
  assert.throws(() => verifyLaunchPermit(oldSigned.permit, overlapping, { nowUnixSeconds: NOW + 300n }),
    cryptoError('PERMIT_EXPIRED'));
  assert.doesNotThrow(() => assertSafeVerificationKeyRotation(['old-key', 'new-key'], ['new-key'], []),
    'rotation may remove old verification material only after the durable caller reports no valid outstanding permits');
  const newOnly = await testConfig([['new-key', newPair]], 'new-key', newPair, root);
  assert.equal(verifyLaunchPermit(newSigned.permit, newOnly, { nowUnixSeconds: NOW }).payload.keyId, 'new-key');
  assert.throws(() => verifyLaunchPermit(oldSigned.permit, newOnly, { nowUnixSeconds: NOW }),
    cryptoError('PERMIT_KEY_ID_UNKNOWN'));
  assert.throws(() => verifyLaunchPermit(newSigned.permit, newOnly, { nowUnixSeconds: NOW, expectedDigest: Buffer.alloc(32) }),
    cryptoError('PERMIT_DIGEST_MISMATCH'));
  assert.throws(() => signLaunchPermit(claim(), {
    ...overlapping, privateSigningKey: oldPair.privateKey,
  }, { nowUnixSeconds: NOW }), cryptoError('PERMIT_ACTIVE_KEY_PAIR_MISMATCH'));
});
