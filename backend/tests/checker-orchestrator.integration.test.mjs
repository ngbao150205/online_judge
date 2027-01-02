import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';

const image = 'sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1';
const docker = (...args) =>
  execFileSync('docker', ['--context', 'desktop-linux', ...args], {
    encoding: 'utf8',
    timeout: 60_000,
  });
const sha256Buf = (value) => createHash('sha256').update(value).digest();
const runId = process.env.ACCEPTANCE_RUN_ID;
const marker = 'day3-checker-orchestrator';

test(
  'Day 3 Orchestrator k1 PostgreSQL disposable acceptance',
  { skip: process.env.RUN_POSTGRES_INTEGRATION !== 'true', timeout: 180_000 },
  async () => {
    assert.match(runId ?? '', /^[a-f0-9]{32}$/);
    assert.equal(process.env.DOCKER_CONTEXT, 'desktop-linux');
    for (const v of ['DOCKER_HOST', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'DOCKER_API_VERSION', 'DOCKER_CONFIG']) {
      assert.equal(process.env[v], undefined);
    }
    assert.equal(process.env.POSTGRES_TEST_IMAGE, image);
    assert.equal(docker('image', 'inspect', image, '--format', '{{.Id}}').trim(), image);

    const name = `judge-day3-orch-${runId}`;
    const password = randomBytes(24).toString('hex');
    const dbName = 'judge_day3_orch_test';
    let containerId;
    let pool1;
    let pool2;
    let client1;
    let client2;

    try {
      containerId = docker(
        'create',
        '--pull=never',
        '--name',
        name,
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
        image,
      ).trim();
      assert.match(containerId, /^[a-f0-9]{64}$/);
      docker('start', containerId);

      let ready = false;
      for (let i = 0; i < 60; i += 1) {
        try {
          docker('exec', containerId, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', dbName);
          ready = true;
          break;
        } catch {
          await delay(500);
        }
      }
      assert.ok(ready, 'disposable PostgreSQL ready');

      const portText = docker('port', containerId, '5432/tcp').trim();
      assert.match(portText, /^127\.0\.0\.1:\d+$/);
      const port = Number(portText.split(':')[1]);
      const connectionString = `postgresql://postgres:${password}@127.0.0.1:${port}/${dbName}`;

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
          ['--context', 'desktop-linux', 'exec', '-i', containerId, 'psql', '-U', 'postgres', '-d', dbName, '-v', 'ON_ERROR_STOP=1'],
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

      const {
        materializeCheckerExecutions,
        schedulePendingCheckerTasks,
      } = await import('../dist/src/services/checker/checker-orchestrator.service.js');
      const {
        publishPendingCheckerRequests,
      } = await import('../dist/src/services/checker/checker-outbox-publisher.service.js');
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
        [userId, 'Day3 User', 'day3-orch@example.test', 'hash'],
      );
      await client1.problem.create({
        data: {
          id: problemId,
          title: 'Day 3 Orchestrator Problem',
          slug: `day3-orch-${runId}`,
          description: 'Fixture problem',
        },
      });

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

      let totalAllocatedUnits = 0;
      const createDispatchingExecution = async ({
        type = 'PROBLEM_SUBMIT',
        snapshotCount = 0,
        language = 'cpp',
        platform = 'linux/amd64',
        profile = 'linux-amd64-cpp-gcc14',
        abiProfile = 'gcc-14-linux-amd64',
      }) => {
        const executionId = randomUUID();
        const buildJobId = randomUUID();
        const buildAttemptId = randomUUID();
        const artifactId = randomUUID();
        const deadlineAt = new Date(Date.now() + 30 * 60_000);
        const secretInputs = [];
        const secretOutputs = [];
        const snapshotDigests = new Map();

        await client1.interactiveExecution.create({
          data: {
            id: executionId,
            userId,
            problemId,
            type,
            status: 'CREATED',
            sourceCode: 'int main() { return 0; }',
            sourceDigest: sha256Buf(`src:${executionId}`),
            language,
            limits: { timeLimitMs: 1500, memoryLimitMiB: 256, outputLimitBytes: 1_048_576 },
            targetProfile: profile,
            policyVersion: 'spv2-v1',
            idempotencyScope: `day3-orch:${type}`,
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
          const inputData = `TOP_SECRET_INPUT_${executionId}_${ordinal}`;
          const expectedOutput = `TOP_SECRET_OUTPUT_${executionId}_${ordinal}`;
          const digest = sha256Buf(`${inputData}\n---\n${expectedOutput}`);
          secretInputs.push(inputData);
          secretOutputs.push(expectedOutput);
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

        if (snapshotCount > 0) {
          await client1.interactiveExecution.update({
            where: { id: executionId },
            data: { snapshotSealedAt: new Date() },
          });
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
        }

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
            language,
            platform,
            abiProfile,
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
          data: {
            status: 'SUCCEEDED',
            selectedArtifactId: artifactId,
          },
        });
        await client1.interactiveExecution.update({
          where: { id: executionId },
          data: { status: 'BUILDING', version: { increment: 1 } },
        });
        await client1.interactiveExecution.update({
          where: { id: executionId },
          data: { status: 'DISPATCHING', version: { increment: 1 } },
        });

        return { executionId, artifactId, secretInputs, secretOutputs, snapshotDigests };
      };

      // Fixture A: PROBLEM_SUBMIT with 5 snapshots (shardCount = 2 -> shards 3 + 2).
      const execA = await createDispatchingExecution({ type: 'PROBLEM_SUBMIT', snapshotCount: 5 });
      // Fixture B: PROBLEM_TRIAL with 0 snapshots (must NOT create empty CheckerExecution).
      const execB = await createDispatchingExecution({ type: 'PROBLEM_TRIAL', snapshotCount: 0 });
      // Fixture A2: Pre-existing CheckerExecution + shards + tasks while Parent is still DISPATCHING.
      const execA2 = await createDispatchingExecution({ type: 'PROBLEM_SUBMIT', snapshotCount: 2 });
      const existingSnaps = await client1.executionTestcaseSnapshot.findMany({
        where: { executionId: execA2.executionId },
        orderBy: { ordinal: 'asc' },
      });
      const existingCe = await client1.checkerExecution.create({
        data: {
          executionId: execA2.executionId,
          artifactId: execA2.artifactId,
          status: 'PENDING',
          snapshotRevision: 1,
          profile: 'linux-amd64-cpp-gcc14',
          policyVersion: 'spv2-v1',
          requiredCount: 2,
          shardCount: 1,
        },
      });
      await client1.checkerCounterShard.create({
        data: { checkerExecutionId: existingCe.id, shardId: 0, requiredCount: 2 },
      });
      await client1.checkerTask.createMany({
        data: existingSnaps.map((snap) => ({
          checkerExecutionId: existingCe.id,
          snapshotId: snap.id,
          profile: 'linux-amd64-cpp-gcc14',
          ordinal: snap.ordinal,
          shardId: 0,
          status: 'PENDING',
          nextEligibleAt: new Date(),
          retryBudget: 0,
          retryPolicy: { maxAttempts: 1 },
          workShare: 1n,
        })),
      });

      // Step 1: Materialize (D3-06).
      const matRes = await materializeCheckerExecutions(client1, { limit: 20, shardCount: 2 });
      assert.equal(matRes.failed.length, 0, JSON.stringify(matRes.failed));
      assert.equal(matRes.materialized, 1);
      assert.equal(matRes.advancedAlreadyMaterialized, 1);
      assert.equal(matRes.markedNotStartedZeroSnapshots, 1);

      const parentA = await client1.interactiveExecution.findUnique({ where: { id: execA.executionId } });
      assert.equal(parentA.status, 'RUNNING');
      const ceA = await client1.checkerExecution.findUnique({ where: { executionId: execA.executionId } });
      assert.equal(ceA.status, 'PENDING');
      assert.equal(ceA.requiredCount, 5);
      assert.equal(ceA.shardCount, 2);
      const shardsA = await client1.checkerCounterShard.findMany({
        where: { checkerExecutionId: ceA.id },
        orderBy: { shardId: 'asc' },
      });
      assert.deepEqual(
        shardsA.map((s) => ({ shardId: s.shardId, requiredCount: s.requiredCount })),
        [
          { shardId: 0, requiredCount: 3 },
          { shardId: 1, requiredCount: 2 },
        ],
      );
      const tasksA = await client1.checkerTask.findMany({
        where: { checkerExecutionId: ceA.id },
        orderBy: { ordinal: 'asc' },
      });
      assert.equal(tasksA.length, 5);
      assert.ok(tasksA.every((t) => t.status === 'PENDING' && t.workShare === 1n && t.retryBudget === 0));

      const parentA2 = await client1.interactiveExecution.findUnique({ where: { id: execA2.executionId } });
      assert.equal(parentA2.status, 'RUNNING');
      assert.equal(await client1.checkerTask.count({ where: { checkerExecutionId: existingCe.id } }), 2);

      const parentB = await client1.interactiveExecution.findUnique({ where: { id: execB.executionId } });
      assert.equal(parentB.status, 'DISPATCHING');
      assert.equal(parentB.checkerDisposition, 'NOT_STARTED');
      assert.equal(await client1.checkerExecution.count({ where: { executionId: execB.executionId } }), 0);

      // Idempotency re-run.
      const matRes2 = await materializeCheckerExecutions(client1, { limit: 20, shardCount: 2 });
      assert.equal(matRes2.scanned, 0);
      assert.equal(await auditAdmissionQuotaIntegrity(client1), 0);

      // Fixture E: Stale-gate cancellation case (1 snapshot, scheduled then gate closed).
      const execE = await createDispatchingExecution({ type: 'PROBLEM_SUBMIT', snapshotCount: 1 });
      const matE = await materializeCheckerExecutions(client1, { limit: 10, shardCount: 2 });
      assert.equal(matE.materialized, 1);

      // Step 2: Schedule pending tasks (D3-07). Total = 5 (A) + 2 (A2) + 1 (E) = 8.
      const schedRes = await schedulePendingCheckerTasks(client1, { limit: 50, dispatchTtlSeconds: 60 });
      assert.equal(schedRes.failed.length, 0, JSON.stringify(schedRes.failed));
      assert.equal(schedRes.scheduled, 8);

      const schedRes2 = await schedulePendingCheckerTasks(client1, { limit: 50 });
      assert.equal(schedRes2.scanned, 0);

      const ceAAfterSched = await client1.checkerExecution.findUnique({ where: { id: ceA.id } });
      assert.equal(ceAAfterSched.status, 'QUEUED');

      const outboxA = await client1.executionOutbox.findMany({
        where: { executionId: execA.executionId, eventType: 'CheckerTaskRequested' },
      });
      assert.equal(outboxA.length, 5);
      for (const row of outboxA) {
        const serialized = JSON.stringify(row.payload);
        for (const s of [...execA.secretInputs, ...execA.secretOutputs]) {
          assert.equal(serialized.includes(s), false, `outbox leaked secret ${s}`);
        }
        assert.equal(row.payload.testcaseDigest, execA.snapshotDigests.get(row.payload.snapshotId));
      }

      const reservationsA = await client1.executionReservation.findMany({
        where: { executionId: execA.executionId },
      });
      assert.equal(reservationsA.length, 5);
      assert.ok(reservationsA.every((r) => r.pool === 'CHECKER' && r.status === 'RESERVED' && r.drrCost === 1n));

      assert.equal(await auditAdmissionQuotaIntegrity(client1), 0);

      // Close gate on execE before publishing so outbox cancels cleanly.
      await client1.$transaction(async (tx) => {
        await closeParentGate(tx, {
          executionId: execE.executionId,
          cancellationId: `day3-stop:${execE.executionId}`,
          requestedCause: 'USER_STOP',
          eventId: `parent-cancel:${execE.executionId}:day3`,
        });
      });

      // Poisoned outbox row with non-UUID aggregateId tests safe SQL regex cast guard.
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

      // Step 3: Concurrent SKIP LOCKED publish across 2 independent DB connections (A + A2 = 7 valid, E + poison = 2 cancelled).
      const deliveredIds = [];
      const sender = {
        async send(envelope) {
          await delay(25);
          deliveredIds.push(envelope.eventId);
          return { messageId: `msg-${envelope.eventId}` };
        },
      };
      const [pub1, pub2] = await Promise.all([
        publishPendingCheckerRequests(client1, sender, { batchSize: 10, leaseSeconds: 30, sendTimeoutMs: 5_000 }),
        publishPendingCheckerRequests(client2, sender, { batchSize: 10, leaseSeconds: 30, sendTimeoutMs: 5_000 }),
      ]);
      assert.equal(pub1.published + pub2.published, 7, JSON.stringify({ pub1, pub2 }));
      assert.equal(pub1.cancelled + pub2.cancelled, 2, JSON.stringify({ pub1, pub2 }));
      assert.equal(new Set(deliveredIds).size, 7, 'FOR UPDATE OF eo SKIP LOCKED must prevent duplicate sends');

      const outboxE = await client1.executionOutbox.findFirst({
        where: { executionId: execE.executionId, eventType: 'CheckerTaskRequested' },
      });
      assert.ok(outboxE.cancelledAt instanceof Date);
      assert.equal(outboxE.lastError, 'PARENT_GATE_CLOSED');

      const poisonRow = await client1.executionOutbox.findUnique({ where: { eventId: poisonEventId } });
      assert.ok(poisonRow.cancelledAt instanceof Date);
      assert.equal(poisonRow.lastError, 'CHECKER_OUTBOX_PAYLOAD_INVALID');

      const deliveredRowsA = await client1.executionOutbox.findMany({
        where: { executionId: execA.executionId, eventType: 'CheckerTaskRequested', eventId: { not: poisonEventId } },
      });
      assert.ok(deliveredRowsA.every((r) => r.deliveredAt instanceof Date && r.leaseToken === null && r.leaseUntil === null));

      // Step 4: Transient send failure -> backoff retry -> recovery publish.
      const execF = await createDispatchingExecution({ type: 'PROBLEM_SUBMIT', snapshotCount: 1 });
      await materializeCheckerExecutions(client1, { limit: 10, shardCount: 2 });
      await schedulePendingCheckerTasks(client1, { limit: 10 });

      let attemptsSeen = 0;
      const flakySender = {
        async send(envelope) {
          attemptsSeen += 1;
          if (attemptsSeen === 1) throw new Error('SQS_TRANSIENT_TIMEOUT');
          return { messageId: `retry-${envelope.eventId}` };
        },
      };
      const retryRun1 = await publishPendingCheckerRequests(client1, flakySender, {
        batchSize: 5,
        leaseSeconds: 30,
        sendTimeoutMs: 5_000,
        maxBackoffSeconds: 5,
        randomFn: () => 1,
      });
      assert.equal(retryRun1.retried, 1);
      assert.equal(retryRun1.published, 0);

      const retriedRow = await client1.executionOutbox.findFirst({
        where: { executionId: execF.executionId, eventType: 'CheckerTaskRequested' },
      });
      assert.equal(retriedRow.deliveredAt, null);
      assert.equal(retriedRow.leaseToken, null);
      const retriedClock = await pool1.query(
        `SELECT ("availableAt" > clock_timestamp()) AS "inFuture" FROM execution_outbox WHERE id = $1::uuid`,
        [retriedRow.id],
      );
      assert.equal(retriedClock.rows[0].inFuture, true);
      assert.equal(retriedRow.lastError, 'SQS_TRANSIENT_TIMEOUT');

      // Advance clock eligibility via DB update and verify recovery.
      await pool1.query(
        `UPDATE execution_outbox SET "availableAt" = clock_timestamp() - INTERVAL '1 second' WHERE id = $1::uuid`,
        [retriedRow.id],
      );
      const retryRun2 = await publishPendingCheckerRequests(client1, flakySender, {
        batchSize: 5,
        leaseSeconds: 30,
        sendTimeoutMs: 5_000,
      });
      assert.equal(retryRun2.published, 1);
      assert.equal(attemptsSeen, 2);

      // Final integrity audit.
      assert.equal(await auditAdmissionQuotaIntegrity(client1), 0);
    } finally {
      await Promise.allSettled([client1?.$disconnect(), client2?.$disconnect()]);
      await Promise.allSettled([pool1?.end(), pool2?.end()]);
      if (containerId) {
        try {
          docker('rm', '-f', '-v', containerId);
        } catch {
          // ignore cleanup failure if already gone
        }
      }
    }
  },
);
