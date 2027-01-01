// SPV2 Day 2 JS/TS: disposable PostgreSQL admission, mTLS claim/fetch, no-grant reclaim.
import assert from 'node:assert/strict';
import { createHash, randomUUID, X509Certificate, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import grpc, { ServerCredentials } from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import { workerGatewayHandlers } from '../dist/src/grpc/worker-server.js';
import { activateHostAgent, registerHostAgent } from '../dist/src/services/host-agent/registration.service.js';
import { acceptExecutionRequest } from '../dist/src/services/execution/acceptance.service.js';
import { reclaimExpiredBuildLeases } from '../dist/src/services/build/build-dispatcher.service.js';

const image = 'sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1';
const ids = { user: randomUUID(), problem: randomUUID() };
const sha = v => createHash('sha256').update(v).digest('hex');
const docker = (...args) => execFileSync('docker', ['--context', 'desktop-linux', ...args], { encoding: 'utf8', timeout: 60000 });
const runId = process.env.ACCEPTANCE_RUN_ID;
const marker = 'spv2-node';

test('SPV2 JS/TS PostgreSQL admission, mTLS claim, fetch and no-grant reclaim', {
  skip: process.env.RUN_POSTGRES_INTEGRATION !== 'true',
  timeout: 240000,
}, async t => {
  assert.match(runId ?? '', /^[a-f0-9]{32}$/);
  assert.equal(process.env.DOCKER_CONTEXT, 'desktop-linux');
  for (const v of ['DOCKER_HOST', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'DOCKER_API_VERSION', 'DOCKER_CONFIG']) {
    assert.equal(process.env[v], undefined);
  }
  assert.equal(process.env.POSTGRES_TEST_IMAGE, image);
  assert.equal(docker('image', 'inspect', image, '--format', '{{.Id}}').trim(), image);

  const name = 'judge-spv2-node-' + runId;
  const password = randomBytes(24).toString('hex');
  let containerId, pool, client, certDir, grpcServer;
  const grpcClients = [];
  const streams = [];

  try {
    containerId = docker(
      'create', '--pull=never', '--name', name,
      '--label', 'judge.acceptance=' + marker,
      '--label', 'judge.acceptance.run=' + runId,
      '--memory', '512m', '--cpus', '1', '--pids-limit', '256',
      '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,size=384m',
      '-p', '127.0.0.1::5432',
      '-e', 'POSTGRES_PASSWORD=' + password,
      '-e', 'POSTGRES_DB=judge_day2_test',
      image,
    ).trim();
    assert.match(containerId, /^[a-f0-9]{64}$/);
    docker('start', containerId);

    let ready = false;
    for (let i = 0; i < 60; i++) {
      try {
        docker('exec', containerId, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'judge_day2_test');
        ready = true;
        break;
      } catch {
        await delay(500);
      }
    }
    assert.ok(ready, 'disposable database ready');

    const portText = docker('port', containerId, '5432/tcp').trim();
    assert.match(portText, /^127\.0\.0\.1:\d+$/);
    const port = Number(portText.split(':')[1]);
    pool = new pg.Pool({
      connectionString: `postgresql://postgres:${password}@127.0.0.1:${port}/judge_day2_test`,
      max: 12,
    });

    const root = new URL('../prisma/migrations/', import.meta.url);
    for (const dir of (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name).sort()) {
      const sql = await readFile(new URL(dir + '/migration.sql', root), 'utf8');
      execFileSync(
        'docker',
        ['--context', 'desktop-linux', 'exec', '-i', containerId, 'psql', '-U', 'postgres', '-d', 'judge_day2_test', '-v', 'ON_ERROR_STOP=1'],
        { input: sql, encoding: 'utf8', timeout: 60000 },
      );
    }

    await pool.query(
      'INSERT INTO users (id,name,email,pwd,role,"createdAt") VALUES ($1,$2,$3,$4,\'STUDENT\',now())',
      [ids.user, 'Fixture User', 'day2-node@example.test', 'hash'],
    );
    await pool.query(
      'INSERT INTO problems (id,title,slug,description,difficulty,"timeLimit","memoryLimit","isActive","checkerType") VALUES ($1,\'Fixture\',\'day2-node-fixture\',\'Description\',\'EASY\',1000,256,true,\'TOKENS\')',
      [ids.problem],
    );

    client = new PrismaClient({
      adapter: new PrismaPg(pool),
      transactionOptions: { maxWait: 5000, timeout: 30000 },
    });
    await client.$connect();

    certDir = await mkdtemp(path.join(tmpdir(), 'judge-day2-node-mtls-'));
    const f = n => path.join(certDir, n);
    const openssl = args => execFileSync('openssl', args, { stdio: 'ignore', timeout: 30000 });
    openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('ca.key'), '-out', f('ca.pem'), '-subj', '/CN=Day2 Node Test CA', '-days', '2']);

    async function makeCert(certName, san, usage) {
      openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', f(certName + '.key'), '-out', f(certName + '.csr'), '-subj', '/CN=' + certName]);
      await writeFile(f(certName + '.ext'), `subjectAltName=${san}\nextendedKeyUsage=${usage}\n`);
      openssl(['x509', '-req', '-in', f(certName + '.csr'), '-CA', f('ca.pem'), '-CAkey', f('ca.key'), '-CAcreateserial', '-out', f(certName + '.pem'), '-days', '2', '-extfile', f(certName + '.ext')]);
    }

    await makeCert('server', 'DNS:localhost', 'serverAuth');
    const ca = await readFile(f('ca.pem'));
    const serverCert = await readFile(f('server.pem'));
    const serverKey = await readFile(f('server.key'));

    const proto = grpc.loadPackageDefinition(protoLoader.loadSync(
      path.resolve(process.cwd(), '../proto/judge/worker/v1/worker.proto'),
      { longs: String, enums: String, defaults: true, oneofs: true },
    ));
    const gateway = proto.judge.worker.v1.WorkerGateway;
    grpcServer = new grpc.Server({
      'grpc.max_receive_message_length': 1 << 20,
      'grpc.max_send_message_length': 1 << 20,
    });
    const buildTokenKey = 'day2-node-test-token-material-at-least-32-bytes';
    grpcServer.addService(gateway.service, workerGatewayHandlers(
      { trustDomain: 'test.local', backendInstanceId: 'day2-node-backend', leaseSeconds: 600, db: client },
      { enabled: true, tokenHmacKey: buildTokenKey, tokenKeyVersion: 'test-v1', leaseSeconds: 120, maxSourceBytes: 65536, db: client },
    ));
    const grpcPort = await new Promise((resolve, reject) => grpcServer.bindAsync(
      '127.0.0.1:0',
      ServerCredentials.createSsl(ca, [{ cert_chain: serverCert, private_key: serverKey }], true),
      (e, p) => (e ? reject(e) : resolve(p)),
    ));

    const nodeDigest = 'sha256:' + 'c'.repeat(64);
    const settings = {
      canonicalEnabled: true,
      maxSnapshotBytes: 1048576,
      userWorkLimit: 1000,
      globalWorkLimit: 1000,
      outputLimitBytes: 1048576,
      policyVersion: 'spv2-node-test-v1',
      submissionTimeoutSeconds: 1800,
      buildMaxAttempts: 1,
      targetPlatform: 'linux/amd64',
      cppImageDigest: 'sha256:' + 'a'.repeat(64),
      pythonImageDigest: 'sha256:' + 'b'.repeat(64),
      nodeBuildsEnabled: true,
      nodeImageDigest: nodeDigest,
    };

    const cases = [
      {
        tag: 'js',
        language: 'javascript',
        sourceCode: 'console.log(1);',
        profile: 'linux-amd64-node24-js',
        abi: 'node-24-linux-amd64',
        capability: 'javascript.node24',
      },
      {
        tag: 'ts',
        language: 'typescript',
        sourceCode: 'const x: number = 1; console.log(x);',
        profile: 'linux-amd64-node24-ts59',
        abi: 'node-24-linux-amd64',
        capability: 'typescript.tsc59',
      },
    ];

    for (const c of cases) {
      const workerId = 'day2-node-worker-' + c.tag;
      const hostId = 'day2-node-host-' + c.tag;
      const workerBootId = 'day2-node-boot-' + c.tag;
      const workerUri = `spiffe://test.local/worker/${workerId}/pool/BUILD`;

      await makeCert('client-' + c.tag, 'URI:' + workerUri, 'clientAuth');
      const clientCert = await readFile(f('client-' + c.tag + '.pem'));
      const clientKey = await readFile(f('client-' + c.tag + '.key'));
      const fingerprint = sha(new X509Certificate(clientCert).raw);

      await pool.query(
        'INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt") VALUES ($1,$2,\'BUILD\',$3,$4,$5,$6,$7,\'{"maxSlots":32}\',now())',
        [workerId, hostId, c.profile, workerUri, 'keyref:' + workerId, fingerprint, JSON.stringify([c.capability])],
      );

      const grpcClient = new gateway('localhost:' + grpcPort, grpc.credentials.createSsl(ca, clientKey, clientCert));
      grpcClients.push(grpcClient);
      const stream = grpcClient.control();
      streams.push(stream);

      const frame = payload => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker control frame timeout')), 5000);
        stream.once('data', v => { clearTimeout(timer); resolve(v); });
        stream.once('error', e => { clearTimeout(timer); reject(e); });
        stream.write(payload);
      });
      const unary = (method, request) => new Promise((resolve, reject) => {
        grpcClient[method](request, (err, res) => (err ? reject(err) : resolve(res)));
      });

      const ack = await frame({
        protocolMajor: 1,
        eventId: 'register-' + workerId,
        register: {
          workerId,
          bootId: workerBootId,
          pool: 'BUILD',
          stableHostIdentity: hostId,
          profile: c.profile,
          protocolMajor: 1,
          minMinor: 0,
          maxMinor: 0,
          capabilities: [c.capability],
          capacity: { maxSlots: 32, activeSlots: 0 },
          requestId: 'register-' + workerId,
        },
      });
      const connection = ack.registered.connection;
      await frame({
        protocolMajor: 1,
        eventId: 'heartbeat-' + workerId,
        heartbeat: {
          connection,
          heartbeatSequence: '1',
          renewalSequence: '1',
          capacity: { maxSlots: 32, activeSlots: 0 },
          healthy: true,
          requestId: 'heartbeat-' + workerId,
        },
      });

      const policy = Buffer.alloc(32, 0xab);
      const hostIdentity = `spiffe://host.test/host-agent/${hostId}`;
      const hostFingerprint = sha('day2-node-host-cert-' + c.tag);
      await pool.query(
        'INSERT INTO host_agent_registrations ("stableHostIdentity",status,"resourcePolicyId","resourcePolicyDigest","createdAt","updatedAt") VALUES ($1,\'PROVISIONED\',\'build-policy-v1\',$2,now(),now())',
        [hostId, policy],
      );
      await pool.query(
        'INSERT INTO host_agent_certificates (id,"hostId","certificateIdentity",fingerprint,status,"notBefore","notAfter","createdAt") VALUES ($1,$2,$3,$4,\'ACTIVE\',now()-interval \'1 hour\',now()+interval \'1 day\',now())',
        [randomUUID(), hostId, hostIdentity, hostFingerprint],
      );
      const principal = { hostId, certificateIdentity: hostIdentity, certificateFingerprint: hostFingerprint };
      const hostSettings = {
        db: client,
        leaseSeconds: 600,
        authorizationSeconds: 90,
        workerTrustDomain: 'test.local',
        backendInstanceId: 'day2-node-backend',
        buildLeaseHmacKey: buildTokenKey,
        buildLeaseHmacKeyVersion: 'test-v1',
      };
      const agentInstanceId = randomUUID();
      const hostBootId = randomUUID();
      await registerHostAgent(principal, { requestId: 'register-' + hostId, agentInstanceId, hostBootId }, hostSettings);
      const activated = await activateHostAgent(
        principal,
        { requestId: 'activate-' + hostId, agentInstanceId, hostBootId, expectedFencingEpoch: '0', reconciliationReady: true },
        hostSettings,
      );
      assert.equal(activated.fencingEpoch, '1');

      const beforeCount = await client.interactiveExecution.count({ where: { userId: ids.user } });
      const input = {
        type: 'PLAYGROUND',
        ownerId: ids.user,
        idempotencyKey: 'spv2-node-admission-' + c.tag,
        language: c.language,
        sourceCode: c.sourceCode,
      };

      await assert.rejects(
        acceptExecutionRequest({ ...input, idempotencyKey: 'spv2-node-disabled-' + c.tag }, {
          client, settings: { ...settings, nodeBuildsEnabled: false },
        }),
        err => err.code === 'EXECUTION_LANGUAGE_UNSUPPORTED',
      );
      await assert.rejects(
        acceptExecutionRequest({ ...input, idempotencyKey: 'spv2-node-arm64-' + c.tag }, {
          client, settings: { ...settings, targetPlatform: 'linux/arm64' },
        }),
        err => err.code === 'EXECUTION_LANGUAGE_UNSUPPORTED',
      );
      for (const [label, badDigest] of [['missing', undefined], ['upper', nodeDigest.toUpperCase()]]) {
        await assert.rejects(
          acceptExecutionRequest({ ...input, idempotencyKey: `spv2-node-baddigest-${c.tag}-${label}` }, {
            client, settings: { ...settings, nodeImageDigest: badDigest },
          }),
          err => err.code === 'EXECUTION_TOOLCHAIN_NOT_CONFIGURED',
        );
      }
      assert.equal(await client.interactiveExecution.count({ where: { userId: ids.user } }), beforeCount);

      const accepted = await acceptExecutionRequest(input, { client, settings });
      assert.equal(accepted.status, 'BUILDING');
      const replay = await acceptExecutionRequest(input, { client, settings });
      assert.equal(replay.executionId, accepted.executionId);
      assert.equal(replay.replayed, true);

      const job = await client.buildJob.findUniqueOrThrow({ where: { executionId: accepted.executionId } });
      assert.equal(job.profile, c.profile);
      assert.equal(job.retryBudget, 0);
      assert.equal(job.currentGeneration, 1n);

      const artifact = await client.executionArtifact.findFirstOrThrow({ where: { executionId: accepted.executionId } });
      assert.equal(artifact.language, c.language);
      assert.equal(artifact.platform, 'linux/amd64');
      assert.equal(artifact.abiProfile, c.abi);
      assert.equal(artifact.toolchainDigest, nodeDigest);
      assert.equal(artifact.runtimeDigest, nodeDigest);

      const events = await client.executionOutbox.findMany({ where: { executionId: accepted.executionId, eventType: 'BuildRequested' } });
      assert.equal(events.length, 1);
      assert.equal(events[0].payload.language, c.language);
      assert.equal(events[0].payload.toolchainProfile, c.profile);
      assert.equal(events[0].payload.targetPlatform, 'linux/amd64');
      assert.equal(events[0].payload.sourceDigest, sha(c.sourceCode));

      const attempt = {
        executionId: accepted.executionId,
        buildJobId: job.id,
        attemptId: job.currentAttemptId,
        fencingGeneration: '1',
      };
      const claim = await unary('claimBuildAttempt', {
        connection,
        attempt,
        requestId: 'spv2-node-claim-' + c.tag,
        idempotencyKey: 'spv2-node-claim-' + c.tag,
        targetProfile: c.profile,
      });
      assert.equal(claim.disposition, 'CLAIMED');

      const fetched = await unary('fetchBuildInput', {
        connection,
        attempt,
        requestId: 'spv2-node-fetch-' + c.tag,
        leaseId: claim.leaseId,
        leaseToken: claim.leaseToken,
        sourceRef: 'interactive-execution:' + accepted.executionId,
      });
      assert.equal(fetched.language, c.language);
      assert.deepEqual(Buffer.from(fetched.source), Buffer.from(c.sourceCode));
      assert.equal(Buffer.from(fetched.expectedSha256).toString('hex'), sha(c.sourceCode));
      const immutable = JSON.parse(Buffer.from(fetched.immutableConfig).toString('utf8'));
      assert.equal(immutable.targetProfile, c.profile);
      assert.equal(immutable.artifact.platform, 'linux/amd64');
      assert.equal(immutable.artifact.abiProfile, c.abi);
      assert.equal(immutable.artifact.toolchainDigest, nodeDigest);
      assert.equal(immutable.fencingGeneration, '1');
      assert.deepEqual(immutable.limits, { timeLimitMs: 60000, memoryLimitMiB: 512, outputLimitBytes: 1048576 });

      assert.equal(
        (await pool.query('UPDATE build_attempts SET "leaseUntil"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [job.currentAttemptId])).rowCount,
        1,
      );
      const reclaimed = await reclaimExpiredBuildLeases(client, { limit: 100 });
      assert.deepEqual(reclaimed.failed, []);
      assert.equal(reclaimed.settledNoGrant, 1);
      assert.equal(reclaimed.reservationsReleased, 1);
      const reservations = await client.executionReservation.findMany({ where: { buildAttemptId: job.currentAttemptId } });
      assert.equal(reservations.length, 1);
      assert.equal(reservations[0].status, 'RELEASED');
      assert.equal((await client.buildJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'FAILED');
      assert.equal((await client.executionArtifact.findUniqueOrThrow({ where: { id: artifact.id } })).lifecycle, 'FAILED');
      const again = await reclaimExpiredBuildLeases(client, { limit: 100 });
      assert.deepEqual(again.failed, []);
      assert.equal(again.reservationsReleased, 0);

      t.diagnostic(`SPV2_NODE_${c.tag.toUpperCase()}_ADMISSION_CLAIM_FETCH_RECLAIM_VERIFIED`);
    }
  } finally {
    for (const s of streams) s?.cancel();
    for (const gc of grpcClients) gc?.close();
    grpcServer?.forceShutdown();
    if (certDir) await rm(certDir, { recursive: true, force: true });
    await client?.$disconnect().catch(() => {});
    await pool?.end().catch(() => {});
    if (containerId) {
      const actual = docker(
        'inspect',
        '--format',
        '{{.Id}}|{{.Name}}|{{.Image}}|{{index .Config.Labels "judge.acceptance"}}|{{index .Config.Labels "judge.acceptance.run"}}',
        containerId,
      ).trim();
      assert.equal(actual, [containerId, '/' + name, image, marker, runId].join('|'), 'refuse cleanup of any other container');
      docker('rm', '-f', containerId);
    }
  }
});
