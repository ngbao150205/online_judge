// Day 3 E2E acceptance: Orchestrator k1 PostgreSQL disposable + ElasticMQ 1.7.1 disposable.
// Verifies materialize -> schedule -> publishPendingCheckerRequests via real SQS sender,
// concurrent SKIP LOCKED deduplication, gate/poison filtering, queue isolation, and cleanup.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import {
  SQSClient,
  ListQueuesCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  DeleteMessageCommand,
} from '@aws-sdk/client-sqs';

const pgImage = 'sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1';
const emqImage = 'sha256:f1de391a9b8c18fd3f2ce37b4f7d1b8989857e8a8e18bb01284fff899e69da82';
const docker = (...args) =>
  execFileSync('docker', ['--context', 'desktop-linux', ...args], {
    encoding: 'utf8',
    timeout: 60_000,
  });
const sha256Buf = (value) => createHash('sha256').update(value).digest();
const runId = process.env.ACCEPTANCE_RUN_ID;
const marker = 'day3-checker-orchestrator-sqs';
const enabled = process.env.RUN_POSTGRES_INTEGRATION === 'true'
  && process.env.RUN_ELASTICMQ_INTEGRATION === 'true';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..', '..');
const elasticMqConf = path.join(repoRoot, 'docker', 'elasticmq.conf');

test(
  'Day 3 Orchestrator k1 PostgreSQL + ElasticMQ E2E acceptance',
  { skip: !enabled, timeout: 180_000 },
  async () => {
    assert.match(runId ?? '', /^[a-f0-9]{32}$/);
    assert.equal(process.env.DOCKER_CONTEXT, 'desktop-linux');
    for (const v of ['DOCKER_HOST', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'DOCKER_API_VERSION', 'DOCKER_CONFIG']) {
      assert.equal(process.env[v], undefined);
    }
    assert.equal(process.env.POSTGRES_TEST_IMAGE, pgImage);
    assert.equal(process.env.ELASTICMQ_TEST_IMAGE, emqImage);
    assert.equal(docker('image', 'inspect', pgImage, '--format', '{{.Id}}').trim(), pgImage);
    assert.equal(docker('image', 'inspect', emqImage, '--format', '{{.Id}}').trim(), emqImage);

    const password = randomBytes(24).toString('hex');
    const dbName = 'judge_day3_orch_sqs';
    let pgContainerId;
    let emqContainerId;
    let pool1;
    let pool2;
    let client1;
    let client2;
    let sqsClient;

    try {
      // 1. Start disposable PostgreSQL.
      pgContainerId = docker(
        'create',
        '--pull=never',
        '--name',
        `judge-day3-orch-pg-${runId}`,
        '--label',
        `judge.acceptance=${marker}`,
        '--label',
        `judge.acceptance.run=${runId}`,
        '--memory',
        '512m',
        '--cpus',
        '1',
        '--pids-limit',
        '256',
        '--tmpfs',
        '/var/lib/postgresql/data:rw,noexec,nosuid,size=384m',
        '-p',
        '127.0.0.1::5432',
        '-e',
        `POSTGRES_PASSWORD=${password}`,
        '-e',
        `POSTGRES_DB=${dbName}`,
        pgImage,
      ).trim();
      assert.match(pgContainerId, /^[a-f0-9]{64}$/);
      docker('start', pgContainerId);

      // 2. Start disposable ElasticMQ 1.7.1 with writable /data tmpfs.
      emqContainerId = docker(
        'create',
        '--pull=never',
        '--name',
        `judge-day3-orch-emq-${runId}`,
        '--label',
        `judge.acceptance=${marker}`,
        '--label',
        `judge.acceptance.run=${runId}`,
        '--memory',
        '512m',
        '--cpus',
        '1',
        '--tmpfs',
        '/data:rw,nosuid,noexec,size=64m,mode=1777',
        '-p',
        '127.0.0.1::9324',
        '--mount',
        `type=bind,src=${elasticMqConf},dst=/opt/elasticmq.conf,readonly`,
        emqImage,
      ).trim();
      assert.match(emqContainerId, /^[a-f0-9]{64}$/);
      docker('start', emqContainerId);

      let pgReady = false;
      for (let i = 0; i < 60; i += 1) {
        try {
          docker('exec', pgContainerId, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', dbName);
          pgReady = true;
          break;
        } catch {
          await delay(500);
        }
      }
      assert.ok(pgReady, 'disposable PostgreSQL ready');

      const emqPortText = docker('port', emqContainerId, '9324/tcp').trim().split('\n')[0];
      assert.match(emqPortText, /^127\.0\.0\.1:\d+$/);
      const emqPort = Number(emqPortText.split(':')[1]);
      const emqEndpoint = `http://127.0.0.1:${emqPort}`;

      let emqReady = false;
      for (let i = 0; i < 60; i += 1) {
        try {
          const res = await fetch(`${emqEndpoint}/`, { signal: AbortSignal.timeout(1000) });
          if (res.status > 0) {
            emqReady = true;
            break;
          }
        } catch {
          await delay(500);
        }
      }
      assert.ok(emqReady, 'disposable ElasticMQ ready');

      const emqLogs = docker('logs', emqContainerId);
      assert.equal(/AccessDeniedException|OneForOneStrategy|dead letters/.test(emqLogs), false, emqLogs);

      const pgPortText = docker('port', pgContainerId, '5432/tcp').trim().split('\n')[0];
      assert.match(pgPortText, /^127\.0\.0\.1:\d+$/);
      const pgPort = Number(pgPortText.split(':')[1]);
      const connectionString = `postgresql://postgres:${password}@127.0.0.1:${pgPort}/${dbName}`;

      pool1 = new pg.Pool({ connectionString, max: 6 });
      pool2 = new pg.Pool({ connectionString, max: 6 });
      process.env.DATABASE_URL = connectionString;
      process.env.BUILD_DISPATCHER_ENABLED = 'false';
      process.env.BUILD_OUTBOX_PUBLISHER_ENABLED = 'false';
      process.env.CHECKER_ORCHESTRATOR_ENABLED = 'false';
      process.env.CHECKER_OUTBOX_PUBLISHER_ENABLED = 'false';

      const migrationsRoot = new URL('../prisma/migrations/', import.meta.url);
      const dirs = (await readdir(migrationsRoot, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
      for (const dir of dirs) {
        const sql = await readFile(new URL(`${dir}/migration.sql`, migrationsRoot), 'utf8');
        execFileSync(
          'docker',
          ['--context', 'desktop-linux', 'exec', '-i', pgContainerId, 'psql', '-U', 'postgres', '-d', dbName, '-v', 'ON_ERROR_STOP=1'],
          { input: sql, encoding: 'utf8', timeout: 60_000 },
        );
      }

      client1 = new PrismaClient({
        adapter: new PrismaPg(pool1),
        transactionOptions: { maxWait: 5_000, timeout: 30_000 },
      });
      client2 = new PrismaClient({
        adapter: new PrismaPg(pool2),
        transactionOptions: { maxWait: 5_000, timeout: 30_000 },
      });
      await Promise.all([client1.$connect(), client2.$connect()]);

      sqsClient = new SQSClient({
        region: 'ap-southeast-1',
        endpoint: emqEndpoint,
        credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
      });

      const queueUrl = (qName) => `${emqEndpoint}/000000000000/${qName}`;
      const listRes = await sqsClient.send(new ListQueuesCommand({}));
      const queueNames = (listRes.QueueUrls ?? []).map((u) => new URL(u).pathname.split('/').pop()).sort();
      assert.deepEqual(queueNames, [
        'judge-build-commands',
        'judge-build-commands-dlq',
        'judge-checker-commands',
        'judge-checker-commands-dlq',
        'judge-jobs',
        'judge-jobs-dlq',
        'judge-results',
        'judge-results-dlq',
      ]);

      const checkerQueueUrl = queueUrl('judge-checker-commands');
      const attrsRes = await sqsClient.send(new GetQueueAttributesCommand({
        QueueUrl: checkerQueueUrl,
        AttributeNames: ['VisibilityTimeout', 'RedrivePolicy'],
      }));
      assert.equal(attrsRes.Attributes?.VisibilityTimeout, '120');
      const redrive = JSON.parse(attrsRes.Attributes?.RedrivePolicy ?? '{}');
      assert.equal(redrive.maxReceiveCount, 3);
      assert.ok(String(redrive.deadLetterTargetArn ?? '').endsWith(':judge-checker-commands-dlq'));

      const {
        materializeCheckerExecutions,
        schedulePendingCheckerTasks,
      } = await import('../dist/src/services/checker/checker-orchestrator.service.js');
      const {
        publishPendingCheckerRequests,
      } = await import('../dist/src/services/checker/checker-outbox-publisher.service.js');
      const {
        createSqsCheckerCommandSender,
      } = await import('../dist/src/services/checker/checker-command-queue.service.js');
      const {
        auditAdmissionQuotaIntegrity,
      } = await import('../dist/src/persistence/admission-quota.js');
      const {
        closeParentGate,
        enqueueExecutionOutbox,
      } = await import('../dist/src/persistence/execution-persistence.js');

      const userId = randomUUID();
      const problemId = randomUUID();
      await pool1.query(
        `INSERT INTO users (id, name, email, pwd, role, "createdAt") VALUES ($1, $2, $3, $4, 'STUDENT', now())`,
        [userId, 'Day3 SQS User', 'day3-sqs@example.test', 'hash'],
      );
      await client1.problem.create({
        data: {
          id: problemId,
          title: 'Day 3 PG+ElasticMQ Problem',
          slug: `day3-sqs-${runId}`,
          description: 'Fixture problem',
        },
      });

      let totalAllocatedUnits = 0;
      const ensureBudget = async (units) => {
        for (const scope of [
          { scopeKind: 'GLOBAL', scopeId: 'global', ownerUserId: null },
          { scopeKind: 'USER', scopeId: userId, ownerUserId: userId },
        ]) {
          await client1.capacityBudget.upsert({
            where: {
              scopeKind_scopeId_profileKey: {
                scopeKind: scope.scopeKind,
                scopeId: scope.scopeId,
                profileKey: 'execution-admission-v1',
              },
            },
            create: {
              scopeKind: scope.scopeKind,
              scopeId: scope.scopeId,
              profileKey: 'execution-admission-v1',
              ownerUserId: scope.ownerUserId,
              configuredLimit: { workUnits: 1000 },
              allocatedVector: { workUnits: units },
            },
            update: {
              allocatedVector: { workUnits: units },
              version: { increment: 1 },
            },
          });
        }
      };

      const createDispatchingExecution = async ({ snapshotCount, profile = 'linux-amd64-cpp-gcc14' }) => {
        const executionId = randomUUID();
        const buildJobId = randomUUID();
        const buildAttemptId = randomUUID();
        const artifactId = randomUUID();
        const deadlineAt = new Date(Date.now() + 30 * 60_000);
        const secrets = [];
        const snapshotDigests = new Map();

        await client1.interactiveExecution.create({
          data: {
            id: executionId,
            userId,
            problemId,
            type: 'PROBLEM_SUBMIT',
            status: 'CREATED',
            sourceCode: 'int main() { return 0; }',
            sourceDigest: sha256Buf(`src:${executionId}`),
            language: 'cpp',
            limits: { timeLimitMs: 1500, memoryLimitMiB: 256, outputLimitBytes: 1_048_576 },
            targetProfile: profile,
            policyVersion: 'spv2-v1',
            idempotencyScope: 'day3-sqs:PROBLEM_SUBMIT',
            idempotencyKey: `idem:${executionId}`,
            requestDigest: sha256Buf(`req:${executionId}`),
            interactiveRequired: true,
            checkerRequired: true,
            snapshotRevision: 1,
            snapshotCount,
            deadlineAt,
          },
        });

        for (let ordinal = 0; ordinal < snapshotCount; ordinal += 1) {
          const snapshotId = randomUUID();
          const inputData = `SECRET_IN_${executionId}_${ordinal}`;
          const expectedOutput = `SECRET_OUT_${executionId}_${ordinal}`;
          const digest = sha256Buf(`${inputData}\n---\n${expectedOutput}`);
          secrets.push(inputData, expectedOutput);
          snapshotDigests.set(snapshotId, digest.toString('hex'));
          await client1.executionTestcaseSnapshot.create({
            data: {
              id: snapshotId,
              executionId,
              ordinal,
              visibility: ordinal === 0 ? 'PUBLIC' : 'HIDDEN',
              inputData,
              expectedOutput,
              checkerConfig: { type: 'TOKENS' },
              digest,
            },
          });
        }

        totalAllocatedUnits += snapshotCount;
        await ensureBudget(totalAllocatedUnits);
        await client1.admissionWorkQuota.create({
          data: {
            executionId,
            ownerId: userId,
            totalWorkUnits: BigInt(snapshotCount),
            remainingWorkUnits: BigInt(snapshotCount),
          },
        });
        await client1.buildJob.create({
          data: {
            id: buildJobId,
            executionId,
            status: 'RUNNING',
            profile,
            retryBudget: 0,
            retryPolicy: { maxAttempts: 1 },
            deadlineAt,
          },
        });
        await client1.buildAttempt.create({
          data: {
            id: buildAttemptId,
            buildJobId,
            generation: 1n,
            settlementStatus: 'PENDING',
          },
        });
        await client1.executionArtifact.create({
          data: {
            id: artifactId,
            executionId,
            buildAttemptId,
            version: 1,
            objectKey: `artifacts/${executionId}/solution`,
            manifestKey: `artifacts/${executionId}/manifest.json`,
            language: 'cpp',
            platform: 'linux/amd64',
            abiProfile: 'gcc-14-linux-amd64',
            toolchainDigest: `sha256:${'a'.repeat(64)}`,
            runtimeDigest: `sha256:${'b'.repeat(64)}`,
            lifecycle: 'BUILDING',
          },
        });
        await client1.executionArtifact.update({
          where: { id: artifactId },
          data: {
            lifecycle: 'READY',
            sizeBytes: 16_384n,
            checksumSha256: sha256Buf(`artifact:${artifactId}`),
            readyAt: new Date(),
          },
        });
        await client1.buildJob.update({
          where: { id: buildJobId },
          data: { status: 'SUCCEEDED', selectedArtifactId: artifactId },
        });
        await client1.interactiveExecution.update({
          where: { id: executionId },
          data: { status: 'BUILDING', version: { increment: 1 } },
        });
        await client1.interactiveExecution.update({
          where: { id: executionId },
          data: { status: 'DISPATCHING', version: { increment: 1 } },
        });

        return { executionId, secrets, snapshotDigests };
      };

      const execA = await createDispatchingExecution({ snapshotCount: 5 });
      const execCancelled = await createDispatchingExecution({ snapshotCount: 1 });

      const mat = await materializeCheckerExecutions(client1, { limit: 20, shardCount: 2 });
      assert.equal(mat.failed.length, 0, JSON.stringify(mat.failed));
      assert.equal(mat.materialized, 2);

      const sched = await schedulePendingCheckerTasks(client1, { limit: 20, dispatchTtlSeconds: 60 });
      assert.equal(sched.failed.length, 0, JSON.stringify(sched.failed));
      assert.equal(sched.scheduled, 6);

      await client1.$transaction(async (tx) => {
        await closeParentGate(tx, {
          executionId: execCancelled.executionId,
          cancellationId: `day3-sqs-stop:${execCancelled.executionId}`,
          requestedCause: 'USER_STOP',
          eventId: `parent-cancel:${execCancelled.executionId}:day3-sqs`,
        });
      });

      const poisonEventId = `checker-poison:${randomUUID()}`;
      await client1.$transaction(async (tx) => {
        await enqueueExecutionOutbox(tx, {
          eventId: poisonEventId,
          eventType: 'CheckerTaskRequested',
          eventVersion: 1,
          executionId: execA.executionId,
          aggregateId: 'not-a-uuid',
          payload: { broken: true },
        });
      });
      await pool1.query(
        `UPDATE execution_outbox SET "availableAt" = clock_timestamp() - INTERVAL '1 second' WHERE "eventId" = $1`,
        [poisonEventId],
      );

      const sender = createSqsCheckerCommandSender({
        queueUrl: checkerQueueUrl,
        defaultTimeoutMs: 5_000,
        sendCommand: (command, opts) => sqsClient.send(command, opts),
      });

      const [pub1, pub2] = await Promise.all([
        publishPendingCheckerRequests(client1, sender, { batchSize: 10, leaseSeconds: 30, sendTimeoutMs: 5_000 }),
        publishPendingCheckerRequests(client2, sender, { batchSize: 10, leaseSeconds: 30, sendTimeoutMs: 5_000 }),
      ]);
      assert.equal(pub1.published + pub2.published, 5, JSON.stringify({ pub1, pub2 }));
      assert.equal(pub1.cancelled + pub2.cancelled, 2, JSON.stringify({ pub1, pub2 }));

      // Drain judge-checker-commands and assert exact 5 unique real SQS messages.
      const received = [];
      for (let poll = 0; poll < 5 && received.length < 5; poll += 1) {
        const res = await sqsClient.send(new ReceiveMessageCommand({
          QueueUrl: checkerQueueUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 1,
          MessageAttributeNames: ['All'],
        }));
        for (const msg of res.Messages ?? []) {
          received.push(msg);
          await sqsClient.send(new DeleteMessageCommand({
            QueueUrl: checkerQueueUrl,
            ReceiptHandle: msg.ReceiptHandle,
          }));
        }
      }
      assert.equal(received.length, 5);

      const seenEventIds = new Set();
      const seenOrdinals = [];
      for (const msg of received) {
        assert.equal(msg.MessageAttributes?.eventType?.StringValue, 'CheckerTaskRequested');
        assert.equal(msg.MessageAttributes?.eventVersion?.StringValue, '1');
        const bodyRaw = msg.Body ?? '';
        for (const secret of execA.secrets) {
          assert.equal(bodyRaw.includes(secret), false, `SQS body leaked ${secret}`);
        }
        const body = JSON.parse(bodyRaw);
        assert.equal(body.executionId, execA.executionId);
        assert.equal(body.testcaseDigest, execA.snapshotDigests.get(body.snapshotId));
        assert.equal(body.fencingGeneration, '1');
        assert.equal(seenEventIds.has(body.eventId), false, `duplicate eventId ${body.eventId}`);
        seenEventIds.add(body.eventId);
        seenOrdinals.push(body.ordinal);
      }
      assert.deepEqual(seenOrdinals.sort((a, b) => a - b), [0, 1, 2, 3, 4]);

      // Confirm no extra messages on checker, build, or DLQ queues.
      for (const qName of ['judge-checker-commands', 'judge-build-commands', 'judge-checker-commands-dlq']) {
        const check = await sqsClient.send(new ReceiveMessageCommand({
          QueueUrl: queueUrl(qName),
          MaxNumberOfMessages: 1,
          WaitTimeSeconds: 0,
        }));
        assert.equal(check.Messages?.length ?? 0, 0, `${qName} should be empty`);
      }

      const cancelledOutbox = await client1.executionOutbox.findFirst({
        where: { executionId: execCancelled.executionId, eventType: 'CheckerTaskRequested' },
      });
      assert.ok(cancelledOutbox.cancelledAt instanceof Date);
      assert.equal(cancelledOutbox.lastError, 'PARENT_GATE_CLOSED');

      const poisonRow = await client1.executionOutbox.findUnique({ where: { eventId: poisonEventId } });
      assert.ok(poisonRow.cancelledAt instanceof Date);
      assert.equal(poisonRow.lastError, 'CHECKER_OUTBOX_PAYLOAD_INVALID');

      assert.equal(await auditAdmissionQuotaIntegrity(client1), 0);
    } finally {
      sqsClient?.destroy();
      await Promise.allSettled([client1?.$disconnect(), client2?.$disconnect()]);
      await Promise.allSettled([pool1?.end(), pool2?.end()]);
      for (const cid of [emqContainerId, pgContainerId]) {
        if (cid) {
          try {
            docker('rm', '-f', '-v', cid);
          } catch {
            // ignore if already removed
          }
        }
      }
    }
  },
);
