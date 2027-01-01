import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import grpc, { ServerCredentials } from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import pg from 'pg';
import { workerGatewayHandlers } from '../dist/src/grpc/worker-server.js';
import { buildSlotsReleasedTotal } from '../dist/src/monitoring/metrics.js';
import { ArtifactStorageService } from '../dist/src/services/build/artifact-storage.service.js';
import { createHostAgentPrivateServer } from '../dist/src/services/host-agent/private-server.js';

const image = 'sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1';
const runId = process.env.ACCEPTANCE_RUN_ID;
const marker = 'spv2-pregrant-crash';
const sha = v => createHash('sha256').update(v).digest('hex');
const docker = (...args) => execFileSync('docker', ['--context', 'desktop-linux', ...args], { encoding: 'utf8', timeout: 60000 });

async function settlementMetric() {
  const data = await buildSlotsReleasedTotal.get();
  return data.values.find(metric => metric.labels.reason === 'settle')?.value ?? 0;
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

test('SPV2 D2-E.2 cross-process pre-grant crash rehearsal', { skip: process.env.RUN_POSTGRES_INTEGRATION !== 'true', timeout: 240000 }, async t => {
  assert.match(runId ?? '', /^[a-f0-9]{32}$/);
  assert.equal(process.env.DOCKER_CONTEXT, 'desktop-linux');
  for (const v of ['DOCKER_HOST', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'DOCKER_API_VERSION', 'DOCKER_CONFIG']) {
    assert.equal(process.env[v], undefined);
  }
  assert.equal(process.env.POSTGRES_TEST_IMAGE, image);
  assert.equal(docker('image', 'inspect', image, '--format', '{{.Id}}').trim(), image);

  const containerName = `judge-spv2-pregrant-crash-${runId}`;
  const password = randomBytes(24).toString('hex');
  const buildProfile = 'linux-amd64-cpp-gcc14';
  const workerId = 'day2-worker';
  const hostId = 'day2-host';
  const workerBootId = 'day2-boot';
  const hostBootId = randomUUID();
  const ids = { user: randomUUID(), problem: randomUUID() };
  const liveChildren = new Set();

  let containerId, pool, client, workDir, grpcServer, grpcClient, stream, hostAgentServer;
  try {
    workDir = await mkdtemp(path.join(tmpdir(), 'judge-d2e2-crash-'));
    const certDir = path.join(workDir, 'certs');
    const journalDir1 = path.join(workDir, 'journal-1');
    const journalDir2 = path.join(workDir, 'journal-2');
    const workspaceRoot = path.join(workDir, 'workspaces');
    await Promise.all([mkdir(certDir, { mode: 0o700 }), mkdir(journalDir1, { mode: 0o700 }), mkdir(journalDir2, { mode: 0o700 }), mkdir(workspaceRoot, { mode: 0o700 })]);

    const helperBin = path.join(workDir, 'hostagent-rehearsal.test');
    execFileSync('go', ['test', '-c', '-o', helperBin, './internal/hostagent'], {
      cwd: path.resolve(process.cwd(), '../sandbox/worker'),
      stdio: 'pipe',
      timeout: 120000,
    });

    containerId = docker(
      'create', '--pull=never', '--name', containerName,
      '--label', `judge.acceptance=${marker}`,
      '--label', `judge.acceptance.run=${runId}`,
      '--memory', '512m', '--cpus', '1', '--pids-limit', '256',
      '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,size=384m',
      '-p', '127.0.0.1::5432',
      '-e', `POSTGRES_PASSWORD=${password}`,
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
    const pgPort = Number(portText.split(':')[1]);
    pool = new pg.Pool({ connectionString: `postgresql://postgres:${password}@127.0.0.1:${pgPort}/judge_day2_test`, max: 12 });

    const migrationsRoot = new URL('../prisma/migrations/', import.meta.url);
    for (const dir of (await readdir(migrationsRoot, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name).sort()) {
      const sql = await readFile(new URL(`${dir}/migration.sql`, migrationsRoot), 'utf8');
      execFileSync('docker', ['--context', 'desktop-linux', 'exec', '-i', containerId, 'psql', '-U', 'postgres', '-d', 'judge_day2_test', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8', timeout: 60000 });
    }
    await pool.query(`INSERT INTO users (id,name,email,pwd,role,"createdAt") VALUES ($1,$2,$3,$4,'STUDENT',now())`, [ids.user, 'Fixture User', 'd2e2-crash@example.test', 'hash']);
    await pool.query(`INSERT INTO problems (id,title,slug,description,difficulty,"timeLimit","memoryLimit","isActive","checkerType") VALUES ($1,'Fixture','d2e2-crash-fixture','Description','EASY',1000,256,true,'TOKENS')`, [ids.problem]);

    client = new PrismaClient({ adapter: new PrismaPg(pool), transactionOptions: { maxWait: 5000, timeout: 30000 } });
    await client.$connect();

    const f = name => path.join(certDir, name);
    const openssl = args => execFileSync('openssl', args, { stdio: 'ignore', timeout: 30000 });
    openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('ca.key'), '-out', f('ca.pem'), '-subj', '/CN=Worker Test CA', '-days', '2']);
    openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('host-ca.key'), '-out', f('host-ca.pem'), '-subj', '/CN=Host Agent Test CA', '-days', '2']);

    const issue = async (issuer, name, san, usage) => {
      openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', f(`${name}.key`), '-out', f(`${name}.csr`), '-subj', `/CN=${name}`]);
      await writeFile(f(`${name}.ext`), `subjectAltName=${san}\nextendedKeyUsage=${usage}\n`);
      openssl(['x509', '-req', '-in', f(`${name}.csr`), '-CA', f(`${issuer}.pem`), '-CAkey', f(`${issuer}.key`), '-CAcreateserial', '-out', f(`${name}.pem`), '-days', '2', '-extfile', f(`${name}.ext`)]);
    };

    const workerUri = `spiffe://test.local/worker/${workerId}/pool/BUILD`;
    const hostIdentity = `spiffe://host.test/host-agent/${hostId}`;
    await issue('ca', 'server', 'DNS:localhost', 'serverAuth');
    await issue('ca', 'client', `URI:${workerUri}`, 'clientAuth');
    await issue('host-ca', 'host-api-server', 'DNS:localhost,URI:spiffe://host.test/backend/host-agent-api', 'serverAuth');
    await issue('host-ca', 'host-agent', `URI:${hostIdentity}`, 'clientAuth');

    const [ca, serverCert, serverKey, clientCert, clientKey, hostCa, hostAgentCert, hostAgentKey] = await Promise.all([
      readFile(f('ca.pem')), readFile(f('server.pem')), readFile(f('server.key')),
      readFile(f('client.pem')), readFile(f('client.key')),
      readFile(f('host-ca.pem')), readFile(f('host-agent.pem')), readFile(f('host-agent.key')),
    ]);
    const workerFingerprint = sha(new X509Certificate(clientCert).raw);
    const hostFingerprint = sha(new X509Certificate(hostAgentCert).raw);
    const policy = Buffer.alloc(32, 0xab);

    await pool.query(
      `INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt")
       VALUES ($1,$2,'BUILD',$3,$4,'keyref:d2e2',$5,'["cpp.gcc14"]','{"maxSlots":1}',now())`,
      [workerId, hostId, buildProfile, workerUri, workerFingerprint],
    );
    await pool.query(
      `INSERT INTO host_agent_registrations ("stableHostIdentity",status,"resourcePolicyId","resourcePolicyDigest","createdAt","updatedAt")
       VALUES ($1,'PROVISIONED','build-policy-v1',$2,now(),now())`,
      [hostId, policy],
    );
    await pool.query(
      `INSERT INTO host_agent_certificates (id,"hostId","certificateIdentity",fingerprint,status,"notBefore","notAfter","createdAt")
       VALUES ($1::uuid,$2,$3,$4,'ACTIVE',now()-interval '1 hour',now()+interval '1 day',now())`,
      [randomUUID(), hostId, hostIdentity, hostFingerprint],
    );

    const buildTokenKey = 'd2e2-crash-build-token-material-at-least-32-bytes';
    const proto = grpc.loadPackageDefinition(protoLoader.loadSync(
      path.resolve(process.cwd(), '../proto/judge/worker/v1/worker.proto'),
      { longs: String, enums: String, defaults: true, oneofs: true },
    ));
    const gateway = proto.judge.worker.v1.WorkerGateway;
    const storage = new ArtifactStorageService({
      enabled: true, bucket: 'spv2-d2e2-crash', region: 'ap-southeast-1',
      endpoint: 'http://127.0.0.1:1', forcePathStyle: true,
      accessKeyId: 'test-only', secretAccessKey: 'test-only',
      presignTtlSeconds: 60, maxArtifactBytes: 1048576, conditionalWrite: true,
    });
    storage.isEnabled = () => true;
    storage.internalClient.send = async command => {
      if (command.constructor.name === 'GetObjectCommand') return { Body: Readable.from([Buffer.alloc(0)]) };
      throw Object.assign(new Error('Object missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
    };

    grpcServer = new grpc.Server({ 'grpc.max_receive_message_length': 1 << 20, 'grpc.max_send_message_length': 1 << 20 });
    grpcServer.addService(gateway.service, workerGatewayHandlers(
      { trustDomain: 'test.local', backendInstanceId: 'd2e2-backend', leaseSeconds: 600, db: client },
      { enabled: true, tokenHmacKey: buildTokenKey, tokenKeyVersion: 'test-v1', leaseSeconds: 120, maxSourceBytes: 65536, db: client, artifactStorage: storage },
    ));
    const grpcPort = await new Promise((resolve, reject) => {
      grpcServer.bindAsync('127.0.0.1:0', ServerCredentials.createSsl(ca, [{ cert_chain: serverCert, private_key: serverKey }], true), (err, port) => err ? reject(err) : resolve(port));
    });
    grpcClient = new gateway(`localhost:${grpcPort}`, grpc.credentials.createSsl(ca, clientKey, clientCert));
    stream = grpcClient.control();
    const frame = payload => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('worker control frame timeout')), 5000);
      stream.once('data', value => { clearTimeout(timer); resolve(value); });
      stream.once('error', err => { clearTimeout(timer); reject(err); });
      stream.write(payload);
    });
    const ack = await frame({
      protocolMajor: 1, eventId: 'register-d2e2',
      register: { workerId, bootId: workerBootId, pool: 'BUILD', stableHostIdentity: hostId, profile: buildProfile, protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp.gcc14'], capacity: { maxSlots: 1, activeSlots: 0 }, requestId: 'register-d2e2' },
    });
    const connection = ack.registered.connection;
    await frame({
      protocolMajor: 1, eventId: 'heartbeat-d2e2',
      heartbeat: { connection, heartbeatSequence: '1', renewalSequence: '1', capacity: { maxSlots: 1, activeSlots: 0 }, healthy: true, requestId: 'heartbeat-d2e2' },
    });
    const unary = (method, req) => new Promise((resolve, reject) => grpcClient[method](req, (err, res) => err ? reject(err) : resolve(res)));

    const hostAgentSettings = { db: client, leaseSeconds: 600, authorizationSeconds: 90, workerTrustDomain: 'test.local', backendInstanceId: 'd2e2-backend', buildLeaseHmacKey: buildTokenKey, buildLeaseHmacKeyVersion: 'test-v1' };
    const permitKeys = generateKeyPairSync('ed25519');
    const grantSettings = {
      db: client, buildLeaseHmacKey: buildTokenKey, buildLeaseHmacKeyVersion: 'test-v1', grantTtlSeconds: 600,
      permitV2: { activeSigningKeyId: 'integration-v2', privateSigningKey: permitKeys.privateKey, verificationKeyRing: new Map([['integration-v2', permitKeys.publicKey]]), maxPermitLifetimeSeconds: 600n },
    };
    hostAgentServer = await createHostAgentPrivateServer({
      ...hostAgentSettings, grantSettings,
      host: '127.0.0.1', port: 0, hostTrustDomain: 'host.test',
      caFile: f('host-ca.pem'), certFile: f('host-api-server.pem'), keyFile: f('host-api-server.key'),
    });

    const recorded = [];
    let dropNextSettleAck = false;
    const origListeners = hostAgentServer.listeners('request');
    assert.equal(origListeners.length, 1);
    const origHandler = origListeners[0];
    hostAgentServer.removeAllListeners('request');
    hostAgentServer.on('request', (req, res) => {
      let reqPath = '';
      try { reqPath = req.url ? new URL(req.url, 'https://localhost').pathname : ''; } catch { reqPath = ''; }
      const isSettle = reqPath === '/internal/host-agent/v1/workspaces/settle-pregrant';
      const dropThis = isSettle && dropNextSettleAck;
      if (dropThis) dropNextSettleAck = false;

      const origWriteHead = res.writeHead.bind(res);
      const origEnd = res.end.bind(res);
      let statusCode = 200;
      let headArgs;
      let headerSent = false;

      res.writeHead = (code, ...args) => {
        statusCode = code;
        headArgs = args;
        if (dropThis) return res;
        headerSent = true;
        return origWriteHead(code, ...args);
      };
      res.end = (chunk, ...args) => {
        const body = chunk ? (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)) : '';
        const dropped = dropThis && statusCode >= 200 && statusCode < 300;
        recorded.push({ path: reqPath, status: statusCode, body, dropped });
        if (dropped) {
          req.socket.destroy();
          return res;
        }
        if (!headerSent && headArgs) {
          headerSent = true;
          origWriteHead(statusCode, ...headArgs);
        }
        return origEnd(chunk, ...args);
      };
      origHandler(req, res);
    });

    const hostApiPort = await new Promise((resolve, reject) => {
      hostAgentServer.once('error', reject);
      hostAgentServer.listen(0, '127.0.0.1', () => { hostAgentServer.removeListener('error', reject); resolve(hostAgentServer.address().port); });
    });
    const baseUrl = `https://127.0.0.1:${hostApiPort}`;

    const hostApiPost = (endpoint, body) => new Promise((resolve, reject) => {
      const request = https.request({
        hostname: '127.0.0.1', port: hostApiPort, servername: 'localhost',
        path: endpoint, method: 'POST', ca: hostCa, cert: hostAgentCert, key: hostAgentKey,
        rejectUnauthorized: true, headers: { 'content-type': 'application/json' },
      }, response => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { data += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
      });
      request.once('error', reject);
      request.end(JSON.stringify(body));
    });

    async function createBuildFixture(suffix) {
      const executionId = randomUUID();
      const buildJobId = randomUUID();
      const attemptId = randomUUID();
      const artifactId = randomUUID();
      const deadlineAt = new Date(Date.now() + 10 * 60_000);
      const sourceCode = 'int main(){return 0;}\n';
      await client.interactiveExecution.create({ data: {
        id: executionId, userId: ids.user, problemId: ids.problem, type: 'PLAYGROUND', status: 'BUILDING',
        sourceCode, sourceDigest: createHash('sha256').update(sourceCode, 'utf8').digest(), language: 'cpp',
        limits: { timeLimitMs: 1000, memoryLimitMiB: 256, outputLimitBytes: 65536 },
        targetProfile: buildProfile, policyVersion: 'build-claim-test-v1', idempotencyScope: 'build-claim-test',
        idempotencyKey: `claim-${suffix}-${randomUUID()}`, requestDigest: createHash('sha256').update(`receipt-${suffix}`).digest(),
        interactiveRequired: true, checkerRequired: false, deadlineAt,
      } });
      await client.buildJob.create({ data: {
        id: buildJobId, executionId, status: 'QUEUED', profile: buildProfile,
        retryBudget: 0, retryPolicy: { maxAttempts: 1, policyVersion: 'build-claim-test-v1', requiredCapabilities: [] }, deadlineAt,
      } });
      await client.buildAttempt.create({ data: { id: attemptId, buildJobId, generation: 1n, settlementStatus: 'PENDING' } });
      await client.buildJob.update({ where: { id: buildJobId }, data: { currentAttemptId: attemptId, currentGeneration: 1n } });
      await client.executionArtifact.create({ data: {
        id: artifactId, executionId, buildAttemptId: attemptId, version: 1,
        objectKey: `artifacts/${executionId}/${attemptId}/payload`, manifestKey: `artifacts/${executionId}/${attemptId}/manifest`,
        language: 'cpp', platform: 'linux/amd64', abiProfile: 'gcc-14-linux-amd64',
        toolchainDigest: `sha256:${'a'.repeat(64)}`, runtimeDigest: `sha256:${'a'.repeat(64)}`,
      } });
      return { executionId, buildJobId, attemptId, artifactId };
    }

    const claimAttempt = (x, label) => unary('claimBuildAttempt', {
      connection,
      attempt: { executionId: x.executionId, buildJobId: x.buildJobId, attemptId: x.attemptId, fencingGeneration: '1' },
      requestId: `${label}-claim`, idempotencyKey: `${label}-claim`, targetProfile: buildProfile,
    });

    async function dbState(x) {
      const [attempt, job, reservations, evidence, grants] = await Promise.all([
        client.buildAttempt.findUniqueOrThrow({ where: { id: x.attemptId } }),
        client.buildJob.findUniqueOrThrow({ where: { id: x.buildJobId } }),
        client.executionReservation.findMany({ where: { buildAttemptId: x.attemptId } }),
        client.runtimeSettlementEvidence.findMany({ where: { buildAttemptId: x.attemptId } }),
        client.hostLaunchGrant.findMany({ where: { buildAttemptId: x.attemptId } }),
      ]);
      return { attempt, job, reservations, evidence, grants };
    }

    async function writeConfig(label, cfg) {
      const cfgPath = path.join(workDir, `${label}.json`);
      await writeFile(cfgPath, JSON.stringify({
        baseUrl, serverName: 'localhost',
        caFile: f('host-ca.pem'), clientCertFile: f('host-agent.pem'), clientKeyFile: f('host-agent.key'),
        stableHostId: hostId, hostBootId, workspaceRoot,
        workerId, workerBootId, resourcePolicyId: 'build-policy-v1', policyDigest: policy.toString('hex'),
        generation: '1', pollIntervalMs: 100, holdMs: 500,
        ...cfg,
      }), { mode: 0o600 });
      return cfgPath;
    }

    function spawnPhase(phase, cfgPath) {
      const child = spawn(helperBin, ['-test.run=^TestPregrantCrashRehearsalHelper$', '-test.count=1'], {
        env: { ...process.env, SPV2_PREGRANT_REHEARSAL_PHASE: phase, SPV2_PREGRANT_REHEARSAL_CONFIG: cfgPath },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      liveChildren.add(child);
      let stdout = '';
      let stderr = '';
      let lineBuf = '';
      let readySettled = false;
      let resolveReady, rejectReady;
      const finishReady = (ok, value) => {
        if (readySettled) return;
        readySettled = true;
        clearTimeout(readyTimer);
        if (ok) resolveReady(value);
        else rejectReady(value);
      };
      const readyPromise = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      const readyTimer = setTimeout(() => finishReady(false, new Error(`${phase} ready timeout; stdout=${stdout} stderr=${stderr}`)), 15000);
      const exitPromise = new Promise((resolve, reject) => {
        child.once('error', err => { liveChildren.delete(child); finishReady(false, err); reject(err); });
        child.once('close', (code, signal) => {
          liveChildren.delete(child);
          finishReady(false, new Error(`${phase} exited before ready (code=${code}, signal=${signal}); stdout=${stdout} stderr=${stderr}`));
          resolve({ code, signal, stdout, stderr });
        });
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        stdout += chunk;
        lineBuf += chunk;
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
            try { finishReady(true, JSON.parse(trimmed)); }
            catch (err) { finishReady(false, err); }
          }
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { stderr += chunk; });
      return { child, ready: readyPromise, exit: exitPromise };
    }

    async function expireHostAgentLease() {
      const updated = await pool.query(
        `UPDATE host_agent_registrations SET "leaseUntil" = clock_timestamp() - interval '1 second' WHERE "stableHostIdentity" = $1`,
        [hostId],
      );
      assert.equal(updated.rowCount, 1);
      await pool.query(
        `UPDATE host_agent_incarnations SET "leaseUntil" = clock_timestamp() - interval '1 second' WHERE "hostId" = $1 AND status = 'ACTIVE'`,
        [hostId],
      );
    }

    const settleCalls = () => recorded.filter(r => r.path === '/internal/host-agent/v1/workspaces/settle-pregrant');
    const metricStart = await settlementMetric();
    const journal1 = path.join(journalDir1, 'state.db');

    const x1 = await createBuildFixture('crash-a');
    const x2 = await createBuildFixture('crash-b');
    const claim1 = await claimAttempt(x1, 'crash-a');
    assert.equal(claim1.disposition, 'CLAIMED');

    const p1Cfg = await writeConfig('s1-phase1', {
      journalPath: journal1, expectedFencingEpoch: '0',
      executionId: x1.executionId, buildJobId: x1.buildJobId, buildAttemptId: x1.attemptId,
      leaseId: claim1.leaseId, leaseToken: claim1.leaseToken,
      scratchQgroup: '0/341', scratchSubvolumeId: 341, workspaceState: 'READY',
    });
    const proc1 = spawnPhase('phase1', p1Cfg);
    const p1 = await proc1.ready;
    assert.equal(p1.fencingEpoch, '1');
    assert.equal(p1.workspaceExists, true);
    assert.ok(await exists(p1.workspacePath), 'workspace directory exists before SIGKILL');

    proc1.child.kill('SIGKILL');
    const killResult = await proc1.exit;
    assert.equal(killResult.code, null);
    assert.equal(killResult.signal, 'SIGKILL');

    assert.ok(await exists(p1.workspacePath), 'workspace directory survives SIGKILL');
    assert.equal((await claimAttempt(x2, 'crash-b-blocked')).disposition, 'NO_CAPACITY');
    const afterKill = await dbState(x1);
    assert.equal(afterKill.grants.length, 0);
    assert.equal(afterKill.evidence.length, 0);
    assert.equal(afterKill.reservations[0].status, 'CLAIMED');
    assert.equal(afterKill.attempt.settlementStatus, 'PENDING');
    assert.equal(await settlementMetric(), metricStart);

    dropNextSettleAck = true;
    const p2Cfg = await writeConfig('s1-phase2', {
      journalPath: journal1, expectedFencingEpoch: '1', workspaceId: p1.workspaceId,
      scratchQgroup: '0/341', scratchSubvolumeId: 341,
    });
    await expireHostAgentLease();
    const proc2 = spawnPhase('phase2', p2Cfg);
    const [p2, p2Exit] = await Promise.all([proc2.ready, proc2.exit]);
    assert.equal(p2Exit.code, 0, `phase2 failed: ${p2Exit.stdout}\n${p2Exit.stderr}`);
    assert.notEqual(p2.agentInstanceId, p1.agentInstanceId);
    assert.equal(p2.fencingEpoch, '2');
    assert.equal(p2.reconciliationReady, true);
    assert.equal(p2.cleanupEvidenceRef, 'recovery:btrfs:0-341:removed');
    assert.equal(p2.pendingBefore, 1);
    assert.equal(p2.pendingAfter, 0);
    assert.equal(p2.workspaceExists, false);
    assert.equal(await exists(p1.workspacePath), false, 'workspace removed by ReconcileStartup');
    assert.ok(p2.lifecycleErrors?.some(msg => msg.includes('HOST_AGENT_BACKEND_UNAVAILABLE')), `expected lost-ACK retry error, got ${JSON.stringify(p2.lifecycleErrors)}`);

    const s1Calls = settleCalls();
    assert.equal(s1Calls.length, 2, `expected commit + replay, got ${JSON.stringify(s1Calls)}`);
    assert.equal(s1Calls[0].dropped, true);
    assert.equal(s1Calls[0].status, 200);
    assert.equal(JSON.parse(s1Calls[0].body).data.replayed, false);
    assert.equal(s1Calls[1].dropped, false);
    assert.equal(s1Calls[1].status, 200);
    assert.equal(JSON.parse(s1Calls[1].body).data.replayed, true);
    assert.equal(JSON.parse(s1Calls[1].body).data.settlementEvidenceId, `pregrant-cleanup:${p1.authorizationId}`);

    const settled1 = await dbState(x1);
    assert.equal(settled1.attempt.settlementStatus, 'SETTLED');
    assert.equal(settled1.reservations[0].status, 'RELEASED');
    assert.equal(settled1.grants.length, 0);
    assert.equal(settled1.evidence.length, 1);
    assert.equal(settled1.evidence[0].evidenceId, `pregrant-cleanup:${p1.authorizationId}`);
    assert.equal(settled1.job.failureCode, 'PREGRANT_WORKSPACE_RELEASED');
    assert.equal(await settlementMetric(), metricStart + 1);

    const staleRes = await hostApiPost('/internal/host-agent/v1/workspaces/settle-pregrant', {
      agentInstanceId: p1.agentInstanceId, hostBootId, fencingEpoch: '1',
      executionId: x1.executionId, buildJobId: x1.buildJobId, buildAttemptId: x1.attemptId, generation: '1',
      workspaceAuthorizationId: p1.authorizationId, workspaceId: p1.workspaceId, workerId,
      cleanupReference: p2.cleanupEvidenceRef,
    });
    assert.equal(staleRes.status, 409);
    assert.equal(staleRes.body.error, 'STALE_AGENT_INSTANCE');

    const conflictRes = await hostApiPost('/internal/host-agent/v1/workspaces/settle-pregrant', {
      agentInstanceId: p2.agentInstanceId, hostBootId, fencingEpoch: '2',
      executionId: x1.executionId, buildJobId: x1.buildJobId, buildAttemptId: x1.attemptId, generation: '1',
      workspaceAuthorizationId: p1.authorizationId, workspaceId: p1.workspaceId, workerId,
      cleanupReference: 'conflicting:reference',
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.body.error, 'PREGRANT_EVIDENCE_CONFLICT');

    const callsBeforeP3 = settleCalls().length;
    const p3Cfg = await writeConfig('s1-phase3', { journalPath: journal1, expectedFencingEpoch: '2', workspaceId: p1.workspaceId });
    await expireHostAgentLease();
    const proc3 = spawnPhase('phase3', p3Cfg);
    const [p3, p3Exit] = await Promise.all([proc3.ready, proc3.exit]);
    assert.equal(p3Exit.code, 0, `phase3 failed: ${p3Exit.stdout}\n${p3Exit.stderr}`);
    assert.equal(p3.fencingEpoch, '3');
    assert.equal(p3.pendingBefore, 0);
    assert.equal(p3.pendingAfter, 0);
    assert.equal(settleCalls().length, callsBeforeP3, 'phase3 must not republish acknowledged cleanup');

    const claim2 = await claimAttempt(x2, 'crash-b-free');
    assert.equal(claim2.disposition, 'CLAIMED');
    const journal2 = path.join(journalDir2, 'state.db');

    const s2p1Cfg = await writeConfig('s2-phase1', {
      journalPath: journal2, expectedFencingEpoch: '3',
      executionId: x2.executionId, buildJobId: x2.buildJobId, buildAttemptId: x2.attemptId,
      leaseId: claim2.leaseId, leaseToken: claim2.leaseToken,
      scratchQgroup: '0/342', scratchSubvolumeId: 342,
      workspaceState: 'RELEASING', removeDirBeforeKill: true,
    });
    await expireHostAgentLease();
    const s2Proc1 = spawnPhase('phase1', s2p1Cfg);
    const s2p1 = await s2Proc1.ready;
    assert.equal(s2p1.fencingEpoch, '4');
    assert.equal(s2p1.workspaceExists, false);
    s2Proc1.child.kill('SIGKILL');
    const s2Kill = await s2Proc1.exit;
    assert.equal(s2Kill.signal, 'SIGKILL');
    assert.equal((await dbState(x2)).reservations[0].status, 'CLAIMED');

    const s2p2Cfg = await writeConfig('s2-phase2', {
      journalPath: journal2, expectedFencingEpoch: '4', workspaceId: s2p1.workspaceId,
      scratchQgroup: '0/342', scratchSubvolumeId: 342, simulateReleaseError: true,
    });
    await expireHostAgentLease();
    const s2Proc2 = spawnPhase('phase2', s2p2Cfg);
    const [s2p2, s2p2Exit] = await Promise.all([s2Proc2.ready, s2Proc2.exit]);
    assert.equal(s2p2Exit.code, 0, `scenario2 phase2 failed: ${s2p2Exit.stdout}\n${s2p2Exit.stderr}`);
    assert.equal(s2p2.fencingEpoch, '5');
    assert.equal(s2p2.confirmCalls, 1);
    assert.equal(s2p2.cleanupEvidenceRef, 'recovery:btrfs:0-342:removed');
    assert.equal(s2p2.pendingBefore, 1);
    assert.equal(s2p2.pendingAfter, 0);

    const settled2 = await dbState(x2);
    assert.equal(settled2.attempt.settlementStatus, 'SETTLED');
    assert.equal(settled2.reservations[0].status, 'RELEASED');
    assert.equal(settled2.evidence.length, 1);
    assert.equal(settled2.evidence[0].evidenceId, `pregrant-cleanup:${s2p1.authorizationId}`);
    assert.equal(await settlementMetric(), metricStart + 2);
  } finally {
    for (const child of liveChildren) {
      try { child.kill('SIGKILL'); } catch {}
    }
    if (hostAgentServer) {
      hostAgentServer.closeAllConnections?.();
      await new Promise(resolve => hostAgentServer.close(resolve));
    }
    if (stream) { try { stream.cancel(); } catch {} }
    if (grpcClient) { try { grpcClient.close(); } catch {} }
    if (grpcServer) { try { grpcServer.forceShutdown(); } catch {} }
    if (client) { await client.$disconnect().catch(() => {}); }
    if (pool) { await pool.end().catch(() => {}); }
    if (containerId) {
      try { docker('rm', '-f', '-v', containerId); } catch {}
    }
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
});
