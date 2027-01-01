import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import https from 'node:https';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import grpc, { ServerCredentials, status } from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import { acceptExecutionRequest, resolveCanonicalEnabled } from '../dist/src/services/execution/acceptance.service.js';
import { createRoadmapAdminService, updateRoadmapAdminService } from '../dist/src/services/roadmap.admin.service.js';
import {
  auditAdmissionQuotaIntegrity,
  reconcileAdmissionQuota,
  releaseCheckerTaskQuota,
  releaseUnmaterializedAdmissionQuota,
} from '../dist/src/persistence/admission-quota.js';
import {
  acceptInboxEvent,
  acceptRequestReceipt,
  assertCurrentAttempt,
  assertParentGateOpen,
  acquireArtifactUse,
  closeParentGate,
  compareAndSetParent,
  enqueueExecutionOutbox,
  expireArtifactIfUnused,
  finalizeParent,
  insertOfficialEvaluationOnce,
  lockBuildAttempt,
  lockBuildJob,
  lockBuildReservation,
  lockParentGate,
  releaseReservationAfterSettlement,
  settleAttemptFromEvidence,
  withExecutionTransaction,
} from '../dist/src/persistence/execution-persistence.js';
import {
  applyWorkerHeartbeat, markWorkerDraining, markWorkerStreamDisconnected, registerProvisionedWorker, WorkerRegistryError,
} from '../dist/src/grpc/worker-registry.persistence.js';
import { workerGatewayHandlers } from '../dist/src/grpc/worker-server.js';
import { authenticatedCertificate } from '../dist/src/grpc/worker-auth.js';
import { closeWorkerControlStreams } from '../dist/src/grpc/worker-control.js';
import { activateHostAgent, authorizeWorkspace, heartbeatHostAgent, registerHostAgent } from '../dist/src/services/host-agent/registration.service.js';
import { HostAgentError } from '../dist/src/services/host-agent/registration.service.js';
import { createHostAgentPrivateServer } from '../dist/src/services/host-agent/private-server.js';
import { canonicalizeLaunchPermitV2, verifyLaunchPermitV2 } from '../dist/src/security/host-agent/permit-crypto-v2.js';
import { consumeHostLaunchGrant, issueHostLaunchGrant } from '../dist/src/services/host-agent/launch-grant.service.js';
import { settleHostAgentCommand } from '../dist/src/services/host-agent/command.service.js';
import { reconcileReportedHostAgentSettlements } from '../dist/src/services/host-agent/settlement-reconciler.js';
import { buildSlotsReleasedTotal } from '../dist/src/monitoring/metrics.js';

async function settlementReleaseMetric() {
  const data = await buildSlotsReleasedTotal.get();
  return data.values.find(value => value.labels.reason === 'settle')?.value ?? 0;
}
import { signLaunchPermit, verifyLaunchPermit } from '../dist/src/security/host-agent/permit-crypto.js';

const ids = {
  user: '10000000-0000-4000-8000-000000000001',
  problem: '20000000-0000-4000-8000-000000000001',
  testcase: '30000000-0000-4000-8000-000000000001',
  submission: '40000000-0000-4000-8000-000000000001',
  result: '50000000-0000-4000-8000-000000000001',
  roadmap: '60000000-0000-4000-8000-000000000001',
  progress: '70000000-0000-4000-8000-000000000001',
  playground: '80000000-0000-4000-8000-000000000001',
  outbox: '90000000-0000-4000-8000-000000000001',
};

const legacyFixtureSql = `
INSERT INTO users (id,name,email,pwd,role,"createdAt") VALUES ('${ids.user}','Fixture User','fixture@example.test','hash','STUDENT',now());
INSERT INTO problems (id,title,slug,description,difficulty,"timeLimit","memoryLimit","isActive","checkerType") VALUES ('${ids.problem}','Fixture Problem','fixture-problem','Description','EASY',1000,256,true,'TOKENS');
INSERT INTO testcases (id,"problemId","inputData","expectedOutput","isHidden","orderIndex") VALUES ('${ids.testcase}','${ids.problem}','1','1',false,0);
INSERT INTO submissions (id,"userId","problemId",language,"sourceCode",status,"totalTestcases","createdAt","testcaseVersion") VALUES ('${ids.submission}','${ids.user}','${ids.problem}','python','print(1)','PENDING',1,now(),1);
INSERT INTO submission_results (id,"submissionId","testcaseId",status,"executionTime","output","expectedOutput") VALUES ('${ids.result}','${ids.submission}','${ids.testcase}','PENDING',0,'1','1');
INSERT INTO roadmaps (id,title,"isActive","createdAt","updatedAt") VALUES ('${ids.roadmap}','Fixture Roadmap',true,now(),now());
INSERT INTO roadmap_progress (id,"userId","roadmapId","problemId","isSolved","attemptCount") VALUES ('${ids.progress}','${ids.user}','${ids.roadmap}','${ids.problem}',false,2);
INSERT INTO playground_runs (id,"userId","problemId",language,"sourceCode","customInput",status,"deadlineAt") VALUES ('${ids.playground}','${ids.user}','${ids.problem}','python','print(1)','', 'COMPLETED',now()+interval '1 day');
INSERT INTO outbox_jobs (id,"submissionId",payload) VALUES ('${ids.outbox}','${ids.submission}','{"type":"legacy"}');
`;

test('BE-2.1 migrations preserve legacy data and enforce persistence primitives', {
  skip: process.env.RUN_POSTGRES_INTEGRATION !== 'true', timeout: 240000,
}, async () => {
  const acceptanceRunId = process.env.ACCEPTANCE_RUN_ID;
  const postgresTestImage = process.env.POSTGRES_TEST_IMAGE;
  assert.match(acceptanceRunId ?? '', /^[a-f0-9]{32}$/, 'acceptance run ID must be supplied by the owner harness');
  assert.equal(process.env.DOCKER_CONTEXT, 'desktop-linux', 'integration Docker operations must use desktop-linux');
  for (const variable of ['DOCKER_HOST', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'DOCKER_API_VERSION', 'DOCKER_CONFIG']) {
    assert.equal(process.env[variable], undefined, `${variable} must not override the approved Docker context`);
  }
  assert.equal(postgresTestImage, 'sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1',
    'integration test must use the verified local PostgreSQL image ID');
  const container = `judge-be21-${acceptanceRunId}-${randomUUID().replaceAll('-', '').slice(0, 8)}`;
  const docker = (...args) => execFileSync('docker', ['--context', 'desktop-linux', ...args], { encoding: 'utf8', timeout: 30000 });
  const dockerSpawnSync = (args, options) => spawnSync('docker', ['--context', 'desktop-linux', ...args], options);
  let createdContainerId = null;
  let pool;
  let client;
  let grpcServer;
  let grpcRestartServer;
  let grpcClient;
  let grpcRestartClient;
  let grpcSecondClient;
  let hostAgentServer;
  let certDir;
  try {
    createdContainerId = docker('create', '--pull=never', '--name', container, '--label', 'judge.acceptance=task-62.2-6b',
      '--label', `judge.acceptance.run=${acceptanceRunId}`, '--memory', '384m', '--cpus', '1', '--pids-limit', '256',
      '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,size=384m', '-p', '127.0.0.1::5432',
      '-e', 'POSTGRES_PASSWORD=temporary-test-password', '-e', 'POSTGRES_DB=judge_migrations_test', postgresTestImage).trim();
    assert.match(createdContainerId, /^[a-f0-9]{64}$/, 'Docker must return the identity of the newly created container');
    docker('start', createdContainerId);
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const probe = dockerSpawnSync(['exec', createdContainerId,
        'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'judge_migrations_test'], { timeout: 2000 });
      if (probe.status === 0) { ready = true; break; }
      if (probe.error && probe.error.code !== 'ETIMEDOUT') throw probe.error;
      if (probe.status !== null && ![1, 2].includes(probe.status)) {
        throw new Error(`Temporary PostgreSQL readiness probe failed: ${probe.stderr?.toString() ?? probe.stdout?.toString() ?? probe.status}`);
      }
      await delay(1000);
    }
    assert.ok(ready, 'temporary PostgreSQL must be ready');

    const portText = docker('port', createdContainerId, '5432/tcp').trim();
    const port = Number(portText.slice(portText.lastIndexOf(':') + 1));
    assert.ok(port > 0, 'temporary database is published only on loopback');
    const connectionString = `postgresql://postgres:temporary-test-password@127.0.0.1:${port}/judge_migrations_test`;
    pool = new pg.Pool({ connectionString });
    const migrationsRoot = new URL('../prisma/migrations/', import.meta.url);
    const migrations = (await readdir(migrationsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    const be21 = migrations.find((name) => name.startsWith('20261209000000_execution_persistence_foundation'));
    assert.ok(be21, 'BE-2.1 additive migration exists');
    const workerRegistryMigration = migrations.find((name) => name.startsWith('20261210000000_worker_registry_identity'));
    assert.ok(workerRegistryMigration, 'BE-2.3.1 additive worker registry migration exists');
    const buildClaimMigration = migrations.find((name) => name.startsWith('20261211000000_build_claim_idempotency'));
    assert.ok(buildClaimMigration, 'BE-2.3.2 additive Build claim migration exists');

    const be21Index = migrations.indexOf(be21);
    const workerRegistryIndex = migrations.indexOf(workerRegistryMigration);
    const buildClaimIndex = migrations.indexOf(buildClaimMigration);

    assert.equal(workerRegistryIndex, be21Index + 1, 'worker registry migration must follow BE-2.1');
    assert.equal(buildClaimIndex, workerRegistryIndex + 1, 'Build claim migration must follow worker registry');

    const legacyMigrations = migrations.slice(0, be21Index);
    const remainingMigrations = migrations.slice(buildClaimIndex + 1);

    async function apply(database, migration) {
      const sql = await readFile(new URL(`${migration}/migration.sql`, migrationsRoot), 'utf8');
      const result = dockerSpawnSync(['exec', '-i', createdContainerId, 'psql', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1'], {
        input: sql, encoding: 'utf8', timeout: 60000,
      });
      assert.equal(result.status, 0, `migration ${migration} on ${database}: ${result.stderr || result.stdout}`);
    }

    // Fresh-schema path: apply every migration and check the generated Prisma model surface.
    for (const migration of migrations) await apply('judge_migrations_test', migration);
    const columns = await pool.query(`SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public'`);
    for (const model of Prisma.dmmf.datamodel.models) {
      for (const field of model.fields.filter((candidate) => candidate.kind !== 'object')) {
        assert.ok(columns.rows.some((column) => column.table_name === (model.dbName || model.name)
          && column.column_name === (field.dbName || field.name)), `${model.name}.${field.name}`);
      }
    }
    const requiredIndexes = [
      'build_attempts_one_unsettled_per_job_idx', 'checker_task_attempts_one_unsettled_per_task_idx',
      'interactive_control_leases_one_active_per_session_idx', 'execution_reservations_one_live_build_attempt_idx',
      'execution_reservations_one_live_interactive_attempt_idx', 'execution_reservations_one_live_checker_attempt_idx',
      'execution_outbox_dispatch_idx', 'submissions_executionId_key',
      'host_agent_registrations_status_lease_idx', 'host_agent_certificates_host_status_notAfter_idx',
      'host_agent_registrations_active_instance_key',
      'host_agent_incarnations_one_active_per_host_idx', 'host_agent_incarnations_host_registration_request_key',
      'host_workspace_authorizations_host_request_key', 'host_workspace_authorizations_one_authorized_attempt_idx',
      'host_launch_grants_consume_receipt_key', 'host_launch_grants_host_incarnation_status_idx', 'host_launch_grants_workspace_authorization_idx',
    ];
    const indexes = await pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname='public'`);
    for (const index of requiredIndexes) assert.ok(indexes.rows.some((row) => row.indexname === index), `index ${index}`);

    const activeIncarnationIndex = await pool.query(`
      SELECT i.indisunique
      FROM pg_index i
      JOIN pg_class idx ON idx.oid = i.indexrelid
      JOIN pg_namespace ns ON ns.oid = idx.relnamespace
      WHERE ns.nspname = 'public'
        AND idx.relname = 'host_agent_registrations_active_instance_key'
    `);

    assert.equal(
      activeIncarnationIndex.rows[0]?.indisunique,
      true,
      'active incarnation index must enforce uniqueness'
    );

    const hostAgentTables = await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('host_agent_registrations','host_agent_certificates','host_agent_incarnations','host_workspace_authorizations')`);
    assert.deepEqual(hostAgentTables.rows.map(row => row.table_name).sort(), ['host_agent_certificates','host_agent_incarnations','host_agent_registrations','host_workspace_authorizations'], 'Host Agent identity and authorization tables are additive');

    const workerColumns = await pool.query(`SELECT column_name,is_nullable FROM information_schema.columns WHERE table_name='worker_registrations'`);
    assert.equal(workerColumns.rows.find((row) => row.column_name === 'bootId')?.is_nullable, 'YES', 'workers can be provisioned before first boot');
    assert.ok(workerColumns.rows.some((row) => row.column_name === 'certificateFingerprint'), 'certificate fingerprint is persisted');
    const workerIndexes = await pool.query(`SELECT indexname FROM pg_indexes WHERE tablename='worker_registrations'`);
    for (const index of ['worker_registrations_stableHostIdentity_key', 'worker_registrations_certificateIdentity_key', 'worker_registrations_certificateFingerprint_key']) {
      assert.ok(workerIndexes.rows.some((row) => row.indexname === index), `worker identity index ${index}`);
    }
    await pool.query(`INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt") VALUES ('test-worker','host-test','BUILD','linux-amd64','spiffe://test/worker/test-worker/pool/BUILD','keyref:test',repeat('a',64),'["cpp"]','{"slots":1}',now())`);
    await assert.rejects(pool.query(`INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt") VALUES ('test-worker-duplicate','host-test','BUILD','linux-amd64','spiffe://test/worker/duplicate/pool/BUILD','keyref:duplicate',repeat('b',64),'["cpp"]','{"slots":1}',now())`), /worker_registrations_stableHostIdentity_key/);
    await assert.rejects(pool.query(`INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt") VALUES ('test-worker-fingerprint-duplicate','host-fingerprint','BUILD','linux-amd64','spiffe://test/worker/fingerprint/pool/BUILD','keyref:fingerprint',repeat('a',64),'["cpp"]','{"slots":1}',now())`), /worker_registrations_certificateFingerprint_key/);
    await assert.rejects(pool.query(`INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt") VALUES ('test-worker-identity-duplicate','host-identity','BUILD','linux-amd64','spiffe://test/worker/test-worker/pool/BUILD','keyref:identity',repeat('d',64),'["cpp"]','{"slots":1}',now())`), /worker_registrations_certificateIdentity_key/);
    await assert.rejects(pool.query(`INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt") VALUES ('test-worker-invalid-fingerprint','host-invalid','BUILD','linux-amd64','spiffe://test/worker/invalid/pool/BUILD','keyref:invalid','not-a-sha256-fingerprint','["cpp"]','{"slots":1}',now())`), /worker_registrations_certificateFingerprint_format_check/);

    // Legacy path: migrate only to the prior schema, seed representative rows, then expand in place.
    docker('exec', createdContainerId, 'createdb', '-U', 'postgres', 'judge_legacy_fixture');
    for (const migration of legacyMigrations) {
      await apply('judge_legacy_fixture', migration);
    }
    const seed = dockerSpawnSync(['exec', '-i', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-v', 'ON_ERROR_STOP=1'], {
      input: legacyFixtureSql, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(seed.status, 0, `legacy fixture seed: ${seed.stderr}`);
    await apply('judge_legacy_fixture', be21);
    docker('exec', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-v', 'ON_ERROR_STOP=1', '-c', `INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","bootId",capabilities,"resourceCapacity","updatedAt") VALUES ('legacy-worker-a','duplicate-host','BUILD','linux-amd64','spiffe://test/worker/a/pool/BUILD','keyref:a','legacy-boot-a','[]','{}',now()),('legacy-worker-b','duplicate-host','BUILD','linux-amd64','spiffe://test/worker/b/pool/BUILD','keyref:b','legacy-boot-b','[]','{}',now())`);
    const rejectedDuplicateMigration = dockerSpawnSync(['exec', '-i', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-v', 'ON_ERROR_STOP=1'], {
      input: await readFile(new URL(`${workerRegistryMigration}/migration.sql`, migrationsRoot), 'utf8'), encoding: 'utf8', timeout: 30000,
    });
    assert.notEqual(rejectedDuplicateMigration.status, 0, 'worker registry migration rejects duplicate provisioned identity');
    assert.match(rejectedDuplicateMigration.stderr, /duplicate worker stableHostIdentity/);
    docker('exec', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-v', 'ON_ERROR_STOP=1', '-c', `DELETE FROM worker_registrations WHERE "workerId" IN ('legacy-worker-a','legacy-worker-b')`);
    docker('exec', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-v', 'ON_ERROR_STOP=1', '-c', `INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","bootId",capabilities,"resourceCapacity","updatedAt") VALUES ('legacy-worker-c','unique-host-c','BUILD','linux-amd64','duplicate-cert-identity','keyref:c','legacy-boot-c','[]','{}',now()),('legacy-worker-d','unique-host-d','BUILD','linux-amd64','duplicate-cert-identity','keyref:d','legacy-boot-d','[]','{}',now())`);
    const rejectedDuplicateCertificate = dockerSpawnSync(['exec', '-i', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-v', 'ON_ERROR_STOP=1'], {
      input: await readFile(new URL(`${workerRegistryMigration}/migration.sql`, migrationsRoot), 'utf8'), encoding: 'utf8', timeout: 30000,
    });
    assert.notEqual(rejectedDuplicateCertificate.status, 0, 'worker registry migration rejects duplicate certificate identities');
    assert.match(rejectedDuplicateCertificate.stderr, /duplicate worker certificateIdentity/);
    docker('exec', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-v', 'ON_ERROR_STOP=1', '-c', `DELETE FROM worker_registrations WHERE "workerId" IN ('legacy-worker-c','legacy-worker-d')`);
    await apply('judge_legacy_fixture', workerRegistryMigration);
    await apply('judge_legacy_fixture', buildClaimMigration);

    // Advance through migration 14, persist a cryptographically valid historical JHLP/1 row,
    // then apply migration 15 and compare the immutable historical bytes/metadata.
    const jhlp2Migration = migrations.at(-1);
    for (const migration of remainingMigrations.slice(0, -1)) await apply('judge_legacy_fixture', migration);
    const legacyGrantIds = {
      execution: 'a1000000-0000-4000-8000-000000000001', job: 'a2000000-0000-4000-8000-000000000001',
      attempt: 'a3000000-0000-4000-8000-000000000001', grant: 'a4000000-0000-4000-8000-000000000001',
      workspace: 'a5000000-0000-4000-8000-000000000001',
    };
    const legacyHostId = 'legacy-jhlp-host';
    const legacyWorkerId = 'legacy-jhlp-worker';
    const legacyKeyPair = generateKeyPairSync('ed25519');
    const legacyKeyId = 'historical-v1-test';
    const legacyPermitSettings = { activeSigningKeyId: legacyKeyId, privateSigningKey: legacyKeyPair.privateKey,
      verificationKeyRing: new Map([[legacyKeyId, legacyKeyPair.publicKey]]), formatVersion: 1, maxPermitLifetimeSeconds: 10_000_000_000n };
    const legacyPermit = signLaunchPermit({ grantId: legacyGrantIds.grant, hostId: legacyHostId, workerId: legacyWorkerId,
      workerBootId: 'legacy-jhlp-boot', executionId: legacyGrantIds.execution, buildJobId: legacyGrantIds.job,
      buildAttemptId: legacyGrantIds.attempt, generation: '1', workspaceId: legacyGrantIds.workspace,
      policyDigest: 'ab'.repeat(32), expiresAtUnixSeconds: '2000000123' }, legacyPermitSettings, { nowUnixSeconds: 1_900_000_000n });
    const legacySql = `
      INSERT INTO interactive_executions (id,"userId","problemId",type,status,"sourceCode","sourceDigest",language,limits,"targetProfile","policyVersion","idempotencyScope","idempotencyKey","requestDigest","interactiveRequired","checkerRequired","deadlineAt")
        VALUES ('${legacyGrantIds.execution}','${ids.user}','${ids.problem}','PLAYGROUND','BUILDING','print(1)',decode(repeat('11',32),'hex'),'python','{"timeLimitMs":1000}','legacy-profile','legacy-v1','legacy-jhlp','legacy-jhlp-key',decode(repeat('22',32),'hex'),true,false,now()+interval '1 hour');
      INSERT INTO build_jobs (id,"executionId",status,profile,"retryPolicy","deadlineAt","currentGeneration")
        VALUES ('${legacyGrantIds.job}','${legacyGrantIds.execution}','RUNNING','legacy-profile','{}',now()+interval '1 hour',1);
      INSERT INTO build_attempts (id,"buildJobId",generation,"workerId","workerBootId","runtimeIdentity","claimRequestId","claimDigest","claimIdempotencyDigest","leaseId","leaseTokenDigest","leaseTokenKeyVersion","leaseUntil","launchGrantedAt","settlementStatus")
        VALUES ('${legacyGrantIds.attempt}','${legacyGrantIds.job}',1,'${legacyWorkerId}','legacy-jhlp-boot','build:${legacyGrantIds.attempt}:1','legacy-jhlp-claim',decode(repeat('55',32),'hex'),decode(repeat('66',32),'hex'),'legacy-jhlp-lease',decode(repeat('33',32),'hex'),'legacy-v1',now()+interval '30 minutes',now(),'PENDING');
      UPDATE build_jobs SET "currentAttemptId"='${legacyGrantIds.attempt}' WHERE id='${legacyGrantIds.job}';
      INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","bootId",capabilities,"resourceCapacity","updatedAt")
        VALUES ('${legacyWorkerId}','${legacyHostId}','BUILD','legacy-profile','spiffe://legacy/worker/build','keyref:legacy','legacy-jhlp-boot','[]','{}',now());
      INSERT INTO host_launch_grants (id,"executionId","buildJobId","buildAttemptId",generation,"hostId","workerId","workerBootId","workspaceId","leaseId","leaseTokenDigest","leaseTokenKeyVersion","policyDigest","signingKeyId","permitPayload","permitSignature","permitDigest","issuanceRequestId","issuanceRequestDigest","expiresAt","updatedAt")
        VALUES ('${legacyGrantIds.grant}','${legacyGrantIds.execution}','${legacyGrantIds.job}','${legacyGrantIds.attempt}',1,'${legacyHostId}','${legacyWorkerId}','legacy-jhlp-boot','${legacyGrantIds.workspace}','legacy-jhlp-lease',decode(repeat('33',32),'hex'),'legacy-v1',decode('${'ab'.repeat(32)}','hex'),'${legacyKeyId}',decode('${legacyPermit.canonicalBytes.toString('hex')}','hex'),decode('${Buffer.from(legacyPermit.permit.signature,'base64url').toString('hex')}','hex'),decode('${legacyPermit.permitDigest.toString('hex')}','hex'),'legacy-jhlp-issue',decode(repeat('44',32),'hex'),to_timestamp(2000000123),now());
    `;
    const legacySeedResult = dockerSpawnSync(['exec', '-i', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-v', 'ON_ERROR_STOP=1'], {
      input: legacySql, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(legacySeedResult.status, 0, `valid historical JHLP/1 seed: ${legacySeedResult.stderr || legacySeedResult.stdout}`);
    const historicalBefore = docker('exec', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-At', '-F', '|', '-c',
      `SELECT "permitPayload"::text,"permitSignature"::text,"permitDigest"::text,"signingKeyId","expiresAt"::text FROM host_launch_grants WHERE id='${legacyGrantIds.grant}'`).trim();
    assert.match(historicalBefore, /^\\x/);
    await apply('judge_legacy_fixture', jhlp2Migration);
    const historicalAfter = docker('exec', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-At', '-F', '|', '-c',
      `SELECT "permitPayload"::text,"permitSignature"::text,"permitDigest"::text,"signingKeyId","expiresAt"::text FROM host_launch_grants WHERE id='${legacyGrantIds.grant}'`).trim();
    assert.equal(historicalAfter, historicalBefore, 'migration 15 preserves all historical JHLP/1 permit bytes and metadata');
    const persistedLegacyPermit = docker('exec', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-At', '-F', '|', '-c',
      `SELECT encode("permitPayload",'hex'),encode("permitSignature",'hex'),encode("permitDigest",'hex') FROM host_launch_grants WHERE id='${legacyGrantIds.grant}'`).trim().split('|');
    assert.equal(persistedLegacyPermit[0], legacyPermit.canonicalBytes.toString('hex'));
    assert.equal(persistedLegacyPermit[2], legacyPermit.permitDigest.toString('hex'));
    verifyLaunchPermit({ ...legacyPermit.permit, signature: Buffer.from(persistedLegacyPermit[1], 'hex').toString('base64url') }, legacyPermitSettings,
      { nowUnixSeconds: 1_900_000_000n });
    const legacyV1Shape = docker('exec', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-At', '-F', '|', '-c',
      `SELECT "permitFormatVersion"::text, "agentInstanceId" IS NULL, "hostBootId" IS NULL, "fencingEpoch" IS NULL, "workspaceAuthorizationId" IS NULL, "consumeReceiptId" IS NULL FROM host_launch_grants WHERE id='${legacyGrantIds.grant}'`).trim();
    assert.equal(legacyV1Shape, '1|t|t|t|t|t', 'legacy JHLP/1 row receives v1 metadata only and no JHLP/2 bindings');
    const legacy = docker('exec', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_legacy_fixture', '-At', '-c',
      `SELECT (SELECT count(*) FROM users WHERE id='${ids.user}')||':'||(SELECT count(*) FROM problems WHERE id='${ids.problem}')||':'||(SELECT count(*) FROM testcases WHERE id='${ids.testcase}')||':'||(SELECT count(*) FROM submissions WHERE id='${ids.submission}' AND "executionId" IS NULL)||':'||(SELECT count(*) FROM submission_results WHERE id='${ids.result}')||':'||(SELECT count(*) FROM roadmaps WHERE id='${ids.roadmap}')||':'||(SELECT count(*) FROM roadmap_progress WHERE id='${ids.progress}' AND "attemptCount"=2)||':'||(SELECT count(*) FROM playground_runs WHERE id='${ids.playground}')||':'||(SELECT count(*) FROM outbox_jobs WHERE id='${ids.outbox}')`).trim();
    assert.equal(legacy, '1:1:1:1:1:1:1:1:1', 'legacy fixture rows and values must remain unchanged');

    // Seed the minimum legacy entities in the fresh database for FK-backed invariant tests.
    const freshSeed = dockerSpawnSync(['exec', '-i', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_migrations_test', '-v', 'ON_ERROR_STOP=1'], {
      input: legacyFixtureSql, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(freshSeed.status, 0, `fresh fixture seed: ${freshSeed.stderr}`);
    client = new PrismaClient({
      adapter: new PrismaPg(pool),
      transactionOptions: {
        maxWait: 5000,
        timeout: 30000,
      },
    });
    await client.$connect();
    assert.equal(await client.interactiveExecution.count(), 0, 'generated client can query canonical models');

    await pool.query(`INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt") VALUES ('registry-test-worker','registry-test-host','BUILD','linux-amd64','spiffe://test.local/worker/registry-test-worker/pool/BUILD','keyref:test',repeat('c',64),'["cpp"]','{"maxSlots":2}',now())`);
    const registrationInput = { workerId: 'registry-test-worker', stableHostIdentity: 'registry-test-host', pool: 'BUILD', profile: 'linux-amd64', certificateIdentity: 'spiffe://test.local/worker/registry-test-worker/pool/BUILD', fingerprint: 'c'.repeat(64), capabilities: ['cpp'], capacity: { maxSlots: 2, activeSlots: 0 } };
    const registration1 = await registerProvisionedWorker({ ...registrationInput, bootId: 'boot-a' }, 'backend-a', 60, client);
    assert.equal(registration1.connectionEpoch, 1n, 'first accepted worker connection receives epoch one');
    await assert.rejects(registerProvisionedWorker({ ...registrationInput, bootId: 'boot-b' }, 'backend-b', 60, client), error => error instanceof WorkerRegistryError && error.code === 'OWNER_LEASE');
    const registration2 = await registerProvisionedWorker({ ...registrationInput, bootId: 'boot-a' }, 'backend-a', 60, client);
    assert.equal(registration2.connectionEpoch, 2n, 'same backend reconnect fences the prior stream with a new epoch');
    await assert.rejects(applyWorkerHeartbeat({ connection: registration1, heartbeatSequence: 1n, renewalSequence: 1n, capacity: { maxSlots: 2 }, healthy: true }, 'backend-a', 60, client), error => error instanceof WorkerRegistryError && error.code === 'STALE');
    await applyWorkerHeartbeat({ connection: registration2, heartbeatSequence: 1n, renewalSequence: 1n, capacity: { maxSlots: 2, activeSlots: 1 }, healthy: true }, 'backend-a', 60, client);
    const capacityState = await pool.query(`SELECT "resourceCapacity","observedCapacity","observedHealthy" FROM worker_registrations WHERE "workerId"='registry-test-worker'`);
    assert.deepEqual(capacityState.rows[0], { resourceCapacity: { maxSlots: 2 }, observedCapacity: { maxSlots: 2, activeSlots: 1 }, observedHealthy: true }, 'heartbeat updates observations without changing provisioned capacity');
    await assert.rejects(applyWorkerHeartbeat({ connection: registration2, heartbeatSequence: 2n, renewalSequence: 1n, capacity: { maxSlots: 3 }, healthy: true }, 'backend-a', 60, client), error => error instanceof WorkerRegistryError && error.code === 'INVALID', 'observed capacity cannot exceed the provisioned vector');
    await assert.rejects(applyWorkerHeartbeat({ connection: registration2, heartbeatSequence: 1n, renewalSequence: 2n, capacity: { maxSlots: 2 }, healthy: true }, 'backend-a', 60, client), error => error instanceof WorkerRegistryError && error.code === 'STALE');
    await markWorkerDraining(registration2, 'backend-a', client);
    await markWorkerStreamDisconnected(registration2, 'backend-a', client);
    let workerState = await pool.query(`SELECT "status"::text,"draining","ownerBackendId","connectionEpoch" FROM worker_registrations WHERE "workerId"='registry-test-worker'`);
    assert.deepEqual(workerState.rows[0], { status: 'DRAINING', draining: true, ownerBackendId: 'backend-a', connectionEpoch: '2' }, 'drain and disconnect preserve ownership and do not release reservations');
    await pool.query(`UPDATE worker_registrations SET "ownerLeaseUntil"=now()-interval '1 second' WHERE "workerId"='registry-test-worker'`);
    await assert.rejects(applyWorkerHeartbeat({ connection: registration2, heartbeatSequence: 2n, renewalSequence: 2n, capacity: { maxSlots: 2 }, healthy: true }, 'backend-a', 60, client), error => error instanceof WorkerRegistryError && error.code === 'STALE', 'expired lease cannot be resurrected by a late heartbeat');
    const registration3 = await registerProvisionedWorker({ ...registrationInput, bootId: 'boot-c' }, 'backend-b', 60, client);
    assert.equal(registration3.connectionEpoch, 3n, 'an expired owner lease permits a fenced takeover');
    const concurrentRegistrations = await Promise.all([
      registerProvisionedWorker({ ...registrationInput, bootId: 'boot-d' }, 'backend-b', 60, client),
      registerProvisionedWorker({ ...registrationInput, bootId: 'boot-e' }, 'backend-b', 60, client),
    ]);
    const epochs = concurrentRegistrations.map(row => row.connectionEpoch).sort((left, right) => left < right ? -1 : 1);
    assert.deepEqual(epochs, [4n, 5n], 'concurrent registrations serialize and monotonically advance connectionEpoch');
    const currentWorkerConnection = concurrentRegistrations.find(row => row.connectionEpoch === 5n);
    const staleWorkerConnection = concurrentRegistrations.find(row => row.connectionEpoch === 4n);
    assert.ok(currentWorkerConnection && staleWorkerConnection);
    await assert.rejects(markWorkerDraining(staleWorkerConnection, 'backend-b', client), error => error instanceof WorkerRegistryError && error.code === 'STALE');
    await applyWorkerHeartbeat({ connection: currentWorkerConnection, heartbeatSequence: 1n, renewalSequence: 1n, capacity: { maxSlots: 2, activeSlots: 0 }, healthy: true }, 'backend-b', 60, client);

    certDir = await mkdtemp(path.join(tmpdir(), 'judge-worker-mtls-'));
    const certPaths = Object.fromEntries(['ca.key', 'ca.pem', 'other-ca.key', 'other-ca.pem', 'host-ca.key', 'host-ca.pem', 'host-api-server.key', 'host-api-server.csr', 'host-api-server.pem', 'host-api-server.ext', 'host-agent.key', 'host-agent.csr', 'host-agent.pem', 'host-agent.ext', 'host-wrong.key', 'host-wrong.csr', 'host-wrong.pem', 'host-wrong.ext', 'host-wrong-eku.key', 'host-wrong-eku.csr', 'host-wrong-eku.pem', 'host-wrong-eku.ext', 'host-untrusted.key', 'host-untrusted.csr', 'host-untrusted.pem', 'host-untrusted.ext', 'server.key', 'server.csr', 'server.pem', 'server.ext', 'client.key', 'client.csr', 'client.pem', 'client.ext', 'client-two.key', 'client-two.csr', 'client-two.pem', 'client-two.ext', 'wrong.key', 'wrong.csr', 'wrong.pem', 'wrong.ext', 'wrong-pool.key', 'wrong-pool.csr', 'wrong-pool.pem', 'wrong-pool.ext', 'unknown.key', 'unknown.csr', 'unknown.pem', 'unknown.ext', 'untrusted.key', 'untrusted.csr', 'untrusted.pem', 'untrusted.ext', 'rotated.key', 'rotated.csr', 'rotated.pem', 'rotated.ext', 'expired.key', 'expired.csr', 'expired.pem', 'expired.ext', 'ca.conf', 'ca.index', 'ca.serial'].map(file => [file, path.join(certDir, file)]));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', certPaths['ca.key'], '-out', certPaths['ca.pem'], '-subj', '/CN=Worker Test CA', '-days', '2'], { stdio: 'ignore' });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', certPaths['other-ca.key'], '-out', certPaths['other-ca.pem'], '-subj', '/CN=Untrusted Worker CA', '-days', '2'], { stdio: 'ignore' });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', certPaths['host-ca.key'], '-out', certPaths['host-ca.pem'], '-subj', '/CN=Dedicated Host Agent CA', '-days', '2'], { stdio: 'ignore' });
    const issueCertificate = async (name, san, usage, issuer = 'ca') => {
      execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', certPaths[`${name}.key`], '-out', certPaths[`${name}.csr`], '-subj', `/CN=${name}`], { stdio: 'ignore' });
      await writeFile(certPaths[`${name}.ext`], `subjectAltName=${san}\nextendedKeyUsage=${usage}\n`);
      execFileSync('openssl', ['x509', '-req', '-in', certPaths[`${name}.csr`], '-CA', certPaths[`${issuer}.pem`], '-CAkey', certPaths[`${issuer}.key`], '-CAcreateserial', '-out', certPaths[`${name}.pem`], '-days', '2', '-extfile', certPaths[`${name}.ext`]], { stdio: 'ignore' });
    };
    const issueHostCertificate = async (name, san, usage, issuer = 'host-ca') => {
      execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', certPaths[`${name}.key`], '-out', certPaths[`${name}.csr`], '-subj', `/CN=${name}`], { stdio: 'ignore' });
      await writeFile(certPaths[`${name}.ext`], `subjectAltName=${san}\nextendedKeyUsage=${usage}\n`);
      execFileSync('openssl', ['x509', '-req', '-in', certPaths[`${name}.csr`], '-CA', certPaths[`${issuer}.pem`], '-CAkey', certPaths[`${issuer}.key`], '-CAcreateserial', '-out', certPaths[`${name}.pem`], '-days', '2', '-extfile', certPaths[`${name}.ext`]], { stdio: 'ignore' });
    };
    await issueHostCertificate('host-api-server', 'DNS:localhost,URI:spiffe://host.test/backend/host-agent-api', 'serverAuth');
    await issueHostCertificate('host-agent', 'URI:spiffe://host.test/host-agent/grpc-test-host', 'clientAuth');
    await issueHostCertificate('host-wrong', 'URI:spiffe://host.test/host-agent/other-host', 'clientAuth');
    await issueHostCertificate('host-wrong-eku', 'URI:spiffe://host.test/host-agent/grpc-test-host', 'serverAuth');
    await issueHostCertificate('host-untrusted', 'URI:spiffe://host.test/host-agent/grpc-test-host', 'clientAuth', 'other-ca');
    await issueCertificate('server', 'DNS:localhost', 'serverAuth');
    const workerUri = 'spiffe://test.local/worker/grpc-test-worker/pool/BUILD';
    await issueCertificate('client', `URI:${workerUri}`, 'clientAuth');
    const secondWorkerUri = 'spiffe://test.local/worker/grpc-test-worker-2/pool/BUILD';
    await issueCertificate('client-two', `URI:${secondWorkerUri}`, 'clientAuth');
    await issueCertificate('wrong', 'URI:spiffe://test.local/worker/other-worker/pool/BUILD', 'clientAuth');
    await issueCertificate('wrong-pool', 'URI:spiffe://test.local/worker/grpc-test-worker/pool/CHECKER', 'clientAuth');
    await issueCertificate('unknown', 'URI:spiffe://test.local/worker/not-provisioned/pool/BUILD', 'clientAuth');
    await issueCertificate('untrusted', `URI:${workerUri}`, 'clientAuth', 'other-ca');
    await issueCertificate('rotated', `URI:${workerUri}`, 'clientAuth');
    execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', certPaths['expired.key'], '-out', certPaths['expired.csr'], '-subj', '/CN=expired'], { stdio: 'ignore' });
    await writeFile(certPaths['expired.ext'], `subjectAltName=URI:${workerUri}\nextendedKeyUsage=clientAuth\n`);
    await writeFile(certPaths['ca.index'], '');
    await writeFile(certPaths['ca.serial'], '1000\n');
    await writeFile(certPaths['ca.conf'], `[ ca ]\ndefault_ca=ca_default\n[ ca_default ]\ndir=${certDir}\ndatabase=$dir/ca.index\nnew_certs_dir=$dir/newcerts\ncertificate=$dir/ca.pem\nprivate_key=$dir/ca.key\nserial=$dir/ca.serial\ndefault_md=sha256\npolicy=policy_any\nx509_extensions=client_ext\n[ policy_any ]\ncommonName=supplied\n[ client_ext ]\nsubjectAltName=URI:${workerUri}\nextendedKeyUsage=clientAuth\n`);
    await (await import('node:fs/promises')).mkdir(path.join(certDir, 'newcerts'));
    execFileSync('openssl', ['ca', '-batch', '-config', certPaths['ca.conf'], '-in', certPaths['expired.csr'], '-out', certPaths['expired.pem'], '-startdate', '20261208000000Z', '-enddate', '20261209000000Z', '-notext'], { stdio: 'ignore' });
    const expiredCertificate = new X509Certificate(await readFile(certPaths['expired.pem']));
    assert.throws(() => authenticatedCertificate({ getAuthContext: () => ({ sslPeerCertificate: { raw: expiredCertificate.raw } }) }), /not currently valid/);
    const caPem = await readFile(certPaths['ca.pem']);
    const clientCert = await readFile(certPaths['client.pem']);
    const clientKey = await readFile(certPaths['client.key']);
    const serverCert = await readFile(certPaths['server.pem']);
    const serverKey = await readFile(certPaths['server.key']);
    await pool.query(`INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt") VALUES ('grpc-test-worker','grpc-test-host','BUILD','linux-amd64-cpp-gcc14','${workerUri}','keyref:grpc-test','${createHash('sha256').update(new X509Certificate(clientCert).raw).digest('hex')}','["cpp.gcc14"]','{"maxSlots":1}',now())`);
    const secondWorkerCert = await readFile(certPaths['client-two.pem']);
    const secondWorkerKey = await readFile(certPaths['client-two.key']);
    await pool.query(`INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt") VALUES ('grpc-test-worker-2','grpc-test-host-2','BUILD','linux-amd64-cpp-gcc14','${secondWorkerUri}','keyref:grpc-test-2','${createHash('sha256').update(new X509Certificate(secondWorkerCert).raw).digest('hex')}','["cpp.gcc14"]','{"maxSlots":1}',now())`);
    const protoDefinition = protoLoader.loadSync(path.resolve(process.cwd(), '../proto/judge/worker/v1/worker.proto'), { longs: String, enums: String, defaults: true, oneofs: true });
    const loadedProto = grpc.loadPackageDefinition(protoDefinition);
    const gateway = loadedProto.judge.worker.v1.WorkerGateway;
    grpcServer = new grpc.Server({ 'grpc.max_receive_message_length': 1 << 20, 'grpc.max_send_message_length': 1 << 20 });
    const buildTokenKey = 'test-build-token-key-material-at-least-32-bytes';
    grpcServer.addService(gateway.service, workerGatewayHandlers(
      { trustDomain: 'test.local', backendInstanceId: 'backend-grpc-test', leaseSeconds: 60, db: client },
      { enabled: true, tokenHmacKey: buildTokenKey, tokenKeyVersion: 'test-v1', leaseSeconds: 120, maxSourceBytes: 65536, db: client },
    ));
    const grpcPort = await new Promise((resolve, reject) => grpcServer.bindAsync('127.0.0.1:0', ServerCredentials.createSsl(caPem, [{ cert_chain: serverCert, private_key: serverKey }], true), (error, boundPort) => error ? reject(error) : resolve(boundPort)));
    const grpcTarget = `localhost:${grpcPort}`;
    grpcClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, clientKey, clientCert));
    const registrationStream = grpcClient.control();
    const nextFrame = stream => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('worker control frame timeout')), 5000);
      stream.once('data', frame => { clearTimeout(timeout); resolve(frame); });
      stream.once('error', error => { clearTimeout(timeout); reject(error); });
    });
    const registeredFrame = nextFrame(registrationStream);
    registrationStream.write({ protocolMajor: 1, eventId: 'grpc-register-1', register: {
      workerId: 'grpc-test-worker', bootId: 'grpc-boot-1', pool: 'BUILD', stableHostIdentity: 'grpc-test-host', profile: 'linux-amd64-cpp-gcc14',
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp.gcc14'], capacity: { maxSlots: 1, activeSlots: 0 }, requestId: 'grpc-register-1',
    } });
    const registerAck = await registeredFrame;
    assert.equal(registerAck.registered.connection.workerId, 'grpc-test-worker', 'mTLS worker receives RegisterAck');
    assert.equal(registerAck.registered.connection.connectionEpoch, '1', 'gRPC registration commits epoch before acknowledgement');
    const heartbeatAckPromise = nextFrame(registrationStream);
    registrationStream.write({ protocolMajor: 1, eventId: 'grpc-heartbeat-1', heartbeat: {
      connection: registerAck.registered.connection, heartbeatSequence: '1', renewalSequence: '1',
      capacity: { maxSlots: 1, activeSlots: 0 }, healthy: true, requestId: 'grpc-heartbeat-1',
    } });
    const heartbeatAck = await heartbeatAckPromise;
    assert.equal(heartbeatAck.heartbeatAck.acceptedHeartbeatSequence, '1', 'authenticated heartbeat updates durable sequence');

    const unary = (target, method, request) => new Promise((resolve, reject) => {
      target[method](request, (error, response) => error ? reject(error) : resolve(response));
    });
    const buildProfile = 'linux-amd64-cpp-gcc14';
    async function createBuildFixture(sourceCode, suffix, { corruptDigest = false, deadlineOffsetMs = 10 * 60_000 } = {}) {
      const executionId = randomUUID();
      const buildJobId = randomUUID();
      const attemptId = randomUUID();
      const artifactId = randomUUID();
      const deadlineAt = new Date(Date.now() + deadlineOffsetMs);
      const sourceDigest = createHash('sha256').update(sourceCode, 'utf8').digest();
      await client.interactiveExecution.create({ data: {
        id: executionId, userId: ids.user, problemId: ids.problem, type: 'PLAYGROUND', status: 'BUILDING',
        sourceCode, sourceDigest: corruptDigest ? Buffer.alloc(32, 0x7a) : sourceDigest, language: 'cpp', limits: { timeLimitMs: 1000, memoryLimitMiB: 256, outputLimitBytes: 65536 },
        targetProfile: buildProfile, policyVersion: 'build-claim-test-v1', idempotencyScope: 'build-claim-test',
        idempotencyKey: `claim-${suffix}-${randomUUID()}`, requestDigest: createHash('sha256').update(`receipt-${suffix}`).digest(),
        interactiveRequired: true, checkerRequired: false, deadlineAt,
      } });
      await client.buildJob.create({ data: {
        id: buildJobId, executionId, status: 'QUEUED', profile: buildProfile,
        retryBudget: 1, retryPolicy: { maxAttempts: 2, policyVersion: 'build-claim-test-v1', requiredCapabilities: [] }, deadlineAt,
      } });
      await client.buildAttempt.create({ data: { id: attemptId, buildJobId, generation: 1n, settlementStatus: 'PENDING' } });
      await client.buildJob.update({ where: { id: buildJobId }, data: { currentAttemptId: attemptId, currentGeneration: 1n } });
      await client.executionArtifact.create({ data: {
        id: artifactId, executionId, buildAttemptId: attemptId, version: 1,
        objectKey: `artifacts/${executionId}/${attemptId}/payload`, manifestKey: `artifacts/${executionId}/${attemptId}/manifest`,
        language: 'cpp', platform: 'linux/amd64', abiProfile: 'gcc-14-linux-amd64',
        toolchainDigest: `sha256:${'a'.repeat(64)}`, runtimeDigest: `sha256:${'a'.repeat(64)}`,
      } });
      return { executionId, buildJobId, attemptId, artifactId, sourceCode, sourceDigest, deadlineAt };
    }
    async function settleAndReleaseUnlaunchedBuild(fixture, suffix) {
      await withExecutionTransaction(client, tx => closeParentGate(tx, {
        executionId: fixture.executionId, cancellationId: `${suffix}-stop`, requestedCause: 'USER_STOP', eventId: `${suffix}-stop-event`,
      }));
      await pool.query(`UPDATE build_attempts SET "fencedAt"=clock_timestamp() WHERE id='${fixture.attemptId}'`);
      const evidenceId = `${suffix}-settled-${fixture.attemptId}`;
      await client.runtimeSettlementEvidence.create({ data: {
        evidenceId, executionId: fixture.executionId, generation: 1n, buildAttemptId: fixture.attemptId,
        runtimeIdentity: `build:${fixture.attemptId}:1`, fencingVerified: true, terminationVerified: true,
        resourceCleanupVerified: true, evidenceDigest: Buffer.alloc(32, 0x62), settlement: 'SETTLED',
      } });
      await withExecutionTransaction(client, tx => settleAttemptFromEvidence(tx, { kind: 'BUILD', attemptId: fixture.attemptId, evidenceId }));
      const reservationId = (await client.buildAttempt.findUnique({ where: { id: fixture.attemptId }, select: { currentReservationId: true } })).currentReservationId;
      assert.ok(reservationId, 'settled Build attempt retains its durable reservation reference');
      await withExecutionTransaction(client, tx => releaseReservationAfterSettlement(tx, reservationId, evidenceId));
    }

    // Host Agent registration is independent of WorkerRegistration and all state is PostgreSQL-authoritative.
    const hostId = 'grpc-test-host';
    const hostAgentIdentity = `spiffe://host.test/host-agent/${hostId}`;
    const hostAgentCertificate = new X509Certificate(await readFile(certPaths['host-agent.pem']));
    const hostCertificateFingerprint = createHash('sha256').update(hostAgentCertificate.raw).digest('hex');
    const resourcePolicyDigest = Buffer.alloc(32, 0xab);
    await pool.query(`INSERT INTO host_agent_registrations ("stableHostIdentity",status,"resourcePolicyId","resourcePolicyDigest","createdAt","updatedAt") VALUES ($1,'PROVISIONED','build-policy-v1',$2,now(),now())`, [hostId, resourcePolicyDigest]);
    await pool.query(`INSERT INTO host_agent_certificates (id,"hostId","certificateIdentity",fingerprint,status,"notBefore","notAfter","createdAt") VALUES ($1::uuid,$2,$3,$4,'ACTIVE',now()-interval '1 hour',now()+interval '1 day',now())`, [randomUUID(), hostId, hostAgentIdentity, hostCertificateFingerprint]);
    const hostPrincipal = { hostId, certificateIdentity: hostAgentIdentity, certificateFingerprint: hostCertificateFingerprint };
    const hostAgentSettings = { db: client, leaseSeconds: 30, authorizationSeconds: 10, workerTrustDomain: 'test.local', backendInstanceId: 'backend-test', buildLeaseHmacKey: buildTokenKey, buildLeaseHmacKeyVersion: 'test-v1' };
    const permitKeyPair = generateKeyPairSync('ed25519');
    const permitV2 = { activeSigningKeyId: 'integration-v2', privateSigningKey: permitKeyPair.privateKey,
      verificationKeyRing: new Map([['integration-v2', permitKeyPair.publicKey]]), maxPermitLifetimeSeconds: 600n };
    const grantSettings = { db: client, buildLeaseHmacKey: buildTokenKey, buildLeaseHmacKeyVersion: 'test-v1', grantTtlSeconds: 600, permitV2 };
    hostAgentServer = await createHostAgentPrivateServer({ ...hostAgentSettings, grantSettings, host: '127.0.0.1', port: 0, hostTrustDomain: 'host.test', caFile: certPaths['host-ca.pem'], certFile: certPaths['host-api-server.pem'], keyFile: certPaths['host-api-server.key'] });
    const hostApiPort = await new Promise((resolve, reject) => {
      hostAgentServer.once('error', reject);
      hostAgentServer.listen(0, '127.0.0.1', () => { hostAgentServer.removeListener('error', reject); resolve(hostAgentServer.address().port); });
    });
    const hostApiPost = async (certName, endpoint, body) => {
      const [ca, cert, key] = await Promise.all([readFile(certPaths['host-ca.pem']), readFile(certPaths[`${certName}.pem`]), readFile(certPaths[`${certName}.key`])]);
      return new Promise((resolve, reject) => {
      const request = https.request({ hostname: '127.0.0.1', port: hostApiPort, servername: 'localhost', path: endpoint, method: 'POST', ca, cert, key, rejectUnauthorized: true, headers: { 'content-type': 'application/json' } }, response => {
        let data = ''; response.setEncoding('utf8'); response.on('data', chunk => { data += chunk; }); response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
      });
      request.once('error', reject); request.end(JSON.stringify(body));
      });
    };
    const hostApiPostRaw = async (certName, endpoint, rawBody) => {
      const [ca, cert, key] = await Promise.all([readFile(certPaths['host-ca.pem']), readFile(certPaths[`${certName}.pem`]), readFile(certPaths[`${certName}.key`])]);
      return new Promise((resolve, reject) => {
        const request = https.request({ hostname: '127.0.0.1', port: hostApiPort, servername: 'localhost', path: endpoint, method: 'POST', ca, cert, key, rejectUnauthorized: true, headers: { 'content-type': 'application/json' } }, response => {
          const chunks = []; response.on('data', chunk => chunks.push(Buffer.from(chunk))); response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        request.once('error', reject); request.end(rawBody);
      });
    };
    const hostBoot1 = randomUUID();
    const hostInstance1 = randomUUID();
    const registeredHost = await registerHostAgent(hostPrincipal, { requestId: 'host-register-1', agentInstanceId: hostInstance1, hostBootId: hostBoot1 }, hostAgentSettings);
    assert.equal(registeredHost.state, 'REGISTERED', 'registration does not activate or grant workspace authority');
    assert.deepEqual(await registerHostAgent(hostPrincipal, { requestId: 'host-register-1', agentInstanceId: hostInstance1, hostBootId: hostBoot1 }, hostAgentSettings), registeredHost, 'identical registration retry is idempotent');
    await assert.rejects(registerHostAgent(hostPrincipal, { requestId: 'host-register-1', agentInstanceId: randomUUID(), hostBootId: hostBoot1 }, hostAgentSettings), error => error instanceof HostAgentError && error.code === 'IDEMPOTENCY_CONFLICT');
    await assert.rejects(registerHostAgent({ ...hostPrincipal, certificateIdentity: 'spiffe://wrong/host-agent/grpc-test-host' }, { requestId: 'host-register-san-invalid', agentInstanceId: randomUUID(), hostBootId: hostBoot1 }, hostAgentSettings), error => error instanceof HostAgentError && error.code === 'HOST_CERTIFICATE_NOT_AUTHORIZED');
    const firstActivation = { requestId: 'host-activate-1', agentInstanceId: hostInstance1, hostBootId: hostBoot1, expectedFencingEpoch: '0', reconciliationReady: true };
    const activeHost1 = await activateHostAgent(hostPrincipal, firstActivation, hostAgentSettings);
    assert.deepEqual(activeHost1, { agentInstanceId: hostInstance1, hostBootId: hostBoot1, fencingEpoch: '1', state: 'ACTIVE' }, 'activation advances the monotonic epoch once');
    assert.deepEqual(await activateHostAgent(hostPrincipal, firstActivation, hostAgentSettings), activeHost1, 'activation retry returns the original epoch');
    await assert.rejects(activateHostAgent(hostPrincipal, { ...firstActivation, requestId: 'host-activate-wrong-epoch', expectedFencingEpoch: '0' }, hostAgentSettings), error => error instanceof HostAgentError && error.code === 'FENCING_EPOCH_MISMATCH');
    const revocationHeartbeatRequest = {
      agentInstanceId: hostInstance1,
      hostBootId: hostBoot1,
      fencingEpoch: '1',
      sequence: '1',
    };

    const snapshotHostHeartbeatState = async () => (
      await pool.query(`
        SELECT to_jsonb(h) AS host, to_jsonb(i) AS incarnation
        FROM host_agent_registrations h
        JOIN host_agent_incarnations i
          ON i."hostId" = h."stableHostIdentity"
          AND i."agentInstanceId" = h."activeAgentInstanceId"
        WHERE h."stableHostIdentity" = $1
          AND i."agentInstanceId" = $2::uuid
      `, [hostId, hostInstance1])
    ).rows;

    const heartbeatBeforeRevocation = await snapshotHostHeartbeatState();
    assert.equal(heartbeatBeforeRevocation.length, 1);

    const revokedCertificate = await pool.query(`
      UPDATE host_agent_certificates
      SET status='REVOKED', "revokedAt"=now()
      WHERE fingerprint=$1
    `, [hostCertificateFingerprint]);

    assert.equal(revokedCertificate.rowCount, 1);

    await assert.rejects(
      heartbeatHostAgent(hostPrincipal, revocationHeartbeatRequest, hostAgentSettings),
      error => error instanceof HostAgentError &&
        error.code === 'HOST_CERTIFICATE_NOT_AUTHORIZED'
    );

    assert.deepEqual(
      await snapshotHostHeartbeatState(),
      heartbeatBeforeRevocation,
      'revoked certificate must not mutate heartbeat or lease state'
    );

    await pool.query(`UPDATE host_agent_certificates SET status='ROTATING', "revokedAt"=NULL, "overlapUntil"=now()+interval '5 minutes' WHERE fingerprint=$1`, [hostCertificateFingerprint]);

    await heartbeatHostAgent(
      hostPrincipal, revocationHeartbeatRequest, hostAgentSettings
    );

    const heartbeatBeforeReplay = await snapshotHostHeartbeatState();

    await pool.query(`UPDATE host_agent_certificates SET status='REVOKED', "revokedAt"=now(), "overlapUntil"=NULL WHERE fingerprint=$1`, [hostCertificateFingerprint]);

    await assert.rejects(
      heartbeatHostAgent(hostPrincipal, revocationHeartbeatRequest, hostAgentSettings),
      error => error instanceof HostAgentError &&
        error.code === 'HOST_CERTIFICATE_NOT_AUTHORIZED',
      'revoked certificate must not authorize heartbeat replay'
    );

    assert.deepEqual(
      await snapshotHostHeartbeatState(),
      heartbeatBeforeReplay,
      'revoked heartbeat replay must not mutate authoritative state'
    );

    await pool.query(`UPDATE host_agent_certificates SET status='ACTIVE', "revokedAt"=NULL, "overlapUntil"=NULL WHERE fingerprint=$1`, [hostCertificateFingerprint]);

    const hostAuthFixture = await createBuildFixture('int main(){return 0;}\n', 'host-workspace-auth');
    const hostClaim = await unary(grpcClient, 'claimBuildAttempt', {
      connection: registerAck.registered.connection,
      attempt: { executionId: hostAuthFixture.executionId, buildJobId: hostAuthFixture.buildJobId, attemptId: hostAuthFixture.attemptId, fencingGeneration: '1' },
      requestId: 'host-auth-claim', idempotencyKey: 'host-auth-claim', targetProfile: buildProfile,
    });
    assert.equal(hostClaim.disposition, 'CLAIMED');
    const authBody = {
      requestId: 'host-workspace-authorize-1', agentInstanceId: hostInstance1, hostBootId: hostBoot1, fencingEpoch: '1',
      executionId: hostAuthFixture.executionId, buildJobId: hostAuthFixture.buildJobId, buildAttemptId: hostAuthFixture.attemptId,
      generation: '1', workerId: 'grpc-test-worker', workerBootId: 'grpc-boot-1', leaseId: hostClaim.leaseId,
      leaseToken: hostClaim.leaseToken, resourcePolicyId: 'build-policy-v1', policyDigest: resourcePolicyDigest.toString('hex'),
    };
    const authorizedWorkspace = await authorizeWorkspace(hostPrincipal, authBody, hostAgentSettings);
    assert.equal(authorizedWorkspace.decision, 'AUTHORIZED');
    assert.ok(authorizedWorkspace.workspaceId, 'Backend assigns and persists workspace identity rather than trusting the request body');
    assert.deepEqual(await authorizeWorkspace(hostPrincipal, authBody, hostAgentSettings), { ...authorizedWorkspace, replayed: true }, 'same request ID and digest returns the original authorization');
    await assert.rejects(authorizeWorkspace(hostPrincipal, { ...authBody, workerBootId: 'different-boot' }, hostAgentSettings), error => error instanceof HostAgentError && error.code === 'IDEMPOTENCY_CONFLICT');
    const duplicateAuthorizationRequest = {
      ...authBody,
      requestId: 'host-workspace-authorize-2',
    };

    const duplicateAuthorization = await authorizeWorkspace(
      hostPrincipal,
      duplicateAuthorizationRequest,
      hostAgentSettings
    );

    assert.equal(duplicateAuthorization.decision, 'DENIED');
    assert.equal(
      duplicateAuthorization.decisionCode,
      'ATTEMPT_ALREADY_AUTHORIZED'
    );
    assert.equal(duplicateAuthorization.usable, false);
    assert.equal(duplicateAuthorization.workspaceId, null);
    assert.equal(duplicateAuthorization.expiresAt, null);
    assert.equal(duplicateAuthorization.replayed, false);
    assert.equal(
      duplicateAuthorization.currentUsabilityCode,
      'ATTEMPT_ALREADY_AUTHORIZED'
    );

    const readAuthorizationReceipts = async () => (
      await pool.query(`
        SELECT id::text AS id,
               "requestId",
               decision::text AS decision,
               "decisionCode",
               "workspaceId"::text AS "workspaceId",
               "authorizedAt",
               "expiresAt"
        FROM host_workspace_authorizations
        WHERE "buildAttemptId" = $1::uuid
          AND generation = $2::bigint
        ORDER BY "requestId"
      `, [hostAuthFixture.attemptId, authBody.generation])
    ).rows;

    const authorizationReceipts = await readAuthorizationReceipts();

    assert.equal(
      authorizationReceipts.length,
      2,
      'one authorized receipt and one denied receipt must exist'
    );

    const authorizedReceipts = authorizationReceipts.filter(
      row => row.decision === 'AUTHORIZED'
    );

    assert.equal(
      authorizedReceipts.length,
      1,
      'only one authorization per attempt generation is allowed'
    );

    assert.equal(
      authorizedReceipts[0].id,
      authorizedWorkspace.authorizationId
    );

    assert.equal(
      authorizedReceipts[0].workspaceId,
      authorizedWorkspace.workspaceId
    );

    const deniedReceipt = authorizationReceipts.find(
      row => row.id === duplicateAuthorization.authorizationId
    );

    assert.ok(deniedReceipt, 'duplicate denial must be persisted');
    assert.equal(deniedReceipt.decision, 'DENIED');
    assert.equal(
      deniedReceipt.decisionCode,
      'ATTEMPT_ALREADY_AUTHORIZED'
    );
    assert.equal(deniedReceipt.authorizedAt, null);
    assert.equal(deniedReceipt.expiresAt, null);

    const replayedDenial = await authorizeWorkspace(
      hostPrincipal,
      duplicateAuthorizationRequest,
      hostAgentSettings
    );

    assert.deepEqual(
      replayedDenial,
      { ...duplicateAuthorization, replayed: true },
      'identical denied request must replay its durable receipt'
    );

    assert.deepEqual(
      await readAuthorizationReceipts(),
      authorizationReceipts,
      'denial replay must not create or mutate authorization receipts'
    );

    // JHLP/2 grant integration: exercise the production transaction services through
    // the dedicated private mTLS listener, then assert durable PostgreSQL state.
    const grantIssuePath = '/internal/host-agent/v1/launch-grants';
    const grantIssueBody = {
      requestId: 'host-grant-issue-integration-1', workspaceAuthorizationId: authorizedWorkspace.authorizationId,
      agentInstanceId: hostInstance1, hostBootId: hostBoot1, fencingEpoch: '1',
      executionId: hostAuthFixture.executionId, buildJobId: hostAuthFixture.buildJobId,
      buildAttemptId: hostAuthFixture.attemptId, generation: '1', workerId: 'grpc-test-worker',
      workerBootId: 'grpc-boot-1', leaseId: hostClaim.leaseId, leaseToken: hostClaim.leaseToken,
    };
    const grantCount = async () => Number((await pool.query(
      'SELECT count(*)::int AS count FROM host_launch_grants WHERE "buildAttemptId"=$1::uuid AND generation=1',
      [hostAuthFixture.attemptId],
    )).rows[0].count);
    async function prepareJhlp2Fixture(suffix, host = { agentInstanceId: hostInstance1, hostBootId: hostBoot1, fencingEpoch: '1' }) {
      const heartbeatState = (await pool.query('SELECT "heartbeatSequence"::text AS sequence FROM host_agent_registrations WHERE "stableHostIdentity"=$1 AND "activeAgentInstanceId"=$2::uuid AND "fencingEpoch"=$3::bigint',
        [hostId, host.agentInstanceId, host.fencingEpoch])).rows[0];
      assert.ok(heartbeatState, 'race fixture must use the currently active Host Agent incarnation');
      await heartbeatHostAgent(hostPrincipal, { ...host, sequence: (BigInt(heartbeatState.sequence) + 1n).toString() }, hostAgentSettings);
      const fixture = await createBuildFixture(`int main(){return ${suffix.length};}\n`, `jhlp2-${suffix}`);
      const claim = await unary(grpcClient, 'claimBuildAttempt', {
        connection: registerAck.registered.connection,
        attempt: { executionId: fixture.executionId, buildJobId: fixture.buildJobId, attemptId: fixture.attemptId, fencingGeneration: '1' },
        requestId: `jhlp2-${suffix}-claim`, idempotencyKey: `jhlp2-${suffix}-claim`, targetProfile: buildProfile,
      });
      assert.equal(claim.disposition, 'CLAIMED');
      const common = { agentInstanceId: host.agentInstanceId, hostBootId: host.hostBootId, fencingEpoch: host.fencingEpoch,
        executionId: fixture.executionId, buildJobId: fixture.buildJobId, buildAttemptId: fixture.attemptId, generation: '1',
        workerId: 'grpc-test-worker', workerBootId: 'grpc-boot-1', leaseId: claim.leaseId, leaseToken: claim.leaseToken };
      const authorizationResponse = await hostApiPost('host-agent', '/internal/host-agent/v1/workspaces/authorize', {
        ...common, requestId: `jhlp2-${suffix}-authorization`, resourcePolicyId: 'build-policy-v1', policyDigest: resourcePolicyDigest.toString('hex'),
      });
      assert.equal(authorizationResponse.status, 200, 'race fixture receives valid workspace authorization');
      assert.equal(authorizationResponse.body.data.decision, 'AUTHORIZED');
      const authorization = authorizationResponse.body.data;
      return { fixture, claim, authorization, host,
        issueBody: { ...common, requestId: `jhlp2-${suffix}-issue`, workspaceAuthorizationId: authorization.authorizationId },
        consumeBodyBase: { agentInstanceId: host.agentInstanceId,
          hostBootId: host.hostBootId, fencingEpoch: host.fencingEpoch,
          workspaceAuthorizationId: authorization.authorizationId,
          executionId: fixture.executionId, buildJobId: fixture.buildJobId, buildAttemptId: fixture.attemptId,
          generation: '1', workspaceId: authorization.workspaceId } };
    }
    async function createJhlp2Fixture(suffix, host = { agentInstanceId: hostInstance1, hostBootId: hostBoot1, fencingEpoch: '1' }) {
      const prepared = await prepareJhlp2Fixture(suffix, host);
      const issueResponse = await hostApiPost('host-agent', grantIssuePath, {
        ...prepared.issueBody,
      });
      assert.equal(issueResponse.status, 200, 'race fixture receives a valid JHLP/2 grant');
      return { ...prepared, issued: issueResponse.body.data,
        consumeBody: { ...prepared.consumeBodyBase, requestId: `jhlp2-${suffix}-consume`, permitDigestHex: issueResponse.body.data.permit.digestHex } };
    }
    async function waitForBlockedQuery(pattern, expectedCount, label) {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const result = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database()
          AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query ILIKE $1`, [pattern]);
        if (result.rows[0].count >= expectedCount) return;
        await delay(20);
      }
      assert.fail(`timed out waiting for ${label} lock barrier`);
    }

    const insertFailureTrigger = `jhlp2_reject_issue_${randomUUID().replaceAll('-', '')}`;
    const insertFailureFunction = `${insertFailureTrigger}_fn`;
    await pool.query(`CREATE FUNCTION ${insertFailureFunction}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."issuanceRequestId"='host-grant-injected-rollback' THEN RAISE EXCEPTION 'TEST_INJECTED_ISSUANCE_FAILURE'; END IF; RETURN NEW; END $$`);
    await pool.query(`CREATE TRIGGER ${insertFailureTrigger} BEFORE INSERT ON host_launch_grants FOR EACH ROW EXECUTE FUNCTION ${insertFailureFunction}()`);
    await assert.rejects(issueHostLaunchGrant(hostPrincipal, { ...grantIssueBody, requestId: 'host-grant-injected-rollback' }, grantSettings), /TEST_INJECTED_ISSUANCE_FAILURE/);
    assert.equal(await grantCount(), 0, 'failed issuance transaction persists no grant');
    await pool.query(`DROP TRIGGER ${insertFailureTrigger} ON host_launch_grants`);
    await pool.query(`DROP FUNCTION ${insertFailureFunction}()`);

    await assert.rejects(hostApiPost('host-untrusted', grantIssuePath, grantIssueBody), undefined, 'untrusted CA is rejected during the mTLS handshake');
    const wrongSanIssue = await hostApiPost('host-wrong', grantIssuePath, grantIssueBody);
    assert.notEqual(wrongSanIssue.status, 200, 'incorrect certificate host identity cannot issue a grant');

    const issuanceBarrier = await pool.connect();
    let issuanceRacePromises;
    let issuanceRace;
    try {
      await issuanceBarrier.query('BEGIN');
      await issuanceBarrier.query('SELECT "workerId" FROM worker_registrations WHERE "workerId"=$1 FOR UPDATE', ['grpc-test-worker']);
      issuanceRacePromises = [
        hostApiPost('host-agent', grantIssuePath, grantIssueBody),
        hostApiPost('host-agent', grantIssuePath, grantIssueBody),
      ];
      await waitForBlockedQuery('%worker_registrations%', 2, 'identical issuance requests at WorkerRegistration lock');
      await issuanceBarrier.query('COMMIT');
      issuanceRace = await Promise.all(issuanceRacePromises);
    } finally {
      await issuanceBarrier.query('ROLLBACK').catch(() => {});
      issuanceBarrier.release();
    }
    assert.deepEqual(issuanceRace.map(result => result.status), [200, 200]);
    assert.deepEqual(issuanceRace.map(result => result.body.data.replayed).sort(), [false, true],
      'concurrent identical issuance serializes and returns one durable grant');
    const issued = issuanceRace.find(result => !result.body.data.replayed).body.data;
    const replayedIssue = issuanceRace.find(result => result.body.data.replayed).body.data;
    assert.equal(replayedIssue.grantId, issued.grantId);
    assert.deepEqual(replayedIssue.permit, issued.permit, 'idempotent issuance replays exact canonical bytes/signature');
    verifyLaunchPermitV2(issued.permit, permitV2.verificationKeyRing, BigInt(Math.floor(Date.now() / 1000)), issued.permit.digestHex);

    const persistedGrant = await pool.query(`
      SELECT id::text AS id, "permitFormatVersion", "hostId", "agentInstanceId"::text AS "agentInstanceId",
        "hostBootId"::text AS "hostBootId", "fencingEpoch"::text AS "fencingEpoch", "workspaceAuthorizationId"::text AS "workspaceAuthorizationId",
        "executionId"::text AS "executionId", "buildJobId"::text AS "buildJobId", "buildAttemptId"::text AS "buildAttemptId",
        generation::text AS generation, "workerId", "workerBootId", "workspaceId"::text AS "workspaceId", "leaseId",
        "leaseTokenDigest", "policyDigest", "permitPayload", "permitSignature", "permitDigest", "issuanceRequestId", status::text AS status, "expiresAt"
      FROM host_launch_grants WHERE id=$1::uuid
    `, [issued.grantId]);
    assert.equal(persistedGrant.rowCount, 1);
    const persisted = persistedGrant.rows[0];
    assert.equal(persisted.permitFormatVersion, 2);
    assert.equal(persisted.hostId, hostId);
    assert.equal(persisted.agentInstanceId, hostInstance1);
    assert.equal(persisted.hostBootId, hostBoot1);
    assert.equal(persisted.fencingEpoch, '1');
    assert.equal(persisted.workspaceAuthorizationId, authorizedWorkspace.authorizationId);
    assert.equal(persisted.executionId, hostAuthFixture.executionId);
    assert.equal(persisted.buildJobId, hostAuthFixture.buildJobId);
    assert.equal(persisted.buildAttemptId, hostAuthFixture.attemptId);
    assert.equal(persisted.workspaceId, authorizedWorkspace.workspaceId);
    assert.equal(persisted.workerId, 'grpc-test-worker');
    assert.equal(persisted.workerBootId, 'grpc-boot-1');
    assert.equal(persisted.status, 'ISSUED');
    assert.deepEqual(persisted.permitPayload, canonicalizeLaunchPermitV2(issued.permit.payload));
    assert.equal(persisted.permitDigest.toString('hex'), issued.permit.digestHex);
    assert.equal(persisted.permitSignature.toString('base64url'), issued.permit.signatureBase64url);
    const expiryBound = await pool.query(`
      SELECT g."expiresAt" <= LEAST(e."deadlineAt", j."deadlineAt", a."leaseUntil", w."ownerLeaseUntil", h."leaseUntil", z."expiresAt") AS bounded
      FROM host_launch_grants g JOIN interactive_executions e ON e.id=g."executionId"
      JOIN build_jobs j ON j.id=g."buildJobId" JOIN build_attempts a ON a.id=g."buildAttemptId"
      JOIN worker_registrations w ON w."workerId"=g."workerId"
      JOIN host_agent_registrations h ON h."stableHostIdentity"=g."hostId"
      JOIN host_workspace_authorizations z ON z.id=g."workspaceAuthorizationId" WHERE g.id=$1::uuid
    `, [issued.grantId]);
    assert.equal(expiryBound.rows[0]?.bounded, true, 'permit expiry is bounded by every current authority deadline');
    assert.equal(await grantCount(), 1, 'at most one grant persists for the attempt/generation');

    await assert.rejects(issueHostLaunchGrant(hostPrincipal, { ...grantIssueBody, requestId: 'host-grant-invalid-token', leaseToken: `${hostClaim.leaseToken}x` }, grantSettings),
      error => error instanceof HostAgentError && error.code === 'BUILD_LEASE_INVALID');
    await assert.rejects(issueHostLaunchGrant(hostPrincipal, { ...grantIssueBody, requestId: 'host-grant-competing-id' }, grantSettings),
      error => error instanceof HostAgentError && error.code === 'GRANT_ALREADY_EXISTS');
    await assert.rejects(issueHostLaunchGrant(hostPrincipal, { ...grantIssueBody, leaseToken: `${hostClaim.leaseToken}x` }, grantSettings),
      error => error instanceof HostAgentError && error.code === 'IDEMPOTENCY_CONFLICT');
    assert.equal(await grantCount(), 1, 'invalid and conflicting issuance attempts do not mutate grant state');

    const revokeForGrantCheck = await pool.query(`UPDATE host_agent_certificates SET status='REVOKED', "revokedAt"=now() WHERE fingerprint=$1`, [hostCertificateFingerprint]);
    assert.equal(revokeForGrantCheck.rowCount, 1);
    await assert.rejects(issueHostLaunchGrant(hostPrincipal, { ...grantIssueBody, requestId: 'host-grant-revoked-cert' }, grantSettings),
      error => error instanceof HostAgentError && error.code === 'HOST_CERTIFICATE_REVOKED');
    await pool.query(`UPDATE host_agent_certificates SET status='ACTIVE', "revokedAt"=NULL WHERE fingerprint=$1`, [hostCertificateFingerprint]);
    assert.equal(await grantCount(), 1, 'revoked certificate cannot add grant state');

    const consumePath = id => `/internal/host-agent/v1/launch-grants/${id}/consume`;
    const consumeBody = {
      requestId: 'host-grant-consume-integration-1', agentInstanceId: hostInstance1, hostBootId: hostBoot1,
      fencingEpoch: '1', workspaceAuthorizationId: authorizedWorkspace.authorizationId,
      executionId: hostAuthFixture.executionId, buildJobId: hostAuthFixture.buildJobId,
      buildAttemptId: hostAuthFixture.attemptId, generation: '1', workspaceId: authorizedWorkspace.workspaceId,
      permitDigestHex: issued.permit.digestHex,
    };
    const v1StateBeforeBoundaryCheck = (await pool.query(`SELECT "permitFormatVersion", "agentInstanceId"::text AS "agentInstanceId", "hostBootId"::text AS "hostBootId",
      "fencingEpoch"::text AS "fencingEpoch", "workspaceAuthorizationId"::text AS "workspaceAuthorizationId", "permitPayload", "permitSignature", "permitDigest", "signingKeyId"
      FROM host_launch_grants WHERE id=$1::uuid`, [issued.grantId])).rows[0];
    const v1KeyPair = generateKeyPairSync('ed25519');
    const v1KeyId = 'boundary-v1-test';
    const v1Settings = { activeSigningKeyId: v1KeyId, privateSigningKey: v1KeyPair.privateKey,
      verificationKeyRing: new Map([[v1KeyId, v1KeyPair.publicKey]]), formatVersion: 1, maxPermitLifetimeSeconds: 600n };
    const v1Permit = signLaunchPermit({ grantId: issued.grantId, hostId, workerId: 'grpc-test-worker', workerBootId: 'grpc-boot-1',
      executionId: hostAuthFixture.executionId, buildJobId: hostAuthFixture.buildJobId, buildAttemptId: hostAuthFixture.attemptId,
      generation: '1', workspaceId: authorizedWorkspace.workspaceId, policyDigest: resourcePolicyDigest.toString('hex'),
      expiresAtUnixSeconds: issued.permit.payload.expiresAtUnixSeconds }, v1Settings);
    await pool.query(`UPDATE host_launch_grants SET "permitFormatVersion"=1, "agentInstanceId"=NULL, "hostBootId"=NULL, "fencingEpoch"=NULL,
      "workspaceAuthorizationId"=NULL, "permitPayload"=$2, "permitSignature"=$3, "permitDigest"=$4, "signingKeyId"=$5 WHERE id=$1::uuid`,
      [issued.grantId, v1Permit.canonicalBytes, Buffer.from(v1Permit.permit.signature, 'base64url'), v1Permit.permitDigest, v1KeyId]);
    const v1AtV2Endpoint = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, permitDigestHex: v1Permit.permitDigest.toString('hex') });
    assert.equal(v1AtV2Endpoint.status, 409, 'a valid historical JHLP/1 permit is not accepted by the JHLP/2 consume endpoint');
    assert.equal(v1AtV2Endpoint.body.error, 'GRANT_AUTHORITY_MISMATCH');
    assert.deepEqual((await pool.query('SELECT status::text AS status, "consumeReceiptId", "consumeRequestId" FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0],
      { status: 'ISSUED', consumeReceiptId: null, consumeRequestId: null }, 'JHLP/1 boundary rejection creates no consume state');
    await pool.query(`UPDATE host_launch_grants SET "permitFormatVersion"=2, "agentInstanceId"=$2::uuid, "hostBootId"=$3::uuid, "fencingEpoch"=$4::bigint,
      "workspaceAuthorizationId"=$5::uuid, "permitPayload"=$6, "permitSignature"=$7, "permitDigest"=$8, "signingKeyId"=$9 WHERE id=$1::uuid`,
      [issued.grantId, v1StateBeforeBoundaryCheck.agentInstanceId, v1StateBeforeBoundaryCheck.hostBootId, v1StateBeforeBoundaryCheck.fencingEpoch,
        v1StateBeforeBoundaryCheck.workspaceAuthorizationId, v1StateBeforeBoundaryCheck.permitPayload, v1StateBeforeBoundaryCheck.permitSignature,
        v1StateBeforeBoundaryCheck.permitDigest, v1StateBeforeBoundaryCheck.signingKeyId]);
    // Simulate persisted grant expiry without violating timestamp ordering.
    // Restore the original expiry after each test, including failed assertions.
    async function withExpiredGrantFixture(grantId, run) {
      const original = await pool.query(
        'SELECT "expiresAt" FROM host_launch_grants WHERE id=$1::uuid',
        [grantId]
      );
      assert.equal(original.rowCount, 1);

      try {
        const changed = await pool.query(`
          UPDATE host_launch_grants
          SET "expiresAt" =
            GREATEST("issuedAt", COALESCE("consumedAt", "issuedAt"))
            + interval '1 millisecond'
          WHERE id=$1::uuid
        `, [grantId]);

        assert.equal(changed.rowCount, 1);

        // Wait only until the database expiry boundary is reached.
        await pool.query(`
          SELECT pg_sleep(
            GREATEST(
              0::double precision,
              EXTRACT(EPOCH FROM ("expiresAt" - clock_timestamp()))::double precision
            ) + 0.002
          )
          FROM host_launch_grants
          WHERE id=$1::uuid
        `, [grantId]);

        const state = await pool.query(`
          SELECT
            "expiresAt" > "issuedAt" AS "validOrder",
            "expiresAt" <= clock_timestamp() AS expired,
            ("consumedAt" IS NULL OR "consumedAt" < "expiresAt") AS "validConsumptionOrder"
          FROM host_launch_grants
          WHERE id=$1::uuid
        `, [grantId]);

        assert.equal(state.rowCount, 1);
        assert.deepEqual(state.rows[0], {
          validOrder: true,
          expired: true,
          validConsumptionOrder: true,
        });

        return await run();

      } finally {
        const restored = await pool.query(
          'UPDATE host_launch_grants SET "expiresAt"=$2 WHERE id=$1::uuid',
          [grantId, original.rows[0].expiresAt]
        );
        assert.equal(restored.rowCount, 1);
      }
    }

    await withExpiredGrantFixture(issued.grantId, async () => {
      const expiredConsume = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, requestId: 'host-grant-expired-consume' });
      assert.equal(expiredConsume.status, 410, 'expired grant cannot authorize fresh consumption');
      assert.equal(expiredConsume.body.error, 'GRANT_EXPIRED');
    });

    const leaseUntil = (await pool.query('SELECT "leaseUntil" FROM build_attempts WHERE id=$1::uuid', [hostAuthFixture.attemptId])).rows[0].leaseUntil;
    await pool.query('UPDATE build_attempts SET "leaseUntil"=clock_timestamp()-interval \'1 second\' WHERE id=$1::uuid', [hostAuthFixture.attemptId]);
    const expiredLeaseConsume = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, requestId: 'host-grant-expired-lease' });
    assert.equal(expiredLeaseConsume.status, 409, 'expired Build lease cannot authorize fresh consumption');
    await pool.query('UPDATE build_attempts SET "leaseUntil"=$2 WHERE id=$1::uuid', [hostAuthFixture.attemptId, leaseUntil]);

    await pool.query('UPDATE build_attempts SET "fencedAt"=clock_timestamp() WHERE id=$1::uuid', [hostAuthFixture.attemptId]);
    const fencedConsume = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, requestId: 'host-grant-fenced-attempt' });
    assert.equal(fencedConsume.status, 409, 'fenced Build attempt cannot authorize fresh consumption');
    await pool.query('UPDATE build_attempts SET "fencedAt"=NULL WHERE id=$1::uuid', [hostAuthFixture.attemptId]);

    const bindingMismatch = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, requestId: 'host-grant-binding-mismatch', workspaceId: randomUUID() });
    assert.equal(bindingMismatch.status, 409, 'workspace binding mismatch cannot consume grant');
    assert.equal((await pool.query('SELECT status::text AS status FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0].status, 'ISSUED');

    await pool.query(`UPDATE host_agent_registrations SET "fencingEpoch"=2 WHERE "stableHostIdentity"=$1`, [hostId]);
    const staleHostConsume = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, requestId: 'host-grant-stale-host-epoch' });
    assert.equal(staleHostConsume.status, 409, 'stale Host Agent fencing epoch cannot consume');
    await pool.query(`UPDATE host_agent_registrations SET "fencingEpoch"=1 WHERE "stableHostIdentity"=$1`, [hostId]);

    const workerLeaseUntil = (await pool.query('SELECT "ownerLeaseUntil" FROM worker_registrations WHERE "workerId"=$1', ['grpc-test-worker'])).rows[0].ownerLeaseUntil;
    await pool.query('UPDATE worker_registrations SET "ownerLeaseUntil"=clock_timestamp()-interval \'1 second\' WHERE "workerId"=$1', ['grpc-test-worker']);
    const expiredWorkerConsume = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, requestId: 'host-grant-expired-worker' });
    assert.equal(expiredWorkerConsume.status, 409, 'expired Worker owner lease cannot consume');
    await pool.query('UPDATE worker_registrations SET "ownerLeaseUntil"=$2 WHERE "workerId"=$1', ['grpc-test-worker', workerLeaseUntil]);

    const workerIdentityBeforeFence = (await pool.query('SELECT "bootId", status::text AS status FROM worker_registrations WHERE "workerId"=$1', ['grpc-test-worker'])).rows[0];
    await pool.query('UPDATE worker_registrations SET "bootId"=$2 WHERE "workerId"=$1', ['grpc-test-worker', 'grpc-boot-fenced']);
    const fencedWorkerConsume = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, requestId: 'host-grant-fenced-worker-boot' });
    assert.equal(fencedWorkerConsume.status, 409, 'a new Worker boot identity fences the old Build lease');
    assert.equal(fencedWorkerConsume.body.error, 'WORKER_LEASE_INVALID');
    await pool.query('UPDATE worker_registrations SET "bootId"=$2 WHERE "workerId"=$1', ['grpc-test-worker', workerIdentityBeforeFence.bootId]);
    await pool.query('UPDATE worker_registrations SET status=\'DISABLED\' WHERE "workerId"=$1', ['grpc-test-worker']);
    const disabledWorkerConsume = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, requestId: 'host-grant-disabled-worker' });
    assert.equal(disabledWorkerConsume.status, 409, 'disabled Worker registration cannot authorize a fresh consume');
    assert.equal(disabledWorkerConsume.body.error, 'WORKER_LEASE_INVALID');
    await pool.query('UPDATE worker_registrations SET status=$2::"WorkerRegistrationStatus" WHERE "workerId"=$1', ['grpc-test-worker', workerIdentityBeforeFence.status]);
    assert.deepEqual((await pool.query('SELECT status::text AS status, "consumeReceiptId", "consumeRequestId" FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0],
      { status: 'ISSUED', consumeReceiptId: null, consumeRequestId: null }, 'expired, fenced and disabled Worker authority leave the grant unconsumed');

    await pool.query(`UPDATE host_agent_certificates SET status='REVOKED', "revokedAt"=now() WHERE fingerprint=$1`, [hostCertificateFingerprint]);
    const revokedConsume = await hostApiPost('host-agent', consumePath(issued.grantId), consumeBody);
    assert.equal(revokedConsume.status, 403, 'revoked Host Agent certificate is rejected by the private API');
    await pool.query(`UPDATE host_agent_certificates SET status='ACTIVE', "revokedAt"=NULL WHERE fingerprint=$1`, [hostCertificateFingerprint]);
    await assert.rejects(hostApiPost('host-untrusted', consumePath(issued.grantId), consumeBody), undefined, 'untrusted CA cannot consume a grant');

    const wrongDigestConsume = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, requestId: 'host-grant-wrong-digest', permitDigestHex: '0'.repeat(64) });
    assert.equal(wrongDigestConsume.status, 409, 'consume rejects a client digest that differs from the persisted permit');
    assert.equal(wrongDigestConsume.body.error, 'GRANT_AUTHORITY_MISMATCH', 'digest mismatch uses the existing stable authority-conflict mapping');
    const badDigestState = (await pool.query('SELECT status::text AS status, "consumeReceiptId", "consumeRequestId", "consumeRequestDigest" FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0];
    assert.deepEqual(badDigestState, { status: 'ISSUED', consumeReceiptId: null, consumeRequestId: null, consumeRequestDigest: null },
      'rejected digest mismatch leaves no consume state or receipt');
    const malformedDigest = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, requestId: 'host-grant-malformed-digest', permitDigestHex: 'g'.repeat(64) });
    assert.equal(malformedDigest.status, 400, 'non-hex permit digest is rejected by the API schema');
    assert.equal(malformedDigest.body.error, 'REQUEST_INVALID');
    assert.deepEqual((await pool.query('SELECT status::text AS status, "consumeReceiptId", "consumeRequestId", "consumeRequestDigest" FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0], badDigestState,
      'malformed digest does not mutate the grant');
    const consumeBindingCases = [
      ['agent-instance', { agentInstanceId: randomUUID() }],
      ['host-boot', { hostBootId: randomUUID() }],
      ['fencing-epoch', { fencingEpoch: '2' }],
      ['execution', { executionId: randomUUID() }],
      ['build-job', { buildJobId: randomUUID() }],
      ['build-attempt', { buildAttemptId: randomUUID() }],
      ['generation', { generation: '2' }],
      ['workspace-authorization', { workspaceAuthorizationId: randomUUID() }],
    ];
    for (const [label, override] of consumeBindingCases) {
      const response = await hostApiPost('host-agent', consumePath(issued.grantId), {
        ...consumeBody, requestId: `host-grant-binding-${label}`, ...override,
      });
      assert.notEqual(response.status, 200, `${label} binding mismatch must be rejected`);
      const afterRejectedBinding = (await pool.query('SELECT status::text AS status, "consumeReceiptId", "consumeRequestId", "consumeRequestDigest" FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0];
      assert.deepEqual(afterRejectedBinding, badDigestState, `${label} mismatch leaves no durable consume mutation`);
    }
    const reservationIdForGrant = (await client.buildAttempt.findUnique({ where: { id: hostAuthFixture.attemptId }, select: { currentReservationId: true } })).currentReservationId;
    await pool.query('UPDATE execution_reservations SET profile=$2 WHERE id=$1::uuid', [reservationIdForGrant, 'wrong-grant-profile']);
    const invalidReservationConsume = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, requestId: 'host-grant-invalid-reservation' });
    assert.equal(invalidReservationConsume.status, 409, 'reservation mismatch rejects fresh grant consumption');
    assert.equal(invalidReservationConsume.body.error, 'BUILD_RESERVATION_INVALID');
    await pool.query('UPDATE execution_reservations SET profile=$2 WHERE id=$1::uuid', [reservationIdForGrant, buildProfile]);
    assert.deepEqual((await pool.query('SELECT status::text AS status, "consumeReceiptId", "consumeRequestId" FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0],
      { status: 'ISSUED', consumeReceiptId: null, consumeRequestId: null }, 'reservation rejection creates no receipt');

    const requestCountBeforeBadApi = await grantCount();
    const missingField = await hostApiPost('host-agent', grantIssuePath, { ...grantIssueBody, leaseToken: undefined });
    assert.equal(missingField.status, 400);
    const extraField = await hostApiPost('host-agent', grantIssuePath, { ...grantIssueBody, hostId: 'attacker-selected-host' });
    assert.equal(extraField.status, 400);
    const duplicateKeys = await hostApiPostRaw('host-agent', grantIssuePath, Buffer.from('{"requestId":"x","requestId":"y"}', 'utf8'));
    assert.equal(duplicateKeys.status, 400, 'duplicate JSON properties are rejected');
    const invalidUtf8 = await hostApiPostRaw('host-agent', grantIssuePath, Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d]));
    assert.equal(invalidUtf8.status, 400, 'invalid UTF-8 is rejected');
    assert.equal(await grantCount(), requestCountBeforeBadApi, 'malformed API requests create no grants');

    const rollbackTrigger = `jhlp2_reject_consume_${randomUUID().replaceAll('-', '')}`;
    const rollbackFunction = `${rollbackTrigger}_fn`;
    await pool.query(`CREATE FUNCTION ${rollbackFunction}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='CONSUMED' THEN RAISE EXCEPTION 'TEST_INJECTED_CONSUME_FAILURE'; END IF; RETURN NEW; END $$`);
    await pool.query(`CREATE TRIGGER ${rollbackTrigger} BEFORE UPDATE ON host_launch_grants FOR EACH ROW EXECUTE FUNCTION ${rollbackFunction}()`);
    await assert.rejects(consumeHostLaunchGrant(hostPrincipal, issued.grantId, consumeBody, grantSettings), /TEST_INJECTED_CONSUME_FAILURE/);
    const afterRollback = (await pool.query('SELECT status::text AS status, "consumeRequestId", "consumeRequestDigest", "consumeReceiptId", "consumedAt" FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0];
    assert.deepEqual(afterRollback, { status: 'ISSUED', consumeRequestId: null, consumeRequestDigest: null, consumeReceiptId: null, consumedAt: null },
      'failed consume transaction leaves no partial receipt or state transition');
    await pool.query(`DROP TRIGGER ${rollbackTrigger} ON host_launch_grants`);
    await pool.query(`DROP FUNCTION ${rollbackFunction}()`);

    const competingConsumeBody = { ...consumeBody, requestId: 'host-grant-competing-consume-race' };
    const consumeRaceBarrier = await pool.connect();
    let consumeRacePromises;
    let consumeRace;
    try {
      await consumeRaceBarrier.query('BEGIN');
      await consumeRaceBarrier.query('SELECT "workerId" FROM worker_registrations WHERE "workerId"=$1 FOR UPDATE', ['grpc-test-worker']);
      consumeRacePromises = [];
      consumeRacePromises.push(hostApiPost('host-agent', consumePath(issued.grantId), consumeBody));
      await waitForBlockedQuery('%worker_registrations%', 1, 'first consume request at WorkerRegistration lock');
      consumeRacePromises.push(hostApiPost('host-agent', consumePath(issued.grantId), consumeBody));
      await waitForBlockedQuery('%worker_registrations%', 2, 'identical replay queued behind first consume');
      consumeRacePromises.push(hostApiPost('host-agent', consumePath(issued.grantId), competingConsumeBody));
      await waitForBlockedQuery('%worker_registrations%', 3, 'competing consume queued behind identical requests');
      await consumeRaceBarrier.query('COMMIT');
      consumeRace = await Promise.all(consumeRacePromises);
    } finally {
      await consumeRaceBarrier.query('ROLLBACK').catch(() => {});
      consumeRaceBarrier.release();
    }
    assert.deepEqual(consumeRace.map(result => result.status).sort(), [200, 200, 409],
      'concurrent same-request replay and competing request produce one consume and one conflict');
    assert.deepEqual(consumeRace.filter(result => result.status === 200).map(result => result.body.data.replayed).sort(), [false, true]);
    const committedReceipt = consumeRace.find(result => result.status === 200 && !result.body.data.replayed).body.data.receipt;
    const replayedReceipt = consumeRace.find(result => result.status === 200 && result.body.data.replayed).body.data.receipt;
    assert.deepEqual(replayedReceipt, committedReceipt);
    const consumedRow = (await pool.query('SELECT status::text AS status, "consumeRequestId", "consumeRequestDigest", "consumeReceiptId"::text AS "consumeReceiptId", "consumedAt" FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0];
    assert.equal(consumedRow.status, 'CONSUMED');
    assert.equal(consumedRow.consumeRequestId, consumeBody.requestId);
    assert.equal(consumedRow.consumeReceiptId, committedReceipt.receiptId);
    assert.ok(consumedRow.consumeRequestDigest && consumedRow.consumedAt, 'consume digest, receipt and timestamp commit atomically');
    const countAfterConsume = await grantCount();
    const replayAfterConsume = await hostApiPost('host-agent', consumePath(issued.grantId), consumeBody);
    assert.equal(replayAfterConsume.status, 200);
    assert.equal(replayAfterConsume.body.data.replayed, true);
    assert.deepEqual(replayAfterConsume.body.data.receipt, committedReceipt);
    assert.equal(await grantCount(), countAfterConsume, 'historical receipt replay creates no new launch authority');
    const conflictingDigestReplay = await hostApiPost('host-agent', consumePath(issued.grantId), { ...consumeBody, permitDigestHex: '0'.repeat(64) });
    assert.equal(conflictingDigestReplay.status, 409, 'a consumed receipt cannot be replayed with another permit digest');
    assert.equal(conflictingDigestReplay.body.error, 'GRANT_AUTHORITY_MISMATCH');
    assert.deepEqual((await pool.query('SELECT status::text AS status, "consumeRequestId", "consumeRequestDigest", "consumeReceiptId"::text AS "consumeReceiptId" FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0], {
      status: 'CONSUMED', consumeRequestId: consumeBody.requestId, consumeRequestDigest: consumedRow.consumeRequestDigest,
      consumeReceiptId: committedReceipt.receiptId,
    }, 'conflicting digest replay does not replace or duplicate the committed receipt');
    const gateClose = await withExecutionTransaction(client, tx => closeParentGate(tx, {
      executionId: hostAuthFixture.executionId, cancellationId: 'host-auth-completed-stop', requestedCause: 'USER_STOP', eventId: 'host-auth-completed-stop-event',
    }));
    assert.equal(gateClose.closed, true);
    const replayAfterGateClose = await hostApiPost('host-agent', consumePath(issued.grantId), consumeBody);
    assert.equal(replayAfterGateClose.status, 200, 'valid receipt replay remains available after Parent Gate closure');
    assert.deepEqual(replayAfterGateClose.body.data.receipt, committedReceipt);

    await withExpiredGrantFixture(issued.grantId, async () => {
      const replayAfterGrantExpiry = await hostApiPost('host-agent', consumePath(issued.grantId), consumeBody);
      assert.equal(replayAfterGrantExpiry.status, 200, 'historical receipt replay remains available after permit expiry');
      assert.deepEqual(replayAfterGrantExpiry.body.data.receipt, committedReceipt);
    });

    const workerLeaseForReplay = (await pool.query('SELECT "ownerLeaseUntil" FROM worker_registrations WHERE "workerId"=$1', ['grpc-test-worker'])).rows[0].ownerLeaseUntil;
    await pool.query('UPDATE worker_registrations SET "ownerLeaseUntil"=clock_timestamp()-interval \'1 second\' WHERE "workerId"=$1', ['grpc-test-worker']);
    const replayAfterWorkerLeaseExpiry = await hostApiPost('host-agent', consumePath(issued.grantId), consumeBody);
    assert.equal(replayAfterWorkerLeaseExpiry.status, 200, 'historical receipt replay does not require fresh Worker lease authority');
    assert.deepEqual(replayAfterWorkerLeaseExpiry.body.data.receipt, committedReceipt);
    await pool.query('UPDATE worker_registrations SET "ownerLeaseUntil"=$2 WHERE "workerId"=$1', ['grpc-test-worker', workerLeaseForReplay]);

    await pool.query(`UPDATE host_agent_certificates SET status='REVOKED', "revokedAt"=clock_timestamp() WHERE fingerprint=$1`, [hostCertificateFingerprint]);
    const revokedReceiptReplay = await hostApiPost('host-agent', consumePath(issued.grantId), consumeBody);
    assert.equal(revokedReceiptReplay.status, 403, 'revoked certificate cannot retrieve a historical receipt');
    assert.equal(revokedReceiptReplay.body.error, 'HOST_CERTIFICATE_REVOKED');
    await pool.query(`UPDATE host_agent_certificates SET status='ACTIVE', "revokedAt"=NULL WHERE fingerprint=$1`, [hostCertificateFingerprint]);
    assert.equal((await pool.query('SELECT status::text AS status, "consumeReceiptId"::text AS "consumeReceiptId" FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0].consumeReceiptId,
      committedReceipt.receiptId, 'unauthorized historical replay does not alter the durable receipt');
    await assert.rejects(consumeHostLaunchGrant(hostPrincipal, issued.grantId, { ...consumeBody, requestId: 'host-grant-competing-consume' }, grantSettings),
      error => error instanceof HostAgentError && error.code === 'GRANT_ALREADY_CONSUMED');

    // This fixture obtained workspace authority but never launched a sandbox.
    // Close its lifecycle before the next fixture consumes the only Build slot.
    await settleAndReleaseUnlaunchedBuild(
      hostAuthFixture,
      'host-auth-completed'
    );

    const remainingHostAuthReservations = await pool.query(`
      SELECT count(*)::int AS count
      FROM execution_reservations
      WHERE "workerId" = $1
        AND pool = 'BUILD'
        AND status IN ('RESERVED', 'CLAIMED')
    `, ['grpc-test-worker']);

    assert.equal(
      remainingHostAuthReservations.rows[0].count,
      0,
      'completed workspace authorization fixture must release its Build slot'
    );

    // Deterministic Stop-before-consume ordering: queue Stop on the Parent row
    // before the consume transaction, then release the test lock and verify the
    // gate wins without mutating the grant.
    const stopFirstGrant = await createJhlp2Fixture('stop-first');
    const stopFirstBarrier = await pool.connect();
    let stopFirstConsume;
    let stopFirstStop;
    try {
      await stopFirstBarrier.query('BEGIN');
      await stopFirstBarrier.query('SELECT id FROM interactive_executions WHERE id=$1::uuid FOR UPDATE', [stopFirstGrant.fixture.executionId]);
      stopFirstStop = withExecutionTransaction(client, tx => closeParentGate(tx, {
        executionId: stopFirstGrant.fixture.executionId, cancellationId: 'jhlp2-stop-first-stop', requestedCause: 'USER_STOP', eventId: 'jhlp2-stop-first-stop-event',
      }));
      await waitForBlockedQuery('%interactive_executions%', 1, 'Stop-before-consume Parent gate');
      stopFirstConsume = hostApiPost('host-agent', consumePath(stopFirstGrant.issued.grantId), stopFirstGrant.consumeBody);
      await waitForBlockedQuery('%interactive_executions%', 2, 'Stop and consume Parent gate queue');
      await stopFirstBarrier.query('COMMIT');
      const stopResult = await stopFirstStop;
      const consumeResult = await stopFirstConsume;
      assert.equal(stopResult.closed, true);
      assert.equal(consumeResult.status, 409);
      assert.equal(consumeResult.body.error, 'PARENT_GATE_CLOSED');
      assert.deepEqual((await pool.query('SELECT status::text AS status, "consumeReceiptId", "consumeRequestId", "cancelRequestedAt" IS NOT NULL AS "cancelRequested" FROM host_launch_grants WHERE id=$1::uuid', [stopFirstGrant.issued.grantId])).rows[0],
        { status: 'CANCEL_REQUESTED', consumeReceiptId: null, consumeRequestId: null, cancelRequested: true }, 'Stop committed first cancels the unconsumed grant');
      const stopFirstCommands = (await pool.query('SELECT "commandType"::text AS "commandType", status::text AS status, "cancellationId", "cancellationReason"::text AS "cancellationReason", "deliveryCount" FROM host_agent_commands WHERE "grantId"=$1::uuid', [stopFirstGrant.issued.grantId])).rows;
      assert.deepEqual(stopFirstCommands, [{
        commandType: 'CANCEL_BUILD',
        status: 'AVAILABLE',
        cancellationId: `jhlp2-stop-first-stop:${stopFirstGrant.issued.grantId}`,
        cancellationReason: 'USER_STOP',
        deliveryCount: 0,
      }], 'Stop committed first creates one durable CANCEL_BUILD command');
    } finally {
      await stopFirstBarrier.query('ROLLBACK').catch(() => {});
      stopFirstBarrier.release();
    }
    await settleAndReleaseUnlaunchedBuild(stopFirstGrant.fixture, 'jhlp2-stop-first');

    // Deterministic consume-before-Stop ordering: the test holds only the final
    // grant row lock. Reaching that wait proves consume acquired Worker→Parent→
    // BuildJob→Attempt→Reservation→Host authority first. Stop and lease expiry
    // queue behind those locked rows; releasing the final lock lets consume win.
    const consumeFirstGrant = await createJhlp2Fixture('consume-first');
    const consumeFirstBarrier = await pool.connect();
    let consumeFirstConsume;
    let consumeFirstStop;
    let expireWorkerLease;
    const workerLeaseBeforeConsume = (await pool.query('SELECT "ownerLeaseUntil" FROM worker_registrations WHERE "workerId"=$1', ['grpc-test-worker'])).rows[0].ownerLeaseUntil;
    try {
      await consumeFirstBarrier.query('BEGIN');
      await consumeFirstBarrier.query('SELECT id FROM host_launch_grants WHERE id=$1::uuid FOR UPDATE', [consumeFirstGrant.issued.grantId]);
      consumeFirstConsume = hostApiPost('host-agent', consumePath(consumeFirstGrant.issued.grantId), consumeFirstGrant.consumeBody);
      await waitForBlockedQuery('%host_launch_grants%', 1, 'consume final grant row');
      consumeFirstStop = withExecutionTransaction(client, tx => closeParentGate(tx, {
        executionId: consumeFirstGrant.fixture.executionId, cancellationId: 'jhlp2-consume-first-stop', requestedCause: 'USER_STOP', eventId: 'jhlp2-consume-first-stop-event',
      }));
      await waitForBlockedQuery('%interactive_executions%', 1, 'Stop behind consume-held Parent gate');
      expireWorkerLease = pool.query('UPDATE worker_registrations SET "ownerLeaseUntil"=clock_timestamp()-interval \'1 second\' WHERE "workerId"=$1', ['grpc-test-worker']);
      await waitForBlockedQuery('%UPDATE worker_registrations%', 1, 'Worker lease transition behind consume-held Worker row');
      await consumeFirstBarrier.query('COMMIT');
      const consumed = await consumeFirstConsume;
      const stopped = await consumeFirstStop;
      await expireWorkerLease;
      assert.equal(consumed.status, 200);
      assert.equal(consumed.body.data.replayed, false, 'fresh consume commits before Stop');
      assert.equal(stopped.closed, true, 'Stop closes the gate after consume commits');
      const raceState = (await pool.query(`SELECT g.status::text AS status, g."consumeReceiptId"::text AS "consumeReceiptId", e."gateClosedAt" IS NOT NULL AS "gateClosed",
        w."ownerLeaseUntil"<=clock_timestamp() AS "workerLeaseExpired" FROM host_launch_grants g JOIN interactive_executions e ON e.id=g."executionId"
        JOIN worker_registrations w ON w."workerId"=g."workerId" WHERE g.id=$1::uuid`, [consumeFirstGrant.issued.grantId])).rows[0];
      assert.equal(raceState.status, 'CANCEL_REQUESTED');
      const consumeFirstCommands = (await pool.query('SELECT "commandType"::text AS "commandType", status::text AS status, "cancellationId", "cancellationReason"::text AS "cancellationReason", "deliveryCount" FROM host_agent_commands WHERE "grantId"=$1::uuid', [consumeFirstGrant.issued.grantId])).rows;
      assert.deepEqual(consumeFirstCommands, [{
        commandType: 'CANCEL_BUILD',
        status: 'AVAILABLE',
        cancellationId: `jhlp2-consume-first-stop:${consumeFirstGrant.issued.grantId}`,
        cancellationReason: 'USER_STOP',
        deliveryCount: 0,
      }], 'Stop after consume creates one durable CANCEL_BUILD command');
      assert.equal(raceState.gateClosed, true);
      assert.equal(raceState.workerLeaseExpired, true);
      assert.equal(raceState.consumeReceiptId, consumed.body.data.receipt.receiptId);
      const replayDespiteClosedAuthorities = await hostApiPost('host-agent', consumePath(consumeFirstGrant.issued.grantId), consumeFirstGrant.consumeBody);
      assert.equal(replayDespiteClosedAuthorities.status, 200, 'committed receipt replays after Parent closure and Worker lease expiry');
      assert.equal(replayDespiteClosedAuthorities.body.data.replayed, true);
      assert.deepEqual(replayDespiteClosedAuthorities.body.data.receipt, consumed.body.data.receipt);
    } finally {
      await consumeFirstBarrier.query('ROLLBACK').catch(() => {});
      consumeFirstBarrier.release();
      if (expireWorkerLease) await expireWorkerLease.catch(() => {});
      await pool.query('UPDATE worker_registrations SET "ownerLeaseUntil"=$2 WHERE "workerId"=$1', ['grpc-test-worker', workerLeaseBeforeConsume]);
    }

    // TASK 62.2-8: CANCEL_BUILD command poll (at-least-once delivery) & idempotent ack
    {
      const callerAuth = {
        agentInstanceId: consumeFirstGrant.consumeBody.agentInstanceId,
        hostBootId: consumeFirstGrant.consumeBody.hostBootId,
        fencingEpoch: consumeFirstGrant.consumeBody.fencingEpoch,
      };
      const staleAuth = {
        ...callerAuth,
        fencingEpoch: String(BigInt(callerAuth.fencingEpoch) + 999n),
      };
      const expectedCancelId = `jhlp2-consume-first-stop:${consumeFirstGrant.issued.grantId}`;

      const stalePoll = await hostApiPost('host-agent', '/internal/host-agent/v1/commands/poll', staleAuth);
      assert.equal(stalePoll.status, 409, 'stale agent cannot poll commands');
      assert.equal(stalePoll.body.error, 'STALE_AGENT_INSTANCE');

      const firstPoll = await hostApiPost('host-agent', '/internal/host-agent/v1/commands/poll', { ...callerAuth, afterCursor: '0', limit: 50 });
      assert.equal(firstPoll.status, 200, 'active agent polls CANCEL_BUILD commands');
      const cmd1 = firstPoll.body.data.commands.find(c => c.cancellationId === expectedCancelId);
      assert.ok(cmd1, 'first poll delivers the CANCEL_BUILD command');
      assert.equal(cmd1.commandType, 'CANCEL_BUILD');
      assert.equal(cmd1.status, 'DELIVERED');
      assert.equal(cmd1.deliveryCount, 1);

      const secondPoll = await hostApiPost('host-agent', '/internal/host-agent/v1/commands/poll', { ...callerAuth, afterCursor: '0', limit: 50 });
      assert.equal(secondPoll.status, 200);
      const cmd2 = secondPoll.body.data.commands.find(c => c.commandId === cmd1.commandId);
      assert.ok(cmd2, 'unacknowledged command is redelivered');
      assert.equal(cmd2.status, 'DELIVERED');
      assert.equal(cmd2.deliveryCount, 2);

      const afterCursorPoll = await hostApiPost('host-agent', '/internal/host-agent/v1/commands/poll', { ...callerAuth, afterCursor: cmd1.commandCursor, limit: 50 });
      assert.equal(afterCursorPoll.status, 200);
      assert.equal(afterCursorPoll.body.data.commands.some(c => c.commandId === cmd1.commandId), false, 'cursor excludes already seen command');

      const ackPath = `/internal/host-agent/v1/commands/${cmd1.commandId}/ack`;
      const staleAck = await hostApiPost('host-agent', ackPath, staleAuth);
      assert.equal(staleAck.status, 409, 'stale agent cannot acknowledge commands');
      assert.equal(staleAck.body.error, 'STALE_AGENT_INSTANCE');

      const firstAck = await hostApiPost('host-agent', ackPath, callerAuth);
      assert.equal(firstAck.status, 200, 'active agent acknowledges CANCEL_BUILD command');
      assert.equal(firstAck.body.data.status, 'ACKNOWLEDGED');
      assert.equal(firstAck.body.data.idempotentReplay, false);
      assert.ok(firstAck.body.data.acknowledgedAt);

      const replayAck = await hostApiPost('host-agent', ackPath, callerAuth);
      assert.equal(replayAck.status, 200, 'duplicate ack is idempotent');
      assert.equal(replayAck.body.data.status, 'ACKNOWLEDGED');
      assert.equal(replayAck.body.data.idempotentReplay, true);
      assert.equal(replayAck.body.data.acknowledgedAt, firstAck.body.data.acknowledgedAt);

      const afterAckPoll = await hostApiPost('host-agent', '/internal/host-agent/v1/commands/poll', { ...callerAuth, afterCursor: '0', limit: 50 });
      assert.equal(afterAckPoll.status, 200);
      assert.equal(afterAckPoll.body.data.commands.some(c => c.commandId === cmd1.commandId), false, 'acknowledged command is no longer polled');
    }

    // TASK 62.2-9: CANCEL_BUILD settlement-report (idempotency & evidence conflict)
    {
      const callerAuth = {
        agentInstanceId: consumeFirstGrant.consumeBody.agentInstanceId,
        hostBootId: consumeFirstGrant.consumeBody.hostBootId,
        fencingEpoch: consumeFirstGrant.consumeBody.fencingEpoch,
      };
      const staleAuth = {
        ...callerAuth,
        fencingEpoch: String(BigInt(callerAuth.fencingEpoch) + 999n),
      };
      const expectedCancelId = `jhlp2-consume-first-stop:${consumeFirstGrant.issued.grantId}`;
      const cmdRow = (await pool.query(
        'SELECT "commandId"::text AS "commandId", "executionId"::text AS "executionId", "buildAttemptId"::text AS "buildAttemptId", generation::text AS generation, status::text AS status FROM host_agent_commands WHERE "cancellationId" = $1',
        [expectedCancelId],
      )).rows[0];
      assert.ok(cmdRow && cmdRow.status === 'ACKNOWLEDGED', 'command must be ACKNOWLEDGED before settlement-report');

      const reportPath = `/internal/host-agent/v1/commands/${cmdRow.commandId}/settlement-report`;
      const evidenceDigestHex = 'a'.repeat(64);
      const conflictDigestHex = 'b'.repeat(64);
      const evidenceReference = 'cancel-ev-62-2-9';

      const staleReport = await hostApiPost('host-agent', reportPath, {
        ...staleAuth,
        evidenceDigestHex,
        evidenceReference,
        resourceCleanupVerified: true,
      });
      assert.equal(staleReport.status, 409, 'stale agent cannot report settlement');
      assert.equal(staleReport.body.error, 'STALE_AGENT_INSTANCE');

      const missingCleanupReport = await hostApiPost('host-agent', reportPath, {
        ...callerAuth,
        evidenceDigestHex,
        evidenceReference,
      });
      assert.equal(missingCleanupReport.status, 409, 'missing resourceCleanupVerified is rejected');
      assert.equal(missingCleanupReport.body.error, 'SETTLEMENT_CLEANUP_NOT_VERIFIED');

      const falseCleanupReport = await hostApiPost('host-agent', reportPath, {
        ...callerAuth,
        evidenceDigestHex,
        evidenceReference,
        resourceCleanupVerified: false,
      });
      assert.equal(falseCleanupReport.status, 409, 'false resourceCleanupVerified is rejected');
      assert.equal(falseCleanupReport.body.error, 'SETTLEMENT_CLEANUP_NOT_VERIFIED');

      const firstReport = await hostApiPost('host-agent', reportPath, {
        ...callerAuth,
        evidenceDigestHex,
        evidenceReference,
        resourceCleanupVerified: true,
      });
      assert.equal(firstReport.status, 200, 'active agent reports CANCEL_BUILD settlement');
      assert.equal(firstReport.body.data.status, 'SETTLEMENT_REPORTED');
      assert.equal(firstReport.body.data.grantId, consumeFirstGrant.issued.grantId);
      assert.equal(firstReport.body.data.idempotentReplay, false);
      assert.ok(firstReport.body.data.settlementReportedAt);

      const replayReport = await hostApiPost('host-agent', reportPath, {
        ...callerAuth,
        evidenceDigestHex,
        evidenceReference,
        resourceCleanupVerified: true,
      });
      assert.equal(replayReport.status, 200, 'duplicate settlement-report with identical evidence is idempotent');
      assert.equal(replayReport.body.data.status, 'SETTLEMENT_REPORTED');
      assert.equal(replayReport.body.data.idempotentReplay, true);
      assert.equal(replayReport.body.data.settlementReportedAt, firstReport.body.data.settlementReportedAt);

      const conflictReport = await hostApiPost('host-agent', reportPath, {
        ...callerAuth,
        evidenceDigestHex: conflictDigestHex,
        evidenceReference,
        resourceCleanupVerified: true,
      });
      assert.equal(conflictReport.status, 409, 'conflicting evidence digest is rejected');
      assert.equal(conflictReport.body.error, 'SETTLEMENT_EVIDENCE_CONFLICT');

      const persisted = (await pool.query(
        'SELECT status::text AS status, encode("evidenceDigest", \'hex\') AS "digestHex", "evidenceReference", "resourceCleanupVerified", "settlementReportedAt" IS NOT NULL AS "hasReportedAt" FROM host_agent_commands WHERE "commandId" = $1::uuid',
        [cmdRow.commandId],
      )).rows[0];
      assert.deepEqual(persisted, {
        status: 'SETTLEMENT_REPORTED',
        digestHex: evidenceDigestHex,
        evidenceReference,
        resourceCleanupVerified: true,
        hasReportedAt: true,
      });

      const attemptRow = (await pool.query(
        'SELECT "runtimeIdentity", "launchGrantedAt", "fencedAt" FROM build_attempts WHERE id = $1::uuid',
        [cmdRow.buildAttemptId],
      )).rows[0];
      assert.ok(attemptRow, 'build_attempt must exist for settlement evidence');
      const noLaunchVerified = attemptRow.launchGrantedAt === null;
      if (!noLaunchVerified && attemptRow.fencedAt === null) {
        await pool.query(
          'UPDATE build_attempts SET "fencedAt" = now() WHERE id = $1::uuid AND "fencedAt" IS NULL',
          [cmdRow.buildAttemptId],
        );
      }
      const settlementEvidenceId = 'settle-ev-62-2-9';
      await pool.query(
        'INSERT INTO runtime_settlement_evidence (id, "evidenceId", "executionId", generation, "buildAttemptId", "runtimeIdentity", "noLaunchVerified", "fencingVerified", "terminationVerified", "resourceCleanupVerified", "evidenceDigest", "evidenceRef", settlement) VALUES ($1::uuid, $2, $3::uuid, $4::bigint, $5::uuid, $6, $7, $8, $9, true, decode($10, \'hex\'), $11, \'SETTLED\')',
        [
          randomUUID(),
          settlementEvidenceId,
          cmdRow.executionId,
          cmdRow.generation,
          cmdRow.buildAttemptId,
          attemptRow.runtimeIdentity,
          noLaunchVerified,
          !noLaunchVerified,
          !noLaunchVerified,
          evidenceDigestHex,
          evidenceReference,
        ],
      );
      const settleMetricBefore = await settlementReleaseMetric();
      const reconciliation = await reconcileReportedHostAgentSettlements(hostAgentSettings, { limit: 10 });
      assert.deepEqual(reconciliation.failed, []);
      assert.equal(reconciliation.settled, 1, 'reconciler settles the durably reported cancellation');
      assert.equal(reconciliation.replayed, 0);
      assert.equal(await settlementReleaseMetric() - settleMetricBefore, 1, 'reconciler records only the committed reservation release');

      const settled = await settleHostAgentCommand({
        commandId: cmdRow.commandId,
        hostId: hostPrincipal.hostId,
        settlementEvidenceId,
      }, hostAgentSettings);
      assert.equal(settled.status, 'SETTLED', 'direct replay observes reconciler settlement');
      assert.equal(settled.grantStatus, 'SETTLED');
      assert.equal(settled.idempotentReplay, true);
      assert.ok(settled.settledAt);

      const settledReplay = await settleHostAgentCommand({
        commandId: cmdRow.commandId,
        hostId: hostPrincipal.hostId,
        settlementEvidenceId,
      }, hostAgentSettings);
      assert.equal(settledReplay.status, 'SETTLED');
      assert.equal(settledReplay.grantStatus, 'SETTLED');
      assert.equal(settledReplay.idempotentReplay, true);
      assert.equal(settledReplay.settledAt, settled.settledAt);
      assert.equal(await settlementReleaseMetric() - settleMetricBefore, 1, 'settlement replay does not increment release metrics');

      const settledCmd = (await pool.query(
        'SELECT status::text AS status, "settledAt" IS NOT NULL AS "hasSettledAt" FROM host_agent_commands WHERE "commandId" = $1::uuid',
        [cmdRow.commandId],
      )).rows[0];
      assert.deepEqual(settledCmd, { status: 'SETTLED', hasSettledAt: true });

      const settledGrant = (await pool.query(
        'SELECT status::text AS status, "settledAt" IS NOT NULL AS "hasSettledAt", "settlementEvidenceId", encode("settlementEvidenceDigest", \'hex\') AS "digestHex", "settlementEvidenceReference" FROM host_launch_grants WHERE id = $1::uuid',
        [consumeFirstGrant.issued.grantId],
      )).rows[0];
      assert.deepEqual(settledGrant, {
        status: 'SETTLED',
        hasSettledAt: true,
        settlementEvidenceId,
        digestHex: evidenceDigestHex,
        settlementEvidenceReference: evidenceReference,
      });
    }
    // Reuse the TASK 62.2-9 settlement evidence so guard_runtime_attempt_settlement sees evidence_count = 1.
    await withExecutionTransaction(client, tx => closeParentGate(tx, {
      executionId: consumeFirstGrant.fixture.executionId, cancellationId: 'jhlp2-consume-first-stop', requestedCause: 'USER_STOP', eventId: 'jhlp2-consume-first-stop-event',
    }));
    await withExecutionTransaction(client, tx => settleAttemptFromEvidence(tx, {
      kind: 'BUILD', attemptId: consumeFirstGrant.fixture.attemptId, evidenceId: 'settle-ev-62-2-9',
    }));
    const consumeFirstReservationId = (await client.buildAttempt.findUnique({
      where: { id: consumeFirstGrant.fixture.attemptId }, select: { currentReservationId: true },
    })).currentReservationId;
    assert.ok(consumeFirstReservationId, 'settled Build attempt retains its durable reservation reference');
    await withExecutionTransaction(client, tx => releaseReservationAfterSettlement(tx, consumeFirstReservationId, 'settle-ev-62-2-9'));

    // Deterministic Worker-lease-before-consume ordering: queue lease expiry
    // ahead of fresh consume on the WorkerRegistration row, then release both.
    const leaseFirstGrant = await createJhlp2Fixture('lease-first');
    const leaseFirstBarrier = await pool.connect();
    const workerLeaseBeforeLeaseFirst = (await pool.query('SELECT "ownerLeaseUntil" FROM worker_registrations WHERE "workerId"=$1', ['grpc-test-worker'])).rows[0].ownerLeaseUntil;
    let expireWorkerBeforeConsume;
    let leaseFirstConsume;
    try {
      await leaseFirstBarrier.query('BEGIN');
      await leaseFirstBarrier.query('SELECT "workerId" FROM worker_registrations WHERE "workerId"=$1 FOR UPDATE', ['grpc-test-worker']);
      expireWorkerBeforeConsume = pool.query('UPDATE worker_registrations SET "ownerLeaseUntil"=clock_timestamp()-interval \'1 second\' WHERE "workerId"=$1', ['grpc-test-worker']);
      await waitForBlockedQuery('%UPDATE worker_registrations%', 1, 'Worker lease expiry before consume');
      leaseFirstConsume = hostApiPost('host-agent', consumePath(leaseFirstGrant.issued.grantId), leaseFirstGrant.consumeBody);
      await waitForBlockedQuery('%worker_registrations%', 2, 'consume queued after Worker lease expiry');
      await leaseFirstBarrier.query('COMMIT');
      await expireWorkerBeforeConsume;
      const deniedForExpiredWorker = await leaseFirstConsume;
      assert.equal(deniedForExpiredWorker.status, 409);
      assert.equal(deniedForExpiredWorker.body.error, 'WORKER_LEASE_INVALID', 'a committed Worker lease expiry fences fresh consume');
      assert.deepEqual((await pool.query('SELECT status::text AS status, "consumeReceiptId", "consumeRequestId" FROM host_launch_grants WHERE id=$1::uuid', [leaseFirstGrant.issued.grantId])).rows[0],
        { status: 'ISSUED', consumeReceiptId: null, consumeRequestId: null }, 'Worker lease expiry before consume creates no receipt');
    } finally {
      await leaseFirstBarrier.query('ROLLBACK').catch(() => {});
      leaseFirstBarrier.release();
      if (expireWorkerBeforeConsume) await expireWorkerBeforeConsume.catch(() => {});
      await pool.query('UPDATE worker_registrations SET "ownerLeaseUntil"=$2 WHERE "workerId"=$1', ['grpc-test-worker', workerLeaseBeforeLeaseFirst]);
    }
    await settleAndReleaseUnlaunchedBuild(leaseFirstGrant.fixture, 'jhlp2-lease-first');

    const competingIssueFixture = await prepareJhlp2Fixture('competing-issue');
    const competingIssueBarrier = await pool.connect();
    let competingIssuePromises;
    let competingIssueRequests;
    try {
      await competingIssueBarrier.query('BEGIN');
      await competingIssueBarrier.query('SELECT "workerId" FROM worker_registrations WHERE "workerId"=$1 FOR UPDATE', ['grpc-test-worker']);
      competingIssuePromises = [
        hostApiPost('host-agent', grantIssuePath, { ...competingIssueFixture.issueBody, requestId: 'jhlp2-competing-issue-a' }),
        hostApiPost('host-agent', grantIssuePath, { ...competingIssueFixture.issueBody, requestId: 'jhlp2-competing-issue-b' }),
      ];
      await waitForBlockedQuery('%worker_registrations%', 2, 'different issuance requests at WorkerRegistration lock');
      await competingIssueBarrier.query('COMMIT');
      competingIssueRequests = await Promise.all(competingIssuePromises);
    } finally {
      await competingIssueBarrier.query('ROLLBACK').catch(() => {});
      competingIssueBarrier.release();
    }
    assert.deepEqual(competingIssueRequests.map(result => result.status).sort(), [200, 409], 'concurrent different issuance requests create exactly one grant');
    const competingIssueWinner = competingIssueRequests.find(result => result.status === 200).body.data;
    const competingIssueLoser = competingIssueRequests.find(result => result.status === 409);
    assert.equal(competingIssueLoser.body.error, 'GRANT_ALREADY_EXISTS');
    const competingIssueRows = await pool.query('SELECT id::text AS id, "issuanceRequestId", status::text AS status FROM host_launch_grants WHERE "buildAttemptId"=$1::uuid AND generation=1',
      [competingIssueFixture.fixture.attemptId]);
    assert.deepEqual(competingIssueRows.rows, [{ id: competingIssueWinner.grantId, issuanceRequestId: competingIssueWinner.requestId, status: 'ISSUED' }],
      'concurrent competing issuance persists only the winning durable authority');
    await settleAndReleaseUnlaunchedBuild(competingIssueFixture.fixture, 'jhlp2-competing-issue');

    const deniedFixture = await createBuildFixture('int main(){return 1;}\n', 'host-workspace-denied-stop');
    const deniedClaim = await unary(grpcClient, 'claimBuildAttempt', {
      connection: registerAck.registered.connection,
      attempt: { executionId: deniedFixture.executionId, buildJobId: deniedFixture.buildJobId, attemptId: deniedFixture.attemptId, fencingGeneration: '1' },
      requestId: 'host-auth-stop-claim', idempotencyKey: 'host-auth-stop-claim', targetProfile: buildProfile,
    });

    assert.equal(
      deniedClaim.disposition,
      'CLAIMED',
      'Stop-race fixture must acquire a Build reservation before cancellation'
    );

    assert.ok(
      deniedClaim.leaseId && deniedClaim.leaseToken,
      'Stop-race fixture must have a valid Build lease'
    );

    let signalGateClosed;
    const gateClosed = new Promise(resolve => { signalGateClosed = resolve; });
    let releaseStopGate;
    const holdStopGate = new Promise(resolve => { releaseStopGate = resolve; });
    const stopTransaction = client.$transaction(async tx => {
      await closeParentGate(tx, { executionId: deniedFixture.executionId, cancellationId: 'host-auth-stop', requestedCause: 'USER_STOP', eventId: 'host-auth-stop-event' });
      signalGateClosed();
      await holdStopGate;
    });
    await gateClosed;
    const authorizationRacingStop = authorizeWorkspace(hostPrincipal, { ...authBody, requestId: 'host-workspace-after-stop', executionId: deniedFixture.executionId, buildJobId: deniedFixture.buildJobId, buildAttemptId: deniedFixture.attemptId, leaseId: deniedClaim.leaseId, leaseToken: deniedClaim.leaseToken }, hostAgentSettings);
    const raceDeadline = Date.now() + 10_000;
    let authorizationWaitsOnParent = false;
    while (Date.now() < raceDeadline) {
      const waiting = await pool.query(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%interactive_executions%') AS waiting`);
      if (waiting.rows[0].waiting) { authorizationWaitsOnParent = true; break; }
      await delay(25);
    }
    assert.equal(authorizationWaitsOnParent, true, 'workspace authorization waits for a concurrent Stop holding the Parent gate');
    releaseStopGate();
    await stopTransaction;
    const deniedResult = await authorizationRacingStop;
    assert.deepEqual({ decision: deniedResult.decision, decisionCode: deniedResult.decisionCode, workspaceId: deniedResult.workspaceId }, { decision: 'DENIED', decisionCode: 'PARENT_GATE_CLOSED', workspaceId: null }, 'a committed Parent cancellation gate wins workspace authorization');
    await pool.query(`UPDATE build_attempts SET "fencedAt"=clock_timestamp() WHERE id=$1::uuid`, [deniedFixture.attemptId]);
    const deniedEvidenceId = `host-auth-stop-settled-${deniedFixture.attemptId}`;
    await client.runtimeSettlementEvidence.create({ data: {
      evidenceId: deniedEvidenceId, executionId: deniedFixture.executionId, generation: 1n, buildAttemptId: deniedFixture.attemptId,
      runtimeIdentity: `build:${deniedFixture.attemptId}:1`, fencingVerified: true, terminationVerified: true,
      resourceCleanupVerified: true, evidenceDigest: Buffer.alloc(32, 0x63), settlement: 'SETTLED',
    } });
    await withExecutionTransaction(client, tx => settleAttemptFromEvidence(tx, { kind: 'BUILD', attemptId: deniedFixture.attemptId, evidenceId: deniedEvidenceId }));
    const deniedReservation = (await client.buildAttempt.findUnique({ where: { id: deniedFixture.attemptId }, select: { currentReservationId: true } })).currentReservationId;
    await withExecutionTransaction(client, tx => releaseReservationAfterSettlement(tx, deniedReservation, deniedEvidenceId));

    const wrongPolicyFixture = await createBuildFixture('int main(){return 2;}\n', 'host-auth-policy-mismatch');
    const wrongPolicyClaim = await unary(grpcClient, 'claimBuildAttempt', {
      connection: registerAck.registered.connection,
      attempt: { executionId: wrongPolicyFixture.executionId, buildJobId: wrongPolicyFixture.buildJobId, attemptId: wrongPolicyFixture.attemptId, fencingGeneration: '1' },
      requestId: 'host-auth-policy-claim', idempotencyKey: 'host-auth-policy-claim', targetProfile: buildProfile,
    });
    const wrongPolicy = await authorizeWorkspace(hostPrincipal, { ...authBody, requestId: 'host-workspace-wrong-policy', executionId: wrongPolicyFixture.executionId, buildJobId: wrongPolicyFixture.buildJobId, buildAttemptId: wrongPolicyFixture.attemptId, leaseId: wrongPolicyClaim.leaseId, leaseToken: wrongPolicyClaim.leaseToken, policyDigest: 'cd'.repeat(32) }, hostAgentSettings);
    assert.deepEqual({ decision: wrongPolicy.decision, decisionCode: wrongPolicy.decisionCode, workspaceId: wrongPolicy.workspaceId }, { decision: 'DENIED', decisionCode: 'RESOURCE_POLICY_MISMATCH', workspaceId: null }, 'caller cannot substitute the provisioned resource policy digest');
    await settleAndReleaseUnlaunchedBuild(wrongPolicyFixture, 'host-auth-policy');

    const generationFixture = await createBuildFixture('int main(){return 3;}\n', 'host-auth-generation-mismatch');
    const generationClaim = await unary(grpcClient, 'claimBuildAttempt', {
      connection: registerAck.registered.connection,
      attempt: { executionId: generationFixture.executionId, buildJobId: generationFixture.buildJobId, attemptId: generationFixture.attemptId, fencingGeneration: '1' },
      requestId: 'host-auth-generation-claim', idempotencyKey: 'host-auth-generation-claim', targetProfile: buildProfile,
    });
    const generationDenied = await authorizeWorkspace(hostPrincipal, { ...authBody, requestId: 'host-workspace-wrong-generation', executionId: generationFixture.executionId, buildJobId: generationFixture.buildJobId, buildAttemptId: generationFixture.attemptId, generation: '2', leaseId: generationClaim.leaseId, leaseToken: generationClaim.leaseToken }, hostAgentSettings);
    assert.equal(generationDenied.decisionCode, 'BUILD_GENERATION_STALE', 'stale attempt generation cannot receive workspace authority');
    await settleAndReleaseUnlaunchedBuild(generationFixture, 'host-auth-generation');

    const reservationFixture = await createBuildFixture('int main(){return 4;}\n', 'host-auth-reservation-mismatch');
    const reservationClaim = await unary(grpcClient, 'claimBuildAttempt', {
      connection: registerAck.registered.connection,
      attempt: { executionId: reservationFixture.executionId, buildJobId: reservationFixture.buildJobId, attemptId: reservationFixture.attemptId, fencingGeneration: '1' },
      requestId: 'host-auth-reservation-claim', idempotencyKey: 'host-auth-reservation-claim', targetProfile: buildProfile,
    });
    const reservationId = (await client.buildAttempt.findUnique({ where: { id: reservationFixture.attemptId }, select: { currentReservationId: true } })).currentReservationId;
    await pool.query(`UPDATE execution_reservations SET profile='wrong-build-profile' WHERE id=$1::uuid`, [reservationId]);
    const reservationDenied = await authorizeWorkspace(hostPrincipal, { ...authBody, requestId: 'host-workspace-wrong-reservation', executionId: reservationFixture.executionId, buildJobId: reservationFixture.buildJobId, buildAttemptId: reservationFixture.attemptId, leaseId: reservationClaim.leaseId, leaseToken: reservationClaim.leaseToken }, hostAgentSettings);
    assert.equal(reservationDenied.decisionCode, 'BUILD_RESERVATION_INVALID', 'reservation must match the current worker, profile, attempt and generation');
    await pool.query(`UPDATE execution_reservations SET profile=$2 WHERE id=$1::uuid`, [reservationId, buildProfile]);
    await settleAndReleaseUnlaunchedBuild(reservationFixture, 'host-auth-reservation');

    const workerLeaseFixture = await createBuildFixture('int main(){return 5;}\n', 'host-auth-worker-lease-expired');
    const workerLeaseClaim = await unary(grpcClient, 'claimBuildAttempt', {
      connection: registerAck.registered.connection,
      attempt: { executionId: workerLeaseFixture.executionId, buildJobId: workerLeaseFixture.buildJobId, attemptId: workerLeaseFixture.attemptId, fencingGeneration: '1' },
      requestId: 'host-auth-worker-lease-claim', idempotencyKey: 'host-auth-worker-lease-claim', targetProfile: buildProfile,
    });
    await pool.query(`UPDATE worker_registrations SET "ownerLeaseUntil"=now()-interval '1 second' WHERE "workerId"='grpc-test-worker'`);
    const expiredWorkerLease = await authorizeWorkspace(hostPrincipal, { ...authBody, requestId: 'host-workspace-expired-worker-lease', executionId: workerLeaseFixture.executionId, buildJobId: workerLeaseFixture.buildJobId, buildAttemptId: workerLeaseFixture.attemptId, leaseId: workerLeaseClaim.leaseId, leaseToken: workerLeaseClaim.leaseToken }, hostAgentSettings);
    assert.equal(expiredWorkerLease.decisionCode, 'WORKER_OWNER_LEASE_EXPIRED', 'Host Agent cannot act for a Worker with expired Backend ownership lease');
    await pool.query(`UPDATE worker_registrations SET "ownerLeaseUntil"=now()+interval '5 minutes' WHERE "workerId"='grpc-test-worker'`);
    await settleAndReleaseUnlaunchedBuild(workerLeaseFixture, 'host-auth-worker-lease');

    const restartBoot = hostBoot1; const restartInstance = randomUUID();
    await registerHostAgent(hostPrincipal, { requestId: 'host-register-restart', agentInstanceId: restartInstance, hostBootId: restartBoot }, hostAgentSettings);
    await pool.query(`UPDATE host_agent_registrations SET "leaseUntil"=now()-interval '1 second' WHERE "stableHostIdentity"=$1`, [hostId]);
    const activeHost2 = await activateHostAgent(hostPrincipal, { requestId: 'host-activate-restart', agentInstanceId: restartInstance, hostBootId: restartBoot, expectedFencingEpoch: '1', reconciliationReady: true }, hostAgentSettings);
    assert.equal(activeHost2.fencingEpoch, '2', 'a new process/boot identity becomes active only after prior incarnation lease expires');
    await assert.rejects(heartbeatHostAgent(hostPrincipal, { agentInstanceId: hostInstance1, hostBootId: hostBoot1, fencingEpoch: '1', sequence: '1' }, hostAgentSettings), error => error instanceof HostAgentError && error.code === 'STALE_AGENT_INSTANCE');
    await heartbeatHostAgent(hostPrincipal, { agentInstanceId: restartInstance, hostBootId: restartBoot, fencingEpoch: '2', sequence: '1' }, hostAgentSettings);
    await assert.rejects(activateHostAgent(hostPrincipal, { requestId: 'host-activate-stale', agentInstanceId: restartInstance, hostBootId: restartBoot, expectedFencingEpoch: '1', reconciliationReady: true }, hostAgentSettings), error => error instanceof HostAgentError && error.code === 'FENCING_EPOCH_MISMATCH');
    const rebootId = randomUUID(); const rebootInstance = randomUUID();
    await registerHostAgent(hostPrincipal, { requestId: 'host-register-reboot', agentInstanceId: rebootInstance, hostBootId: rebootId }, hostAgentSettings);
    await pool.query(`UPDATE host_agent_registrations SET "leaseUntil"=now()-interval '1 second' WHERE "stableHostIdentity"=$1`, [hostId]);
    const activeAfterReboot = await activateHostAgent(hostPrincipal, { requestId: 'host-activate-reboot', agentInstanceId: rebootInstance, hostBootId: rebootId, expectedFencingEpoch: '2', reconciliationReady: true }, hostAgentSettings);
    assert.equal(activeAfterReboot.fencingEpoch, '3', 'host reboot requires a new boot identity and a new monotonic fencing epoch');
    const contenderA = randomUUID(); const contenderB = randomUUID();
    await registerHostAgent(hostPrincipal, { requestId: 'host-register-contender-a', agentInstanceId: contenderA, hostBootId: rebootId }, hostAgentSettings);
    await registerHostAgent(hostPrincipal, { requestId: 'host-register-contender-b', agentInstanceId: contenderB, hostBootId: rebootId }, hostAgentSettings);
    await pool.query(`UPDATE host_agent_registrations SET "leaseUntil"=now()-interval '1 second' WHERE "stableHostIdentity"=$1`, [hostId]);
    const concurrentActivation = await Promise.allSettled([
      activateHostAgent(hostPrincipal, { requestId: 'host-activate-contender-a', agentInstanceId: contenderA, hostBootId: rebootId, expectedFencingEpoch: '3', reconciliationReady: true }, hostAgentSettings),
      activateHostAgent(hostPrincipal, { requestId: 'host-activate-contender-b', agentInstanceId: contenderB, hostBootId: rebootId, expectedFencingEpoch: '3', reconciliationReady: true }, hostAgentSettings),
    ]);
    assert.equal(concurrentActivation.filter(result => result.status === 'fulfilled').length, 1, 'concurrent activation serializes to exactly one Active incarnation');
    assert.equal(concurrentActivation.filter(result => result.status === 'rejected' && result.reason.code === 'FENCING_EPOCH_MISMATCH').length, 1, 'losing activation observes the committed fencing epoch');
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM host_agent_incarnations WHERE "hostId"=$1 AND status='ACTIVE'`, [hostId])).rows[0].count, 1, 'partial unique index enforces one Active incarnation per host');
    const activeContender = concurrentActivation.find(result => result.status === 'fulfilled').value;
    const hostFenceGrant = await createJhlp2Fixture('host-fence-vs-consume', activeContender);
    const replacementInstance = randomUUID();
    await registerHostAgent(hostPrincipal, { requestId: 'jhlp2-host-fence-replacement-register', agentInstanceId: replacementInstance, hostBootId: activeContender.hostBootId }, hostAgentSettings);
    const hostFenceBarrier = await pool.connect();
    let hostFenceActivation;
    let hostFenceConsumePromise;
    let hostFenceActivationState = { state: 'PENDING' };
    let hostFenceConsumeState = { state: 'PENDING' };
    try {
      await hostFenceBarrier.query('BEGIN');
      await hostFenceBarrier.query('SELECT "stableHostIdentity" FROM host_agent_registrations WHERE "stableHostIdentity"=$1 FOR UPDATE', [hostId]);
      await hostFenceBarrier.query('UPDATE host_agent_registrations SET "leaseUntil"=clock_timestamp()-interval \'1 second\' WHERE "stableHostIdentity"=$1', [hostId]);
      hostFenceActivation = activateHostAgent(hostPrincipal, { requestId: 'jhlp2-host-fence-replacement-activate', agentInstanceId: replacementInstance,
        hostBootId: activeContender.hostBootId, expectedFencingEpoch: activeContender.fencingEpoch, reconciliationReady: true }, hostAgentSettings);
      // Observe rejection immediately while preserving the original promise.
      void hostFenceActivation.then(
        value => {
          hostFenceActivationState = {
            state: 'FULFILLED',
            fencingEpoch: value.fencingEpoch,
          };
        },
        error => {
          hostFenceActivationState = {
            state: 'REJECTED',
            name: error.name,
            code: error.code ?? null,
          };
        },
      );
      await waitForBlockedQuery('%host_agent_registrations%', 1, 'replacement Host Agent activation');
      hostFenceConsumePromise = hostApiPost('host-agent', consumePath(hostFenceGrant.issued.grantId), hostFenceGrant.consumeBody);
      void hostFenceConsumePromise.then(
        value => {
          hostFenceConsumeState = {
            state: 'FULFILLED',
            status: value.status,
            error: value.body?.error ?? null,
          };
        },
        error => {
          hostFenceConsumeState = {
            state: 'REJECTED',
            name: error.name,
            code: error.code ?? null,
          };
        },
      );
      try {
        await waitForBlockedQuery('%host_agent_registrations%', 2, 'Host activation and consume authority queue');
      } catch (barrierError) {
        console.log('# HOST_FENCE_DIAGNOSTICS_BEGIN');

        console.log('# HOST_FENCE_PROMISE_STATES', JSON.stringify({
          activation: hostFenceActivationState,
          consume: hostFenceConsumeState,
        }));

        console.log('# HOST_FENCE_POOL_STATE', JSON.stringify({
          totalCount: pool.totalCount,
          idleCount: pool.idleCount,
          waitingCount: pool.waitingCount,
        }));

        try {
          const activity = await pool.query(`
            SELECT
              pid,
              state,
              wait_event_type,
              wait_event,
              pg_blocking_pids(pid) AS blocking_pids,
              EXTRACT(EPOCH FROM
                (clock_timestamp() - xact_start)
              ) AS transaction_age_seconds,
              CASE
                WHEN query ILIKE '%host_agent_registrations%'
                  THEN 'HOST_REGISTRATION'
                WHEN query ILIKE '%worker_registrations%'
                  THEN 'WORKER_REGISTRATION'
                WHEN query ILIKE '%interactive_executions%'
                  THEN 'PARENT_EXECUTION'
                WHEN query ILIKE '%build_jobs%'
                  THEN 'BUILD_JOB'
                WHEN query ILIKE '%build_attempts%'
                  THEN 'BUILD_ATTEMPT'
                WHEN query ILIKE '%execution_reservations%'
                  THEN 'RESERVATION'
                WHEN query ILIKE '%host_agent_certificates%'
                  THEN 'HOST_CERTIFICATE'
                WHEN query ILIKE '%host_agent_incarnations%'
                  THEN 'HOST_INCARNATION'
                WHEN query ILIKE '%host_workspace_authorizations%'
                  THEN 'WORKSPACE_AUTHORIZATION'
                WHEN query ILIKE '%host_launch_grants%'
                  THEN 'HOST_LAUNCH_GRANT'
                ELSE 'OTHER'
              END AS query_category
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid()
            ORDER BY xact_start NULLS LAST
          `);

          console.log(
            '# HOST_FENCE_ACTIVITY',
            JSON.stringify(activity.rows)
          );

          const locks = await pool.query(`
            SELECT
              l.pid,
              l.locktype,
              l.mode,
              l.granted,
              l.relation::regclass::text AS relation,
              l.page,
              l.tuple,
              l.transactionid::text AS transaction_id,
              pg_blocking_pids(l.pid) AS blocking_pids
            FROM pg_locks l
            JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE a.datname = current_database()
              AND l.pid <> pg_backend_pid()
              AND (
                NOT l.granted
                OR cardinality(pg_blocking_pids(l.pid)) > 0
                OR l.pid IN (
                  SELECT unnest(pg_blocking_pids(pid))
                  FROM pg_stat_activity
                  WHERE datname = current_database()
                )
              )
            ORDER BY l.pid, l.granted, l.locktype
          `);

          console.log(
            '# HOST_FENCE_LOCK_GRAPH',
            JSON.stringify(locks.rows)
          );
        } catch (diagnosticError) {
          console.log(
            '# HOST_FENCE_DIAGNOSTIC_ERROR',
            JSON.stringify({
              name: diagnosticError.name,
              code: diagnosticError.code ?? null,
            })
          );
        }

        console.log('# HOST_FENCE_DIAGNOSTICS_END');

        throw barrierError;
      }
      await hostFenceBarrier.query('COMMIT');
      const activated = await hostFenceActivation;
      const deniedConsume = await hostFenceConsumePromise;
      assert.equal(activated.fencingEpoch, (BigInt(activeContender.fencingEpoch) + 1n).toString(), 'replacement incarnation fences the previous epoch');
      assert.equal(deniedConsume.status, 409);
      assert.equal(deniedConsume.body.error, 'STALE_AGENT_INSTANCE', 'Host activation queued first prevents fresh consume');
      assert.deepEqual((await pool.query('SELECT status::text AS status, "consumeReceiptId", "consumeRequestId" FROM host_launch_grants WHERE id=$1::uuid', [hostFenceGrant.issued.grantId])).rows[0],
        { status: 'ISSUED', consumeReceiptId: null, consumeRequestId: null }, 'fenced fresh consume creates no receipt');
      const staleHistoryReplay = await hostApiPost('host-agent', consumePath(issued.grantId), consumeBody);
      assert.equal(staleHistoryReplay.status, 409, 'a superseded incarnation cannot retrieve a historical receipt');
      assert.equal(staleHistoryReplay.body.error, 'STALE_AGENT_INSTANCE');
      assert.equal((await pool.query('SELECT "consumeReceiptId"::text AS "consumeReceiptId" FROM host_launch_grants WHERE id=$1::uuid', [issued.grantId])).rows[0].consumeReceiptId,
        committedReceipt.receiptId, 'fenced replay does not change the original receipt');
    } finally {
      await hostFenceBarrier.query('ROLLBACK').catch(() => {});
      hostFenceBarrier.release();

      // Never tear down the database with race operations still running.
      await Promise.allSettled(
        [hostFenceActivation, hostFenceConsumePromise]
          .filter(promise => promise !== undefined)
      );
    }
    await settleAndReleaseUnlaunchedBuild(hostFenceGrant.fixture, 'jhlp2-host-fence-vs-consume');
    console.log('# TASK_62.2-6B_JHLP2_COVERAGE_EXECUTED');
    const tlsRegisterBody = { requestId: 'tls-host-register', agentInstanceId: randomUUID(), hostBootId: randomUUID() };
    const tlsRegistered = await hostApiPost('host-agent', '/internal/host-agent/v1/registration/register', tlsRegisterBody);
    assert.equal(tlsRegistered.status, 200, 'dedicated Host Agent HTTPS listener accepts provisioned client certificate');
    assert.equal(tlsRegistered.body.data.state, 'REGISTERED');
    const beforeWrongSan = Number((await pool.query(`SELECT count(*)::int AS count FROM host_agent_incarnations WHERE "registrationRequestId"='tls-host-register-wrong-san'`)).rows[0].count);
    const wrongSan = await hostApiPost('host-wrong', '/internal/host-agent/v1/registration/register', { requestId: 'tls-host-register-wrong-san', agentInstanceId: randomUUID(), hostBootId: randomUUID() });
    assert.equal(wrongSan.status, 403, 'trusted certificate with wrong URI SAN is rejected before the handler');
    assert.equal(Number((await pool.query(`SELECT count(*)::int AS count FROM host_agent_incarnations WHERE "registrationRequestId"='tls-host-register-wrong-san'`)).rows[0].count), beforeWrongSan, 'wrong SAN does not reach registration persistence');
    let wrongEku;
    try { wrongEku = await hostApiPost('host-wrong-eku', '/internal/host-agent/v1/registration/register', { requestId: 'tls-host-register-wrong-eku', agentInstanceId: randomUUID(), hostBootId: randomUUID() }); }
    catch (error) { assert.match(String(error.code ?? error.message), /CERT|TLS|SSL|ECONNRESET/i); wrongEku = { status: 403 }; }
    assert.equal(wrongEku.status, 403, 'client certificate without explicit clientAuth EKU is rejected');
    const untrustedHostCertificate = new X509Certificate(
      await readFile(certPaths['host-untrusted.pem'])
    );

    const trustedHostAuthority = new X509Certificate(
      await readFile(certPaths['host-ca.pem'])
    );

    const untrustedHostAuthority = new X509Certificate(
      await readFile(certPaths['other-ca.pem'])
    );

    assert.equal(
      untrustedHostCertificate.verify(untrustedHostAuthority.publicKey),
      true,
      'untrusted fixture must be signed by the separate CA'
    );

    assert.equal(
      untrustedHostCertificate.verify(trustedHostAuthority.publicKey),
      false,
      'untrusted fixture must not be signed by the trusted Host Agent CA'
    );

    const untrustedHostRequest = {
      requestId: 'tls-host-register-untrusted',
      agentInstanceId: randomUUID(),
      hostBootId: randomUUID(),
    };

    const readUntrustedRegistrationCount = async () => (
      await pool.query(`
        SELECT count(*)::int AS count
        FROM host_agent_incarnations
        WHERE "registrationRequestId" = $1
          OR "agentInstanceId" = $2::uuid
      `, [
        untrustedHostRequest.requestId,
        untrustedHostRequest.agentInstanceId
      ])
    ).rows[0].count;

    assert.equal(await readUntrustedRegistrationCount(), 0);

    const untrustedTlsErrors = [];

    let untrustedHttpRequests = 0;

    const observeUntrustedTlsError = error => {
      untrustedTlsErrors.push({
        code: error.code ?? null,
        message: error.message,
      });
    };

    const observeUntrustedHttpRequest = () => {
      untrustedHttpRequests += 1;
    };

    hostAgentServer.on('tlsClientError', observeUntrustedTlsError);
    hostAgentServer.on('request', observeUntrustedHttpRequest);

    try {
      await assert.rejects(
        hostApiPost(
          'host-untrusted',
          '/internal/host-agent/v1/registration/register',
          untrustedHostRequest
        ),
        error =>
          error.code === 'ECONNRESET' ||
          /certificate|alert|tls|ssl/i.test(
            String(error.code ?? error.message)
          ),
        'untrusted Host Agent CA must be rejected at the TLS transport boundary'
      );
    } finally {
      hostAgentServer.removeListener(
        'tlsClientError', observeUntrustedTlsError
      );
      hostAgentServer.removeListener(
        'request', observeUntrustedHttpRequest
      );
    }

    assert.ok(
      untrustedTlsErrors.length > 0,
      'Backend must observe a TLS client error during the rejected connection'
    );

    assert.equal(
      untrustedHttpRequests,
      0,
      'untrusted certificate must not reach HTTP request handling'
    );

    assert.equal(
      await readUntrustedRegistrationCount(),
      0,
      'untrusted certificate must not create registration persistence'
    );

    const trustedAfterUntrusted = await hostApiPost(
      'host-agent',
      '/internal/host-agent/v1/registration/register',
      tlsRegisterBody
    );

    assert.equal(
      trustedAfterUntrusted.status,
      200,
      'trusted client remains functional after untrusted TLS rejection'
    );

    assert.deepEqual(
      trustedAfterUntrusted.body.data,
      tlsRegistered.body.data,
      'trusted registration replay remains stable after TLS rejection'
    );
    await pool.query(`UPDATE host_agent_certificates SET status='REVOKED', "revokedAt"=now() WHERE fingerprint=$1`, [hostCertificateFingerprint]);
    const revokedCert = await hostApiPost('host-agent', '/internal/host-agent/v1/registration/register', { requestId: 'tls-host-register-revoked', agentInstanceId: randomUUID(), hostBootId: randomUUID() });
    assert.equal(revokedCert.status, 403, 'database-revoked certificate is denied after trusted TLS handshake');
    const rollbackFixture = await createBuildFixture('int main(){return 9;}\n', 'rollback');
    await pool.query(`CREATE FUNCTION test_reject_build_claim_job_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id='${rollbackFixture.buildJobId}'::uuid AND NEW.status='RUNNING' THEN RAISE EXCEPTION 'forced claim transaction rollback'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER test_reject_build_claim_job_update BEFORE UPDATE ON build_jobs FOR EACH ROW EXECUTE FUNCTION test_reject_build_claim_job_update();`);
    await assert.rejects(unary(grpcClient, 'claimBuildAttempt', {
      connection: registerAck.registered.connection,
      attempt: { executionId: rollbackFixture.executionId, buildJobId: rollbackFixture.buildJobId, attemptId: rollbackFixture.attemptId, fencingGeneration: '1' },
      requestId: 'claim-rollback', idempotencyKey: 'claim-rollback-idem', targetProfile: buildProfile,
    }), error => error.code === status.INTERNAL, 'forced downstream write error aborts the durable claim transaction');
    assert.equal(await client.executionReservation.count({ where: { buildAttemptId: rollbackFixture.attemptId } }), 0,
      'transaction rollback removes the tentative reservation');
    const rolledBackAttempt = await client.buildAttempt.findUnique({ where: { id: rollbackFixture.attemptId } });
    assert.equal(rolledBackAttempt.claimIdempotencyDigest, null);
    assert.equal(rolledBackAttempt.workerId, null, 'transaction rollback removes tentative worker assignment');
    await pool.query('DROP TRIGGER test_reject_build_claim_job_update ON build_jobs; DROP FUNCTION test_reject_build_claim_job_update();');

    const immutableSource = '#include <iostream>\nint main(){ std::cout << "accepted source"; }\n';
    const buildFixture = await createBuildFixture(immutableSource, 'primary');
    const buildRequest = (overrides = {}) => ({
      connection: registerAck.registered.connection,
      attempt: { executionId: buildFixture.executionId, buildJobId: buildFixture.buildJobId, attemptId: buildFixture.attemptId, fencingGeneration: '1' },
      requestId: 'build-claim-request-1', idempotencyKey: 'build-claim-idempotency-1', targetProfile: buildProfile,
      ...overrides,
    });
    const shutdownGateFixture = await createBuildFixture('int main(){return 0;}\n', 'shutdown-gate');
    const shutdownHandlers = workerGatewayHandlers(
      { trustDomain: 'test.local', backendInstanceId: 'backend-grpc-test', leaseSeconds: 60, db: client },
      { enabled: true, accepting: () => false, tokenHmacKey: buildTokenKey, tokenKeyVersion: 'test-v1', leaseSeconds: 120, maxSourceBytes: 65536, db: client },
    );
    const shutdownClaimError = await new Promise(resolve => shutdownHandlers.claimBuildAttempt({ request: {
      connection: registerAck.registered.connection,
      attempt: { executionId: shutdownGateFixture.executionId, buildJobId: shutdownGateFixture.buildJobId, attemptId: shutdownGateFixture.attemptId, fencingGeneration: '1' },
      requestId: 'claim-after-drain-start', idempotencyKey: 'claim-after-drain-start', targetProfile: buildProfile,
    } }, error => resolve(error)));
    assert.equal(shutdownClaimError.code, status.UNAVAILABLE, 'shutdown closes Build admission before draining Control streams');
    assert.equal(await client.executionReservation.count({ where: { buildAttemptId: shutdownGateFixture.attemptId } }), 0,
      'a claim rejected by the shutdown gate creates no reservation');
    const [claimA, claimB] = await Promise.all([
      unary(grpcClient, 'claimBuildAttempt', buildRequest()),
      unary(grpcClient, 'claimBuildAttempt', buildRequest()),
    ]);
    assert.equal(claimA.disposition, 'CLAIMED', 'first concurrent request acquires the durable claim');
    assert.equal(claimB.disposition, 'CLAIMED', 'same concurrent idempotent request safely replays the grant');
    assert.equal(claimA.leaseId, claimB.leaseId);
    assert.equal(claimA.leaseToken, claimB.leaseToken, 'lost response replay reproduces the same HMAC lease token');
    assert.equal(claimA.runtimeIdentity, `build:${buildFixture.attemptId}:1`, 'runtime identity is fixed per attempt generation');
    const durableClaimMaterial = await client.buildAttempt.findUnique({ where: { id: buildFixture.attemptId }, select: {
      leaseTokenDigest: true, leaseTokenKeyVersion: true,
    } });
    assert.equal(durableClaimMaterial.leaseTokenKeyVersion, 'test-v1');
    assert.deepEqual(Buffer.from(durableClaimMaterial.leaseTokenDigest), createHash('sha256').update(claimA.leaseToken).digest(),
      'only a one-way digest of the reproducible token is stored in PostgreSQL');
    assert.equal(await client.executionReservation.count({ where: { buildAttemptId: buildFixture.attemptId, status: 'CLAIMED' } }), 1,
      'concurrent duplicate claims create exactly one live capacity reservation');
    await withExecutionTransaction(client, async tx => {
      const parent = await lockParentGate(tx, buildFixture.executionId, 'UPDATE');
      const job = await lockBuildJob(tx, parent, buildFixture.buildJobId, 'UPDATE');
      const attempt = await lockBuildAttempt(tx, parent, job, buildFixture.attemptId, 'UPDATE');
      const reservation = await lockBuildReservation(tx, parent, job, attempt, {
        reservationId: attempt.currentReservationId,
        workerId: 'grpc-test-worker', profile: buildProfile, allowedStatuses: ['CLAIMED'],
      });
      assert.equal(reservation?.id, attempt.currentReservationId,
        'transaction primitives lock and validate Parent → BuildJob → BuildAttempt → Reservation');
    });
    await assert.rejects(withExecutionTransaction(client, async tx => {
      const parent = await lockParentGate(tx, buildFixture.executionId, 'UPDATE');
      const job = await lockBuildJob(tx, parent, buildFixture.buildJobId, 'UPDATE');
      const attempt = await lockBuildAttempt(tx, parent, job, buildFixture.attemptId, 'UPDATE');
      await lockBuildReservation(tx, parent, job, attempt, {
        reservationId: randomUUID(), workerId: 'grpc-test-worker', profile: buildProfile, allowedStatuses: ['CLAIMED'],
      });
    }), /BUILD_RESERVATION_NOT_FOUND/, 'missing reservation fails closed within the same lock chain');
    assert.equal((await client.buildJob.findUnique({ where: { id: buildFixture.buildJobId } })).status, 'RUNNING',
      'claim advances only logical BuildJob state and does not report successful build');
    const changedPayload = await unary(grpcClient, 'claimBuildAttempt', buildRequest({ targetProfile: 'other-profile' }));
    assert.equal(changedPayload.disposition, 'CONFLICT', 'reusing one idempotency key with changed payload conflicts');
    assert.equal(changedPayload.safeErrorCode, 'IDEMPOTENCY_KEY_PAYLOAD_CONFLICT');
    const sameWorkerReattach = await unary(grpcClient, 'claimBuildAttempt', buildRequest({
      requestId: 'build-claim-reattach', idempotencyKey: 'build-claim-reattach-key',
    }));
    assert.equal(sameWorkerReattach.disposition, 'ALREADY_CLAIMED');
    assert.equal(sameWorkerReattach.leaseToken, claimA.leaseToken, 'only the same worker boot can reattach to an existing grant');

    // A deterministic two-transaction barrier proves Stop waits behind an
    // authorization-style transaction holding the common Parent-first chain.
    const stopRaceFixture = await createBuildFixture('int main(){return 0;}\n', 'stop-vs-authorize');
    let authorizationLocked;
    const authorizationLockedPromise = new Promise(resolve => { authorizationLocked = resolve; });
    let releaseAuthorization;
    const authorizationRelease = new Promise(resolve => { releaseAuthorization = resolve; });
    const authorizationTx = withExecutionTransaction(client, async tx => {
      const parent = await lockParentGate(tx, stopRaceFixture.executionId, 'UPDATE');
      const job = await lockBuildJob(tx, parent, stopRaceFixture.buildJobId, 'UPDATE');
      await lockBuildAttempt(tx, parent, job, stopRaceFixture.attemptId, 'UPDATE');
      authorizationLocked();
      await authorizationRelease;
      return 'AUTHORIZATION_COMMITTED';
    });
    await authorizationLockedPromise;
    let stopCommitted = false;
    const stopTx = withExecutionTransaction(client, tx => closeParentGate(tx, {
      executionId: stopRaceFixture.executionId,
      cancellationId: `stop-vs-authorize-${randomUUID()}`,
      requestedCause: 'USER_STOP', eventId: `stop-vs-authorize-event-${randomUUID()}`,
    })).then(value => { stopCommitted = true; return value; });
    const lockWaitDeadline = Date.now() + 10_000;
    let stopIsWaiting = false;
    while (Date.now() < lockWaitDeadline) {
      const waiting = await pool.query(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query ILIKE '%interactive_executions%'
      ) AS waiting`);
      if (waiting.rows[0].waiting) { stopIsWaiting = true; break; }
      await delay(25);
    }
    assert.equal(stopIsWaiting, true, 'PostgreSQL reports Stop blocked on the held Parent gate lock');
    assert.equal(stopCommitted, false, 'Stop cannot commit while authorization owns the Parent lock');
    releaseAuthorization();
    assert.equal(await authorizationTx, 'AUTHORIZATION_COMMITTED');
    await stopTx;
    assert.ok((await client.interactiveExecution.findUnique({ where: { id: stopRaceFixture.executionId },
      select: { gateClosedAt: true } })).gateClosedAt, 'Stop closes the Parent after the protected transaction commits');
    grpcSecondClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, secondWorkerKey, secondWorkerCert));
    const secondWorkerStream = grpcSecondClient.control();
    const secondWorkerRegistered = nextFrame(secondWorkerStream);
    secondWorkerStream.write({ protocolMajor: 1, eventId: 'grpc-register-worker-2', register: {
      workerId: 'grpc-test-worker-2', bootId: 'grpc-boot-2', pool: 'BUILD', stableHostIdentity: 'grpc-test-host-2', profile: buildProfile,
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp.gcc14'], capacity: { maxSlots: 1, activeSlots: 0 },
      requestId: 'grpc-register-worker-2',
    } });
    let secondWorkerAck = await secondWorkerRegistered;
    const goWorkerFixture = await createBuildFixture('int main(){return 42;}\n', 'fake-go-worker');
    // Exercise the canonical generated Go gRPC client against this live Backend,
    // including mTLS registration, idempotent claim, renewal and source digest verification.
    secondWorkerStream.end();
    const fakeWorkerBinary = path.join(certDir, 'fake-build-worker');
    execFileSync('go', ['build', '-o', fakeWorkerBinary, './cmd/fake-build-worker'], {
      cwd: path.resolve(process.cwd(), '../sandbox/worker'),
      env: { ...process.env, GOCACHE: path.join(certDir, 'go-cache') },
      stdio: 'pipe', timeout: 120000,
    });
    const fakeWorkerOutput = await new Promise((resolve, reject) => {
      const child = spawn(fakeWorkerBinary, [
      '--target', `127.0.0.1:${grpcPort}`, '--ca', certPaths['ca.pem'], '--cert', certPaths['client-two.pem'], '--key', certPaths['client-two.key'],
      '--worker-id', 'grpc-test-worker-2', '--boot-id', 'grpc-boot-go', '--host-id', 'grpc-test-host-2',
      '--profile', buildProfile, '--capability', 'cpp.gcc14', '--execution-id', goWorkerFixture.executionId,
      '--build-job-id', goWorkerFixture.buildJobId, '--attempt-id', goWorkerFixture.attemptId, '--generation', '1',
      '--idempotency-key', 'fake-go-worker-idempotency', '--target-profile', buildProfile,
      '--source-ref', `interactive-execution:${goWorkerFixture.executionId}`,
      '--expected-sha256', goWorkerFixture.sourceDigest.toString('hex'),
      ], { cwd: path.resolve(process.cwd(), '../sandbox/worker'), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timeout = setTimeout(() => child.kill('SIGKILL'), 30000);
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.once('error', error => { clearTimeout(timeout); reject(error); });
      child.once('close', code => {
        clearTimeout(timeout);
        if (code !== 0) reject(new Error(`fake Go Worker exited ${code}: ${stderr.trim()}`));
        else resolve(stdout);
      });
    });
    const fakeWorkerResult = JSON.parse(fakeWorkerOutput.trim());
    assert.deepEqual(fakeWorkerResult, {
      registered: true, claimDisposition: 'CLAIMED', replaySameGrant: true, renewed: true,
      sourceSha256: goWorkerFixture.sourceDigest.toString('hex'), sourceBytes: Buffer.byteLength(goWorkerFixture.sourceCode), language: 'cpp',
    }, 'generated Go Worker client completes the Build control protocol without running source');
    const goClaimState = await client.buildAttempt.findUnique({ where: { id: goWorkerFixture.attemptId }, select: { workerId: true, workerBootId: true, settlementStatus: true } });
    assert.deepEqual(goClaimState, { workerId: 'grpc-test-worker-2', workerBootId: 'grpc-boot-go', settlementStatus: 'PENDING' },
      'Go Worker claim is durable but does not execute or settle the Build');
    await settleAndReleaseUnlaunchedBuild(goWorkerFixture, 'fake-go-worker');
    await delay(20);
    grpcSecondClient.close();
    grpcSecondClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, secondWorkerKey, secondWorkerCert));
    const reRegisteredSecondStream = grpcSecondClient.control();
    const reRegisteredSecondFrame = nextFrame(reRegisteredSecondStream);
    reRegisteredSecondStream.write({ protocolMajor: 1, eventId: 'grpc-register-worker-2-after-go', register: {
      workerId: 'grpc-test-worker-2', bootId: 'grpc-boot-2-node', pool: 'BUILD', stableHostIdentity: 'grpc-test-host-2', profile: buildProfile,
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp.gcc14'], capacity: { maxSlots: 1, activeSlots: 0 },
      requestId: 'grpc-register-worker-2-after-go',
    } });
    secondWorkerAck = await reRegisteredSecondFrame;
    const competingFixture = await createBuildFixture('int main(){return 10;}\n', 'two-worker-race');
    const [primaryRace, secondaryRace] = await Promise.all([
      unary(grpcClient, 'claimBuildAttempt', {
        connection: registerAck.registered.connection,
        attempt: { executionId: competingFixture.executionId, buildJobId: competingFixture.buildJobId, attemptId: competingFixture.attemptId, fencingGeneration: '1' },
        requestId: 'two-worker-race-primary', idempotencyKey: 'two-worker-race-primary-key', targetProfile: buildProfile,
      }),
      unary(grpcSecondClient, 'claimBuildAttempt', {
        connection: secondWorkerAck.registered.connection,
        attempt: { executionId: competingFixture.executionId, buildJobId: competingFixture.buildJobId, attemptId: competingFixture.attemptId, fencingGeneration: '1' },
        requestId: 'two-worker-race-secondary', idempotencyKey: 'two-worker-race-secondary-key', targetProfile: buildProfile,
      }),
    ]);
    const raceGrants = [primaryRace, secondaryRace].filter(result => result.disposition === 'CLAIMED');
    assert.equal(raceGrants.length, 1, 'two Workers concurrently competing for one attempt produce exactly one durable grant');
    assert.equal(await client.executionReservation.count({ where: { buildAttemptId: competingFixture.attemptId, status: 'CLAIMED' } }), 1,
      'concurrent cross-worker claim creates exactly one live reservation');
    const competingAttempt = await client.buildAttempt.findUnique({ where: { id: competingFixture.attemptId }, select: { workerId: true } });
    assert.ok(['grpc-test-worker', 'grpc-test-worker-2'].includes(competingAttempt.workerId));
    if (primaryRace.disposition !== 'CLAIMED') assert.equal(primaryRace.leaseToken, '', 'losing Worker receives no lease token');
    if (secondaryRace.disposition !== 'CLAIMED') assert.equal(secondaryRace.leaseToken, '', 'losing Worker receives no lease token');
    await settleAndReleaseUnlaunchedBuild(competingFixture, 'two-worker-race');
    const deadlineFixture = await createBuildFixture('int main(){return 0;}\n', 'deadline', { deadlineOffsetMs: -1000 });
    const expiredParentClaim = await unary(grpcSecondClient, 'claimBuildAttempt', {
      connection: secondWorkerAck.registered.connection,
      attempt: { executionId: deadlineFixture.executionId, buildJobId: deadlineFixture.buildJobId, attemptId: deadlineFixture.attemptId, fencingGeneration: '1' },
      requestId: 'expired-parent-claim', idempotencyKey: 'expired-parent-claim-key', targetProfile: buildProfile,
    });
    assert.equal(expiredParentClaim.disposition, 'GATE_CLOSED', 'expired Parent/Build deadline prevents a claim');
    const ineligibleFixture = await createBuildFixture('int main(){return 3;}\n', 'ineligible');
    await client.buildJob.update({ where: { id: ineligibleFixture.buildJobId }, data: { status: 'PENDING' } });
    const ineligibleClaim = await unary(grpcSecondClient, 'claimBuildAttempt', {
      connection: secondWorkerAck.registered.connection,
      attempt: { executionId: ineligibleFixture.executionId, buildJobId: ineligibleFixture.buildJobId, attemptId: ineligibleFixture.attemptId, fencingGeneration: '1' },
      requestId: 'ineligible-claim', idempotencyKey: 'ineligible-claim-key', targetProfile: buildProfile,
    });
    assert.equal(ineligibleClaim.disposition, 'CONFLICT', 'only QUEUED BuildJobs are claimable');
    const profileFixture = await createBuildFixture('int main(){return 8;}\n', 'profile-mismatch');
    const profileMismatch = await unary(grpcSecondClient, 'claimBuildAttempt', {
      connection: secondWorkerAck.registered.connection,
      attempt: { executionId: profileFixture.executionId, buildJobId: profileFixture.buildJobId, attemptId: profileFixture.attemptId, fencingGeneration: '1' },
      requestId: 'profile-mismatch', idempotencyKey: 'profile-mismatch-key', targetProfile: 'linux-amd64-python312',
    });
    assert.equal(profileMismatch.disposition, 'CONFLICT', 'Worker and accepted target profile must match');
    assert.equal(profileMismatch.safeErrorCode, 'BUILD_PROFILE_MISMATCH');
    const capabilityFixture = await createBuildFixture('int main(){return 11;}\n', 'capability-mismatch');
    await client.buildJob.update({ where: { id: capabilityFixture.buildJobId }, data: {
      retryPolicy: { maxAttempts: 2, policyVersion: 'build-claim-test-v1', requiredCapabilities: ['compiler.experimental'] },
    } });
    const capabilityMismatch = await unary(grpcSecondClient, 'claimBuildAttempt', {
      connection: secondWorkerAck.registered.connection,
      attempt: { executionId: capabilityFixture.executionId, buildJobId: capabilityFixture.buildJobId, attemptId: capabilityFixture.attemptId, fencingGeneration: '1' },
      requestId: 'capability-mismatch', idempotencyKey: 'capability-mismatch-key', targetProfile: buildProfile,
    });
    assert.equal(capabilityMismatch.disposition, 'CONFLICT');
    assert.equal(capabilityMismatch.safeErrorCode, 'BUILD_CAPABILITY_MISMATCH');
    const buildDeadlineFixture = await createBuildFixture('int main(){return 12;}\n', 'build-deadline');
    await client.buildJob.update({ where: { id: buildDeadlineFixture.buildJobId }, data: { deadlineAt: new Date(Date.now() - 1000) } });
    const buildDeadline = await unary(grpcSecondClient, 'claimBuildAttempt', {
      connection: secondWorkerAck.registered.connection,
      attempt: { executionId: buildDeadlineFixture.executionId, buildJobId: buildDeadlineFixture.buildJobId, attemptId: buildDeadlineFixture.attemptId, fencingGeneration: '1' },
      requestId: 'build-deadline', idempotencyKey: 'build-deadline-key', targetProfile: buildProfile,
    });
    assert.equal(buildDeadline.disposition, 'GATE_CLOSED');
    assert.equal(buildDeadline.safeErrorCode, 'BUILD_DEADLINE_ELAPSED');
    const retryExhaustedFixture = await createBuildFixture('int main(){return 4;}\n', 'retry-exhausted');
    await client.buildJob.update({ where: { id: retryExhaustedFixture.buildJobId }, data: {
      retryBudget: 0, retryPolicy: { maxAttempts: 1, policyVersion: 'build-claim-test-v1' },
    } });
    const retryEvidenceId = `retry-exhausted-no-launch-${retryExhaustedFixture.attemptId}`;
    await client.runtimeSettlementEvidence.create({ data: {
      evidenceId: retryEvidenceId, executionId: retryExhaustedFixture.executionId, generation: 1n,
      buildAttemptId: retryExhaustedFixture.attemptId, noLaunchVerified: true, resourceCleanupVerified: true,
      evidenceDigest: Buffer.alloc(32, 0x61), settlement: 'SETTLED',
    } });
    await withExecutionTransaction(client, tx => settleAttemptFromEvidence(tx, {
      kind: 'BUILD', attemptId: retryExhaustedFixture.attemptId, evidenceId: retryEvidenceId,
    }));
    const retryAttemptId = randomUUID();
    await client.buildAttempt.create({ data: { id: retryAttemptId, buildJobId: retryExhaustedFixture.buildJobId, generation: 2n, settlementStatus: 'PENDING' } });
    await client.buildJob.update({ where: { id: retryExhaustedFixture.buildJobId }, data: { currentAttemptId: retryAttemptId, currentGeneration: 2n } });
    const retryExhausted = await unary(grpcSecondClient, 'claimBuildAttempt', {
      connection: secondWorkerAck.registered.connection,
      attempt: { executionId: retryExhaustedFixture.executionId, buildJobId: retryExhaustedFixture.buildJobId, attemptId: retryAttemptId, fencingGeneration: '2' },
      requestId: 'retry-budget-claim', idempotencyKey: 'retry-budget-claim-key', targetProfile: buildProfile,
    });
    assert.equal(retryExhausted.disposition, 'CONFLICT');
    assert.equal(retryExhausted.safeErrorCode, 'BUILD_RETRY_BUDGET_EXHAUSTED');
    const [authorizedReplay, competingWorker] = await Promise.all([
      unary(grpcClient, 'claimBuildAttempt', buildRequest()),
      unary(grpcSecondClient, 'claimBuildAttempt', buildRequest({ connection: secondWorkerAck.registered.connection, requestId: 'other-worker-claim' })),
    ]);
    assert.equal(authorizedReplay.disposition, 'CLAIMED');
    assert.equal(competingWorker.disposition, 'CONFLICT', 'a second Worker cannot claim or reattach to another Worker attempt');
    assert.equal(competingWorker.leaseToken, '', 'conflicting Worker never receives the existing lease token');
    const digestFixture = await createBuildFixture('immutable but mismatched', 'digest-mismatch', { corruptDigest: true });
    const digestClaim = await unary(grpcSecondClient, 'claimBuildAttempt', {
      connection: secondWorkerAck.registered.connection,
      attempt: { executionId: digestFixture.executionId, buildJobId: digestFixture.buildJobId, attemptId: digestFixture.attemptId, fencingGeneration: '1' },
      requestId: 'digest-claim', idempotencyKey: 'digest-claim-key', targetProfile: buildProfile,
    });
    await assert.rejects(unary(grpcSecondClient, 'fetchBuildInput', {
      connection: secondWorkerAck.registered.connection,
      attempt: { executionId: digestFixture.executionId, buildJobId: digestFixture.buildJobId, attemptId: digestFixture.attemptId, fencingGeneration: '1' },
      requestId: 'digest-fetch', leaseId: digestClaim.leaseId, leaseToken: digestClaim.leaseToken,
      sourceRef: `interactive-execution:${digestFixture.executionId}`,
    }), error => error.code === status.FAILED_PRECONDITION, 'inconsistent immutable snapshot digest is rejected');
    await settleAndReleaseUnlaunchedBuild(digestFixture, 'digest-test');
    const staleGeneration = await unary(grpcClient, 'claimBuildAttempt', buildRequest({
      attempt: { ...buildRequest().attempt, fencingGeneration: '2' }, idempotencyKey: 'stale-generation',
    }));
    assert.equal(staleGeneration.disposition, 'STALE');
    await assert.rejects(unary(grpcClient, 'claimBuildAttempt', buildRequest({
      attempt: { ...buildRequest().attempt, buildJobId: randomUUID() },
    })), error => error.code === status.NOT_FOUND, 'wrong buildJobId is rejected');
    await assert.rejects(unary(grpcClient, 'claimBuildAttempt', buildRequest({
      attempt: { ...buildRequest().attempt, executionId: randomUUID() },
    })), error => error.code === status.NOT_FOUND, 'wrong executionId is rejected');
    await assert.rejects(unary(grpcClient, 'claimBuildAttempt', buildRequest({
      attempt: { ...buildRequest().attempt, attemptId: randomUUID() },
    })), error => error.code === status.NOT_FOUND, 'wrong attemptId is rejected');

    const buildInputRequest = {
      connection: registerAck.registered.connection,
      attempt: buildRequest().attempt,
      requestId: 'fetch-build-input-1', leaseId: claimA.leaseId,
      sourceRef: `interactive-execution:${buildFixture.executionId}`, leaseToken: claimA.leaseToken,
    };
    const fetchedInput = await unary(grpcClient, 'fetchBuildInput', buildInputRequest);
    const fetchedInputAgain = await unary(grpcClient, 'fetchBuildInput', { ...buildInputRequest, requestId: 'fetch-build-input-2' });
    assert.deepEqual(Buffer.from(fetchedInput.source), Buffer.from(immutableSource), 'Build Worker receives exact accepted UTF-8 source bytes');
    assert.deepEqual(Buffer.from(fetchedInput.expectedSha256), buildFixture.sourceDigest, 'expected source SHA-256 matches the acceptance snapshot');
    assert.deepEqual(Buffer.from(fetchedInputAgain.source), Buffer.from(fetchedInput.source), 'repeated authorized fetch is immutable');
    assert.deepEqual(Buffer.from(fetchedInputAgain.immutableConfig), Buffer.from(fetchedInput.immutableConfig), 'configuration JSON is deterministic');
    assert.equal(fetchedInput.language, 'cpp');
    assert.deepEqual(JSON.parse(Buffer.from(fetchedInput.immutableConfig).toString('utf8')).artifact, {
      artifactId: buildFixture.artifactId, version: 1, objectKey: `artifacts/${buildFixture.executionId}/${buildFixture.attemptId}/payload`,
      manifestKey: `artifacts/${buildFixture.executionId}/${buildFixture.attemptId}/manifest`, platform: 'linux/amd64',
      abiProfile: 'gcc-14-linux-amd64', toolchainDigest: `sha256:${'a'.repeat(64)}`, runtimeDigest: `sha256:${'a'.repeat(64)}`,
    });
    const configJson = Buffer.from(fetchedInput.immutableConfig).toString('utf8');
    assert.doesNotMatch(configJson, /inputData|expectedOutput|testcase/i, 'Build input config does not expose testcase or hidden-test data');
    await assert.rejects(unary(grpcClient, 'fetchBuildInput', { ...buildInputRequest, sourceRef: 'interactive-execution:other' }),
      error => error.code === status.PERMISSION_DENIED, 'arbitrary source references are rejected');
    await assert.rejects(unary(grpcClient, 'fetchBuildInput', { ...buildInputRequest, leaseToken: 'wrong-token' }),
      error => error.code === status.PERMISSION_DENIED, 'wrong lease token is rejected');
    await assert.rejects(unary(grpcClient, 'fetchBuildInput', { ...buildInputRequest, leaseId: 'wrong-lease' }),
      error => error.code === status.PERMISSION_DENIED, 'wrong lease ID is rejected');

    const renewRequest = {
      connection: registerAck.registered.connection, attempt: buildRequest().attempt, requestId: 'build-renew-1',
      leaseId: claimA.leaseId, leaseToken: claimA.leaseToken, renewalSequence: '1',
    };
    const renewal1 = await unary(grpcClient, 'renewBuildLease', renewRequest);
    assert.equal(renewal1.disposition, 'CLAIMED');
    assert.equal((await unary(grpcClient, 'renewBuildLease', renewRequest)).leaseUntilUnixMs, renewal1.leaseUntilUnixMs,
      'identical renewal sequence is idempotent');
    const renewal2Request = { ...renewRequest, requestId: 'build-renew-2', renewalSequence: '2' };
    const renewal2 = await unary(grpcClient, 'renewBuildLease', renewal2Request);
    assert.ok(Number(renewal2.leaseUntilUnixMs) >= Number(renewal1.leaseUntilUnixMs));
    assert.equal((await unary(grpcClient, 'renewBuildLease', { ...renewal2Request, requestId: 'build-renew-stale', renewalSequence: '1' })).disposition,
      'STALE', 'lower renewal sequence is stale');
    assert.equal((await unary(grpcClient, 'renewBuildLease', { ...renewal2Request, requestId: 'build-renew-conflict' })).disposition,
      'CONFLICT', 'same renewal sequence with different request identity conflicts');
    await assert.rejects(unary(grpcClient, 'renewBuildLease', { ...renewal2Request, leaseToken: 'wrong-token', renewalSequence: '3' }),
      error => error.code === status.PERMISSION_DENIED, 'wrong renewal token is rejected');
    await assert.rejects(unary(grpcClient, 'renewBuildLease', { ...renewal2Request, leaseId: randomUUID(), renewalSequence: '3' }),
      error => error.code === status.PERMISSION_DENIED, 'wrong renewal lease ID is rejected');

    const capacityFixture = await createBuildFixture('int main(){return 0;}\n', 'capacity');
    const capacityResult = await unary(grpcClient, 'claimBuildAttempt', {
      connection: registerAck.registered.connection,
      attempt: { executionId: capacityFixture.executionId, buildJobId: capacityFixture.buildJobId, attemptId: capacityFixture.attemptId, fencingGeneration: '1' },
      requestId: 'capacity-claim', idempotencyKey: 'capacity-idempotency', targetProfile: buildProfile,
    });
    assert.equal(capacityResult.disposition, 'NO_CAPACITY', 'durable live reservation prevents overcommitting one worker slot');
    assert.equal(await client.executionReservation.count({ where: { buildAttemptId: capacityFixture.attemptId, status: { in: ['RESERVED', 'CLAIMED'] } } }), 0,
      'capacity rejection creates no reservation');

    const expiredLeaseFixture = await createBuildFixture('int main(){return 5;}\n', 'lease-expired');
    const secondWorkerId = secondWorkerAck.registered.connection.workerId;
    const secondLiveCount = await pool.query(
      `SELECT count(*)::int AS count FROM execution_reservations WHERE "workerId"=$1 AND pool='BUILD'::"WorkerPool" AND status IN ('RESERVED','CLAIMED')`,
      [secondWorkerId],
    );
    assert.equal(secondLiveCount.rows[0].count, 0,
      'second worker has no durable live reservation before stale observedCapacity check');
    const prevObservedRow = (await pool.query(
      'SELECT "resourceCapacity","observedCapacity" FROM worker_registrations WHERE "workerId"=$1',
      [secondWorkerId],
    )).rows[0];
    const staleMaxSlots = prevObservedRow.resourceCapacity.maxSlots;
    await pool.query(
      'UPDATE worker_registrations SET "observedCapacity"=$2::jsonb WHERE "workerId"=$1',
      [secondWorkerId, JSON.stringify({ ...(prevObservedRow.observedCapacity ?? {}), maxSlots: staleMaxSlots, activeSlots: staleMaxSlots })],
    );
    let expiredLeaseClaim;
    try {
      expiredLeaseClaim = await unary(grpcSecondClient, 'claimBuildAttempt', {
        connection: secondWorkerAck.registered.connection,
        attempt: { executionId: expiredLeaseFixture.executionId, buildJobId: expiredLeaseFixture.buildJobId, attemptId: expiredLeaseFixture.attemptId, fencingGeneration: '1' },
        requestId: 'lease-expired-claim', idempotencyKey: 'lease-expired-key', targetProfile: buildProfile,
      });
    } finally {
      await pool.query(
        'UPDATE worker_registrations SET "observedCapacity"=$2::jsonb WHERE "workerId"=$1',
        [secondWorkerId, prevObservedRow.observedCapacity === null ? null : JSON.stringify(prevObservedRow.observedCapacity)],
      );
    }
    assert.equal(expiredLeaseClaim.disposition, 'CLAIMED',
      'stale observedCapacity.activeSlots must not block claim when durable reservations are zero');
    await pool.query(`UPDATE build_attempts SET "leaseUntil"=clock_timestamp()-interval '1 second' WHERE id='${expiredLeaseFixture.attemptId}'`);
    await assert.rejects(unary(grpcSecondClient, 'renewBuildLease', {
      connection: secondWorkerAck.registered.connection,
      attempt: { executionId: expiredLeaseFixture.executionId, buildJobId: expiredLeaseFixture.buildJobId, attemptId: expiredLeaseFixture.attemptId, fencingGeneration: '1' },
      requestId: 'lease-expired-renew', leaseId: expiredLeaseClaim.leaseId, leaseToken: expiredLeaseClaim.leaseToken, renewalSequence: '1',
    }), error => error.code === status.FAILED_PRECONDITION, 'expired lease is not silently resurrected');
    assert.equal(await client.executionReservation.count({ where: { buildAttemptId: expiredLeaseFixture.attemptId, status: 'CLAIMED' } }), 1,
      'lease expiry does not release capacity without settlement evidence');
    await pool.query(`UPDATE build_attempts SET "fencedAt"=clock_timestamp() WHERE id='${expiredLeaseFixture.attemptId}'`);
    await assert.rejects(unary(grpcSecondClient, 'renewBuildLease', {
      connection: secondWorkerAck.registered.connection,
      attempt: { executionId: expiredLeaseFixture.executionId, buildJobId: expiredLeaseFixture.buildJobId, attemptId: expiredLeaseFixture.attemptId, fencingGeneration: '1' },
      requestId: 'lease-fenced-renew', leaseId: expiredLeaseClaim.leaseId, leaseToken: expiredLeaseClaim.leaseToken, renewalSequence: '1',
    }), error => error.code === status.FAILED_PRECONDITION, 'fenced attempt cannot renew');
    reRegisteredSecondStream.cancel();
    grpcSecondClient.close();
    let secondWorkerStatus;
    for (let attempt = 0; attempt < 100; attempt++) {
      secondWorkerStatus = (await pool.query(`SELECT "status"::text FROM worker_registrations WHERE "workerId"='grpc-test-worker-2'`)).rows[0]?.status;
      if (secondWorkerStatus === 'OFFLINE') break;
      await delay(10);
    }
    assert.equal(secondWorkerStatus, 'OFFLINE', 'closing the Worker transport records it offline');
    grpcSecondClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, secondWorkerKey, secondWorkerCert));
    const offlineFixture = await createBuildFixture('int main(){return 7;}\n', 'worker-offline');
    await assert.rejects(unary(grpcSecondClient, 'claimBuildAttempt', {
      connection: secondWorkerAck.registered.connection,
      attempt: { executionId: offlineFixture.executionId, buildJobId: offlineFixture.buildJobId, attemptId: offlineFixture.attemptId, fencingGeneration: '1' },
      requestId: 'offline-worker-claim', idempotencyKey: 'offline-worker-key', targetProfile: buildProfile,
    }), error => error.code === status.FAILED_PRECONDITION, 'offline Worker cannot claim a new Build attempt');

    // Simulate a Backend restart after the claim committed but before its response was observed.
    // The same Worker boot re-registers under a new Backend owner/epoch and reattaches to the fixed claim.
    const oldConnection = registerAck.registered.connection;
    grpcRestartServer = new grpc.Server({ 'grpc.max_receive_message_length': 1 << 20, 'grpc.max_send_message_length': 1 << 20 });
    grpcRestartServer.addService(gateway.service, workerGatewayHandlers(
      { trustDomain: 'test.local', backendInstanceId: 'backend-grpc-restarted', leaseSeconds: 60, db: client },
      { enabled: true, tokenHmacKey: buildTokenKey, tokenKeyVersion: 'test-v1', leaseSeconds: 120, maxSourceBytes: 65536, db: client },
    ));
    const restartedPort = await new Promise((resolve, reject) => grpcRestartServer.bindAsync('127.0.0.1:0',
      ServerCredentials.createSsl(caPem, [{ cert_chain: serverCert, private_key: serverKey }], true),
      (error, boundPort) => error ? reject(error) : resolve(boundPort)));
    grpcRestartClient = new gateway(`localhost:${restartedPort}`, grpc.credentials.createSsl(caPem, clientKey, clientCert));
    const competingStream = grpcRestartClient.control();
    const competingRegistration = new Promise(resolve => {
      competingStream.once('error', resolve);
      competingStream.once('end', () => resolve(new Error('second Backend unexpectedly acquired an unexpired Worker owner lease')));
    });
    competingStream.write({ protocolMajor: 1, eventId: 'grpc-register-competing-backend', register: {
      workerId: 'grpc-test-worker', bootId: 'grpc-boot-competing', pool: 'BUILD', stableHostIdentity: 'grpc-test-host', profile: buildProfile,
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp.gcc14'], capacity: { maxSlots: 1 },
      requestId: 'grpc-register-competing-backend',
    } });
    assert.match((await competingRegistration).message, /owned by another backend until lease expiry/,
      'a second Backend cannot take a Worker while the durable owner lease remains active');
    grpcRestartClient.close();
    await pool.query(`UPDATE worker_registrations SET "ownerLeaseUntil"=clock_timestamp()-interval '1 second' WHERE "workerId"='grpc-test-worker'`);
    grpcRestartClient = new gateway(`localhost:${restartedPort}`, grpc.credentials.createSsl(caPem, clientKey, clientCert));
    const restartedStream = grpcRestartClient.control();
    const restartedRegistration = nextFrame(restartedStream);
    restartedStream.write({ protocolMajor: 1, eventId: 'grpc-register-after-restart', register: {
      workerId: 'grpc-test-worker', bootId: 'grpc-boot-1', pool: 'BUILD', stableHostIdentity: 'grpc-test-host', profile: buildProfile,
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp.gcc14'], capacity: { maxSlots: 1, activeSlots: 1 },
      requestId: 'grpc-register-after-restart',
    } });
    const restartedAck = await restartedRegistration;
    assert.equal(restartedAck.registered.connection.connectionEpoch, '2');
    const staleHeartbeatResult = new Promise(resolve => {
      registrationStream.once('error', resolve);
      registrationStream.once('end', () => resolve(new Error('old Backend connection remained active after ownership takeover')));
    });
    registrationStream.write({ protocolMajor: 1, eventId: 'stale-heartbeat-after-takeover', heartbeat: {
      connection: oldConnection, heartbeatSequence: '2', renewalSequence: '2',
      capacity: { maxSlots: 1, activeSlots: 1 }, healthy: true, requestId: 'stale-heartbeat-after-takeover',
    } });
    assert.match((await staleHeartbeatResult).message, /stale/i,
      'PostgreSQL owner/epoch rejects heartbeat from the previous Backend connection');
    await assert.rejects(unary(grpcClient, 'claimBuildAttempt', buildRequest()), error => error.code === status.FAILED_PRECONDITION,
      'stale connection epoch cannot replay an existing claim');
    grpcClient.close();
    grpcClient = grpcRestartClient;
    grpcRestartClient = null;
    const reattached = await unary(grpcClient, 'claimBuildAttempt', {
      ...buildRequest(), connection: restartedAck.registered.connection,
    });
    assert.equal(reattached.disposition, 'CLAIMED');
    assert.equal(reattached.leaseToken, claimA.leaseToken, 'Backend restart recovers the same token without plaintext token storage');
    const postRestartRenewal = await unary(grpcClient, 'renewBuildLease', {
      ...renewal2Request, connection: restartedAck.registered.connection, requestId: 'build-renew-3', renewalSequence: '3',
    });
    assert.equal(postRestartRenewal.disposition, 'CLAIMED', 'current re-registered connection can renew the existing attempt');
    await withExecutionTransaction(client, tx => closeParentGate(tx, {
      executionId: buildFixture.executionId, cancellationId: 'build-claim-stop', requestedCause: 'USER_STOP', eventId: 'build-claim-stop-event',
    }));
    await assert.rejects(unary(grpcClient, 'renewBuildLease', {
      ...renewRequest, connection: restartedAck.registered.connection, requestId: 'renew-after-stop', renewalSequence: '4',
    }), error => error.code === status.FAILED_PRECONDITION, 'closed Parent gate fences further Build lease renewals');
    assert.equal(await client.executionReservation.count({ where: { buildAttemptId: buildFixture.attemptId, status: 'CLAIMED' } }), 1,
      'Stop/lease failure does not release reserved worker capacity without settlement evidence');

    const drainAckPromise = nextFrame(restartedStream);
    restartedStream.write({ protocolMajor: 1, eventId: 'grpc-drain-2', drain: { connection: restartedAck.registered.connection, drainId: 'grpc-drain-2', reasonCode: 'TEST' } });
    assert.equal((await drainAckPromise).drainAck.status, 'DRAINING', 'drain marks the worker without releasing ownership');
    restartedStream.end();
    const drainingFixture = await createBuildFixture('int main(){return 6;}\n', 'worker-draining');
    await assert.rejects(unary(grpcClient, 'claimBuildAttempt', {
      connection: restartedAck.registered.connection,
      attempt: { executionId: drainingFixture.executionId, buildJobId: drainingFixture.buildJobId, attemptId: drainingFixture.attemptId, fencingGeneration: '1' },
      requestId: 'draining-worker-claim', idempotencyKey: 'draining-worker-key', targetProfile: buildProfile,
    }), error => error.code === status.FAILED_PRECONDITION, 'draining Worker cannot claim new Build work');

    const unknownClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, await readFile(certPaths['unknown.key']), await readFile(certPaths['unknown.pem'])));
    const unknownStream = unknownClient.control();
    const unknownResult = new Promise(resolve => { unknownStream.once('error', error => resolve(error)); unknownStream.once('end', () => resolve(new Error('unknown worker was accepted'))); });
    unknownStream.write({ protocolMajor: 1, eventId: 'unknown-request', register: {
      workerId: 'not-provisioned', bootId: 'unknown-boot', pool: 'BUILD', stableHostIdentity: 'unknown-host', profile: 'linux-amd64',
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp'], capacity: { maxSlots: 1 }, requestId: 'unknown-request',
    } });
    assert.match((await unknownResult).message, /not provisioned/);
    unknownClient.close();

    const wrongCert = await readFile(certPaths['wrong.pem']);
    const wrongKey = await readFile(certPaths['wrong.key']);
    const wrongClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, wrongKey, wrongCert));
    const wrongStream = wrongClient.control();
    const wrongIdentityResult = new Promise(resolve => { wrongStream.once('error', error => resolve(error)); wrongStream.once('end', () => resolve(new Error('wrong SAN was accepted'))); });
    wrongStream.write({ protocolMajor: 1, eventId: 'wrong-san-request', register: {
      workerId: 'grpc-test-worker', bootId: 'wrong-san-boot', pool: 'BUILD', stableHostIdentity: 'grpc-test-host', profile: 'linux-amd64',
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp'], capacity: { maxSlots: 1 }, requestId: 'wrong-san-request',
    } });
    assert.match((await wrongIdentityResult).message, /URI SAN/);
    wrongClient.close();

    const wrongPoolClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, await readFile(certPaths['wrong-pool.key']), await readFile(certPaths['wrong-pool.pem'])));
    await assert.rejects(unary(wrongPoolClient, 'claimBuildAttempt', buildRequest({
      connection: { ...registerAck.registered.connection, workerId: 'grpc-test-worker' },
    })), error => error.code === status.PERMISSION_DENIED, 'INTERACTIVE certificate cannot use the BUILD claim RPC');
    const wrongPoolStream = wrongPoolClient.control();
    const wrongPoolResult = new Promise(resolve => { wrongPoolStream.once('error', error => resolve(error)); wrongPoolStream.once('end', () => resolve(new Error('wrong pool was accepted'))); });
    wrongPoolStream.write({ protocolMajor: 1, eventId: 'wrong-pool-request', register: {
      workerId: 'grpc-test-worker', bootId: 'wrong-pool-boot', pool: 'BUILD', stableHostIdentity: 'grpc-test-host', profile: 'linux-amd64',
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp'], capacity: { maxSlots: 1 }, requestId: 'wrong-pool-request',
    } });
    assert.match((await wrongPoolResult).message, /URI SAN/);
    wrongPoolClient.close();

    const untrustedClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, await readFile(certPaths['untrusted.key']), await readFile(certPaths['untrusted.pem'])));
    const untrustedStream = untrustedClient.control();
    const untrustedResult = new Promise(resolve => { untrustedStream.once('error', error => resolve(error)); untrustedStream.once('end', () => resolve(new Error('untrusted CA was accepted'))); });
    untrustedStream.write({ protocolMajor: 1, eventId: 'untrusted-request', register: {
      workerId: 'grpc-test-worker', bootId: 'untrusted-boot', pool: 'BUILD', stableHostIdentity: 'grpc-test-host', profile: 'linux-amd64',
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp'], capacity: { maxSlots: 1 }, requestId: 'untrusted-request',
    } });
    assert.ok((await untrustedResult).message, 'untrusted CA client certificate is rejected during TLS authentication');
    untrustedClient.close();
    const expiredTlsClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, await readFile(certPaths['expired.key']), await readFile(certPaths['expired.pem'])));
    await assert.rejects(unary(expiredTlsClient, 'claimBuildAttempt', buildRequest()),
      'expired client certificate is rejected by mTLS before Build authorization');
    expiredTlsClient.close();
    const expiredClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, await readFile(certPaths['expired.key']), await readFile(certPaths['expired.pem'])));
    await assert.rejects(unary(expiredClient, 'claimBuildAttempt', buildRequest()),
      'expired client certificate is rejected by the mTLS transport before Build authorization');
    expiredClient.close();

    grpcClient.close(); grpcClient = null;
    const rotatedCert = new X509Certificate(await readFile(certPaths['rotated.pem']));
    const rotatedFingerprint = createHash('sha256').update(rotatedCert.raw).digest('hex');
    await pool.query(`UPDATE worker_registrations SET "status"='DRAINING',"draining"=true WHERE "workerId"='grpc-test-worker'`);
    await pool.query(`UPDATE worker_registrations SET "certificateFingerprint"='${rotatedFingerprint}',"certificateKeyRef"='keyref:rotated',"bootId"=NULL,"ownerBackendId"=NULL,"ownerLeaseUntil"=NULL,"connectionEpoch"="connectionEpoch"+1,"status"='OFFLINE',"draining"=false WHERE "workerId"='grpc-test-worker'`);
    const oldCertClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, clientKey, clientCert));
    await assert.rejects(unary(oldCertClient, 'claimBuildAttempt', buildRequest()),
      error => error.code === status.PERMISSION_DENIED, 'revoked certificate cannot claim Build work after rotation');
    const oldCertStream = oldCertClient.control();
    const oldCertResult = new Promise(resolve => { oldCertStream.once('error', error => resolve(error)); oldCertStream.once('end', () => resolve(new Error('rotated certificate was still accepted'))); });
    oldCertStream.write({ protocolMajor: 1, eventId: 'old-cert-request', register: {
      workerId: 'grpc-test-worker', bootId: 'old-cert-boot', pool: 'BUILD', stableHostIdentity: 'grpc-test-host', profile: 'linux-amd64',
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp'], capacity: { maxSlots: 1 }, requestId: 'old-cert-request',
    } });
    assert.match((await oldCertResult).message, /identity does not match/);
    oldCertClient.close();
    const rotatedClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, await readFile(certPaths['rotated.key']), await readFile(certPaths['rotated.pem'])));
    const rotatedStream = rotatedClient.control();
    const rotatedAckPromise = nextFrame(rotatedStream);
    rotatedStream.write({ protocolMajor: 1, eventId: 'new-cert-request', register: {
      workerId: 'grpc-test-worker', bootId: 'new-boot-after-rotation', pool: 'BUILD', stableHostIdentity: 'grpc-test-host', profile: buildProfile,
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp.gcc14'], capacity: { maxSlots: 1 }, requestId: 'new-cert-request',
    } });
    const rotatedAck = await rotatedAckPromise;
    assert.equal(rotatedAck.registered.connection.connectionEpoch, '4', 'new active certificate is accepted only at a new boot and fenced epoch');
    const registrationLock = await pool.connect();
    const lateClient = new gateway(grpcTarget, grpc.credentials.createSsl(caPem, await readFile(certPaths['rotated.key']), await readFile(certPaths['rotated.pem'])));
    const lateStream = lateClient.control();
    lateStream.on('error', () => undefined);
    await registrationLock.query('BEGIN');
    await registrationLock.query(`SELECT "workerId" FROM worker_registrations WHERE "workerId"='grpc-test-worker' FOR UPDATE`);
    lateStream.write({ protocolMajor: 1, eventId: 'register-during-shutdown', register: {
      workerId: 'grpc-test-worker', bootId: 'late-registration-boot', pool: 'BUILD', stableHostIdentity: 'grpc-test-host', profile: buildProfile,
      protocolMajor: 1, minMinor: 0, maxMinor: 0, capabilities: ['cpp.gcc14'], capacity: { maxSlots: 1 },
      requestId: 'register-during-shutdown',
    } });
    let registrationBlocked = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const waiting = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query ILIKE '%FROM "worker_registrations" WHERE "workerId" = $1 FOR UPDATE%'`);
      if (waiting.rows[0].count > 0) { registrationBlocked = true; break; }
      await delay(10);
    }
    assert.equal(registrationBlocked, true, 'registration is blocked on its durable Worker row lock for the shutdown race test');
    const shutdownDrain = closeWorkerControlStreams();
    await delay(25);
    await registrationLock.query('COMMIT');
    await shutdownDrain;
    registrationLock.release();
    const lateRegistrationState = await pool.query(`SELECT "status"::text,"bootId" FROM worker_registrations WHERE "workerId"='grpc-test-worker'`);
    assert.deepEqual(lateRegistrationState.rows[0], { status: 'OFFLINE', bootId: 'late-registration-boot' },
      'a registration completing after drain begins is persisted offline and never becomes a live in-memory owner');
    lateClient.close();
    await closeWorkerControlStreams();
    const shutdownState = await pool.query(`SELECT "status"::text,"ownerBackendId" FROM worker_registrations WHERE "workerId"='grpc-test-worker'`);
    assert.deepEqual(shutdownState.rows[0], { status: 'OFFLINE', ownerBackendId: 'backend-grpc-test' }, 'graceful stream close marks connection offline but preserves backend ownership');
    rotatedClient.close();

    const raw = async (sql) => {
      const result = await pool.query(sql);
      return result;
    };
    const rejected = async (sql, label) => {
      const result = dockerSpawnSync(['exec', '-i', createdContainerId, 'psql', '-U', 'postgres', '-d', 'judge_migrations_test', '-v', 'ON_ERROR_STOP=1'], {
        input: sql, encoding: 'utf8', timeout: 15000,
      });
      assert.notEqual(result.status, 0, `${label} should be rejected by PostgreSQL`);
    };
  const parent = (id, key, snapshotCount = 0, type = 'PROBLEM_SUBMIT') => `INSERT INTO interactive_executions (id,"userId","problemId",type,status,"sourceCode","sourceDigest",language,limits,"targetProfile","policyVersion","idempotencyScope","idempotencyKey","requestDigest","interactiveRequired","checkerRequired","snapshotCount","deadlineAt") VALUES ('${id}','${ids.user}','${ids.problem}','${type}','CREATED','print(1)',decode(repeat('ab',32),'hex'),'python','{"timeMs":1000}','linux-amd64','v1','integration','${key}',decode(repeat('cd',32),'hex'),true,${type === 'PLAYGROUND' ? 'false' : 'true'},${snapshotCount},now()+interval '1 hour');`;
    const p1 = 'a0000000-0000-4000-8000-000000000001';
    const p2 = 'a0000000-0000-4000-8000-000000000002';
    const p3 = 'a0000000-0000-4000-8000-000000000003';
    const p4 = 'a0000000-0000-4000-8000-000000000004';
    const deadlineParent = 'a0000000-0000-4000-8000-000000000007';
    await raw([parent(p1, 'one', 2), parent(p2, 'two'), parent(p3, 'three'), parent(p4, 'four'),
      `INSERT INTO interactive_executions (id,"userId","problemId",type,status,"sourceCode","sourceDigest",language,limits,"targetProfile","policyVersion","idempotencyScope","idempotencyKey","requestDigest","interactiveRequired","checkerRequired","deadlineAt") VALUES ('${deadlineParent}','${ids.user}','${ids.problem}','PLAYGROUND','CREATED','print(1)',decode(repeat('ab',32),'hex'),'python','{}','linux-amd64','v1','integration','deadline',decode(repeat('cd',32),'hex'),true,false,now()-interval '1 second');`].join('\n'));
    const job1 = 'b0000000-0000-4000-8000-000000000001';
    const job2 = 'b0000000-0000-4000-8000-000000000002';
    await raw(`INSERT INTO build_jobs (id,"executionId",profile,"retryPolicy","deadlineAt") VALUES ('${job1}','${p1}','linux-amd64','{}',now()+interval '1 hour'),('${job2}','${p2}','linux-amd64','{}',now()+interval '1 hour');`);
    const ba1 = 'c0000000-0000-4000-8000-000000000001';
    const ba2 = 'c0000000-0000-4000-8000-000000000002';
    await raw(`INSERT INTO build_attempts (id,"buildJobId",generation,"settlementStatus") VALUES ('${ba1}','${job1}',1,'PENDING'),('${ba2}','${job2}',1,'PENDING'); UPDATE build_jobs SET "currentAttemptId"='${ba2}',"currentGeneration"=1 WHERE id='${job2}';
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"buildAttemptId","noLaunchVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-000000000007','build-ba1-no-launch','${p1}',1,'${ba1}',true,true,decode(repeat('78',32),'hex'),'SETTLED');`);
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, { kind: 'BUILD', attemptId: ba1, evidenceId: 'build-ba1-no-launch' }));
    const artifact = 'd0000000-0000-4000-8000-000000000001';
    await raw(`INSERT INTO execution_artifacts (id,"executionId","buildAttemptId",version,"objectKey","manifestKey",language,platform,"abiProfile","toolchainDigest","runtimeDigest") VALUES ('${artifact}','${p1}','${ba1}',1,'artifacts/${p1}/a1','artifacts/${p1}/manifest','python','linux-amd64','abi-v1','toolchain-sha','runtime-sha'); UPDATE execution_artifacts SET lifecycle='READY',"sizeBytes"=1,"checksumSha256"=decode(repeat('ab',32),'hex'),"readyAt"=now(),"expiresAt"=now()-interval '1 hour' WHERE id='${artifact}'; UPDATE build_jobs SET "selectedArtifactId"='${artifact}' WHERE id='${job1}';`);
    const snapshot = 'e0000000-0000-4000-8000-000000000001';
    const snapshot2 = 'e0000000-0000-4000-8000-000000000002';
    await raw(`INSERT INTO execution_testcase_snapshots (id,"executionId",ordinal,visibility,"inputData","expectedOutput","checkerConfig",digest) VALUES ('${snapshot}','${p1}',0,'PUBLIC','1','1','{}',decode(repeat('ef',32),'hex')),('${snapshot2}','${p1}',1,'PUBLIC','2','2','{}',decode(repeat('ef',32),'hex'));`);
    const checker = 'f0000000-0000-4000-8000-000000000001';
    await raw(`INSERT INTO checker_executions (id,"executionId","artifactId","snapshotRevision",profile,"policyVersion","requiredCount","shardCount") VALUES ('${checker}','${p1}','${artifact}',1,'linux-amd64','v1',2,1);`);
    const shard = '1f000000-0000-4000-8000-000000000001';
    await raw(`INSERT INTO checker_counter_shards (id,"checkerExecutionId","shardId","requiredCount","peakMemoryMaxBytes") VALUES ('${shard}','${checker}',0,2,7144);`);
    assert.equal(Number((await raw(`SELECT "peakMemoryMaxBytes" FROM checker_counter_shards WHERE id='${shard}'`)).rows[0].peakMemoryMaxBytes), 7144,
      'checker shard persists max peak-memory aggregate');
    const task = '11000000-0000-4000-8000-000000000001';
    const task2 = '11000000-0000-4000-8000-000000000002';
    await raw(`INSERT INTO checker_tasks (id,"checkerExecutionId","snapshotId",profile,ordinal,"shardId","retryPolicy") VALUES ('${task}','${checker}','${snapshot}','linux-amd64',0,0,'{}'),('${task2}','${checker}','${snapshot2}','linux-amd64',1,0,'{}');`);
    const session = '12000000-0000-4000-8000-000000000001';
    const ia = '13000000-0000-4000-8000-000000000001';
    await raw(`INSERT INTO interactive_sessions (id,"executionId","artifactId","inputByteLimit") VALUES ('${session}','${p1}','${artifact}',1024); INSERT INTO interactive_attempts (id,"sessionId",generation,"outputEpoch") VALUES ('${ia}','${session}',1,'epoch-1'); UPDATE interactive_sessions SET status='STARTING',"currentAttemptId"='${ia}',"currentGeneration"=1 WHERE id='${session}';`);
    const checkerAttempt = '13000000-0000-4000-8000-000000000002';
    await raw(`INSERT INTO checker_task_attempts (id,"taskId",generation) VALUES ('${checkerAttempt}','${task2}',1); UPDATE checker_tasks SET status='RUNNING',"currentAttemptId"='${checkerAttempt}',"currentGeneration"=1 WHERE id='${task2}'; UPDATE checker_executions SET status='RUNNING' WHERE id='${checker}';`);
    const submission = '14000000-0000-4000-8000-000000000001';
    await raw(`INSERT INTO submissions (id,"userId","problemId",language,"sourceCode",status,"executionId") VALUES ('${submission}','${ids.user}','${ids.problem}','python','print(1)','PENDING','${p1}');`);
    const submission3 = '14000000-0000-4000-8000-000000000003';
    const submission4 = '14000000-0000-4000-8000-000000000004';
    const job3 = 'b0000000-0000-4000-8000-000000000003';
    const job4 = 'b0000000-0000-4000-8000-000000000004';
    await raw(`INSERT INTO build_jobs (id,"executionId",profile,"retryPolicy","deadlineAt",status,"failureKind") VALUES ('${job3}','${p3}','linux-amd64','{}',now()+interval '1 hour','FAILED','COMPILE_ERROR'),('${job4}','${p4}','linux-amd64','{}',now()+interval '1 hour','FAILED','COMPILE_ERROR');
      INSERT INTO submissions (id,"userId","problemId",language,"sourceCode",status,"executionId") VALUES
      ('${submission3}','${ids.user}','${ids.problem}','python','print(','PENDING','${p3}'),('${submission4}','${ids.user}','${ids.problem}','python','print(','PENDING','${p4}');`);
    const marker = `INSERT INTO submission_projection_markers (id,"submissionId","officialEvaluationId","projectionKind","formatVersion") VALUES ('16000000-0000-4000-8000-000000000001','${submission}','15000000-0000-4000-8000-000000000001','BUSINESS_EFFECT',1);`;

    await rejected(parent('a0000000-0000-4000-8000-000000000099', 'one'), 'duplicate execution idempotency key');
    await rejected(`INSERT INTO build_jobs (id,"executionId",profile,"retryPolicy","deadlineAt") VALUES ('b0000000-0000-4000-8000-000000000099','${p1}','linux-amd64','{}',now()+interval '1 hour');`, 'duplicate BuildJob');
    await rejected(`INSERT INTO interactive_sessions (id,"executionId","artifactId","inputByteLimit") VALUES ('12000000-0000-4000-8000-000000000099','${p1}','${artifact}',1);`, 'duplicate InteractiveSession branch');
    await rejected(`INSERT INTO checker_executions (id,"executionId","artifactId","snapshotRevision",profile,"policyVersion","requiredCount","shardCount") VALUES ('f0000000-0000-4000-8000-000000000099','${p1}','${artifact}',1,'linux-amd64','v1',1,1);`, 'duplicate CheckerExecution branch');
    await rejected(`INSERT INTO build_attempts (id,"buildJobId",generation,"settlementStatus") VALUES ('c0000000-0000-4000-8000-000000000099','${job1}',1,'PENDING');`, 'duplicate attempt generation');
    await rejected(`INSERT INTO build_attempts (id,"buildJobId",generation,"settlementStatus") VALUES ('c0000000-0000-4000-8000-000000000098','${job2}',2,'PENDING');`, 'duplicate unsettled attempt');
    await rejected(`INSERT INTO checker_tasks (id,"checkerExecutionId","snapshotId",profile,ordinal,"shardId","retryPolicy") VALUES ('11000000-0000-4000-8000-000000000099','${checker}','${snapshot}','linux-amd64',0,0,'{}');`, 'duplicate CheckerTask');
    await rejected(`INSERT INTO checker_counter_shards (id,"checkerExecutionId","shardId","requiredCount") VALUES ('1f000000-0000-4000-8000-000000000099','${checker}',0,1);`, 'duplicate counter shard');
    await rejected(`INSERT INTO submissions (id,"userId","problemId",language,"sourceCode",status,"executionId") VALUES ('14000000-0000-4000-8000-000000000099','${ids.user}','${ids.problem}','python','print(2)','PENDING','${p1}');`, 'second official Submission linked to Parent');
    await rejected(`INSERT INTO official_evaluations (id,"submissionId","executionId",state,verdict,"policyVersion",metrics,digest) VALUES ('15000000-0000-4000-8000-000000000099','${submission}','${p1}','PENDING',NULL,'v1','{}',decode(repeat('12',32),'hex'));`, 'PENDING official evaluation');
    await rejected(marker.replace('16000000-0000-4000-8000-000000000001','16000000-0000-4000-8000-000000000099'), 'duplicate projection marker');
    await rejected(`INSERT INTO interactive_input_commands (id,"sessionId","commandId","inputSequence","controlGeneration","parentCancelGeneration",type,digest,"byteLength") VALUES ('18000000-0000-4000-8000-000000000001','${session}','cmd-1',1,0,0,'STDIN_WRITE',decode(repeat('12',32),'hex'),1),('18000000-0000-4000-8000-000000000002','${session}','cmd-1',1,0,0,'STDIN_WRITE',decode(repeat('12',32),'hex'),1);`, 'duplicate stdin command/sequence');
    await rejected(`INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-000000000001','evidence-empty','${p1}',1,decode(repeat('12',32),'hex'),'UNRESOLVED');`, 'invalid runtime evidence typed reference');
    await rejected(`INSERT INTO execution_reservations (id,"executionId","userId",pool,profile,"buildAttemptId",generation,"resourceVector",status) VALUES ('1a000000-0000-4000-8000-000000000001','${p1}','${ids.user}','BUILD','linux-amd64','${ba1}',1,'{}','RELEASED');`, 'invalid reservation state/release timestamp');
    await rejected(`INSERT INTO execution_reservations (id,"executionId","userId",pool,profile,generation,"resourceVector",status) VALUES ('1a000000-0000-4000-8000-000000000002','${p1}','${ids.user}','BUILD','linux-amd64',1,'{}','RESERVED');`, 'reservation missing typed attempt');
    await rejected(`INSERT INTO execution_reservations (id,"executionId","userId",pool,profile,"buildAttemptId",generation,"resourceVector",status) VALUES ('1a000000-0000-4000-8000-000000000003','${p2}','${ids.user}','BUILD','linux-amd64','${ba1}',1,'{}','RESERVED');`, 'reservation attempt must belong to same Parent');
    await rejected(`UPDATE execution_artifacts SET lifecycle='BUILDING' WHERE id='${artifact}';`, 'READY artifact cannot return to BUILDING');
    await rejected(`UPDATE execution_artifacts SET "checksumSha256"=decode(repeat('cd',32),'hex') WHERE id='${artifact}';`, 'verified Artifact checksum is immutable');
    await rejected(`UPDATE execution_artifacts SET "objectKey"='artifacts/rewritten' WHERE id='${artifact}';`, 'reserved Artifact key is immutable');
    await rejected(`UPDATE interactive_executions SET "deadlineAt"=now()+interval '2 hours' WHERE id='${p1}';`, 'accepted Parent deadline is immutable');
    await rejected(`UPDATE checker_counter_shards SET "peakMemoryMaxBytes"=-1 WHERE id='${shard}';`, 'checker max peak memory aggregate cannot be negative');
    await rejected(`INSERT INTO execution_testcase_snapshots (id,"executionId",ordinal,visibility,"inputData","expectedOutput","checkerConfig",digest) VALUES ('e0000000-0000-4000-8000-000000000099','${p1}',2,'PUBLIC','3','3','{}',decode(repeat('ef',32),'hex'));`, 'snapshot cannot exceed acceptance count');

    // Transaction/CAS, inbox dedupe, rollback, stale generation, and settlement-aware release.
    const casParent = 'a0000000-0000-4000-8000-000000000003';
    const casResults = await Promise.all([1, 2].map(() => withExecutionTransaction(client, async (tx) => {
      const gate = await lockParentGate(tx, casParent, 'UPDATE');
      return compareAndSetParent(tx, { executionId: casParent, expectedVersion: 0n, expectedStatus: 'CREATED', nextStatus: 'BUILDING' });
    })));
    assert.equal(casResults.filter(Boolean).length, 1, 'one competing state CAS wins');
    await assert.rejects(withExecutionTransaction(client, (tx) => compareAndSetParent(tx, {
      executionId: p2, expectedVersion: 0n, expectedStatus: 'CREATED', nextStatus: 'RUNNING',
    })), /INVALID_PARENT_TRANSITION/);
    for (const [expectedStatus, nextStatus] of [
      ['CREATED', 'BUILDING'], ['BUILDING', 'DISPATCHING'], ['DISPATCHING', 'RUNNING'], ['RUNNING', 'FINALIZING'],
    ]) {
      const current = await withExecutionTransaction(client, (tx) => lockParentGate(tx, p2, 'UPDATE'));
      await withExecutionTransaction(client, (tx) => compareAndSetParent(tx, {
        executionId: p2, expectedVersion: current.version, expectedStatus, nextStatus,
      }));
    }
    const pendingGate = await withExecutionTransaction(client, (tx) => lockParentGate(tx, p2, 'UPDATE'));
    await assert.rejects(withExecutionTransaction(client, (tx) => finalizeParent(tx, {
      executionId: p2, expectedVersion: pendingGate.version, expectedStatus: 'FINALIZING', terminalStatus: 'COMPLETED',
      finalResult: {
        id: '17000000-0000-4000-8000-000000000092', parentStatus: 'COMPLETED', buildStatus: 'PENDING', buildFailureKind: null,
        interactiveStatus: null, checkerStatus: null, checkerVerdict: null, officialState: null, officialVerdict: null,
        submissionStatus: null, runtimeSettlement: 'PENDING', formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
      }, eventId: 'pending-parent-finalization', payload: {},
    })), /PARENT_RUNTIME_NOT_SETTLED/);
    await assert.rejects(withExecutionTransaction(client, (tx) => assertParentGateOpen(tx, deadlineParent)), /EXECUTION_DEADLINE_ELAPSED/);
    const deadlineClose = await withExecutionTransaction(client, (tx) => closeParentGate(tx, {
      executionId: deadlineParent, cancellationId: 'deadline-close', requestedCause: 'USER_STOP', eventId: 'deadline-close-event',
    }));
    assert.equal(deadlineClose.gate.closeCause, 'PARENT_DEADLINE', 'database deadline wins when first durable close is recorded');
    await withExecutionTransaction(client, (tx) => compareAndSetParent(tx, {
      executionId: p3, expectedVersion: 1n, expectedStatus: 'BUILDING', nextStatus: 'FINALIZING',
    }));
    const officialDigest = Buffer.alloc(32, 0x51);
    const evaluationInput = (id, state = 'FINAL', verdict = 'COMPILE_ERROR', incompleteCause) => ({
      id,
      submission: { connect: { id: submission3 } },
      execution: { connect: { id: p3 } },
      state,
      verdict,
      incompleteCause,
      policyVersion: 'v1',
      metrics: {},
      metricsAvailable: false,
      digest: officialDigest,
    });
    await assert.rejects(withExecutionTransaction(client, (tx) => insertOfficialEvaluationOnce(tx, {
      evaluation: evaluationInput('15000000-0000-4000-8000-000000000003', 'PENDING', undefined),
      projectionKinds: ['BUSINESS_EFFECT', 'TASK_VIEW'], notification: { eventId: 'official-pending', payload: {} },
    })), /PENDING_OFFICIAL_EVALUATION_MUST_BE_DERIVED/);
    const officialResult = await withExecutionTransaction(client, (tx) => insertOfficialEvaluationOnce(tx, {
      evaluation: evaluationInput('15000000-0000-4000-8000-000000000003'),
      projectionKinds: ['BUSINESS_EFFECT', 'TASK_VIEW'], notification: { eventId: 'official-commit-p3', payload: {} },
    }));
    assert.equal(officialResult.created, true, 'authoritative compile error disposition commits with both projection intents and notification');
    await assert.rejects(withExecutionTransaction(client, async (tx) => {
      const gate = await lockParentGate(tx, p3, 'UPDATE');
      return finalizeParent(tx, {
        executionId: p3, expectedVersion: gate.version, expectedStatus: 'FINALIZING', terminalStatus: 'COMPLETED',
        finalResult: {
          id: '17000000-0000-4000-8000-000000000093', officialEvaluationId: officialResult.id,
          parentStatus: 'COMPLETED', buildStatus: 'FAILED', buildFailureKind: 'COMPILE_ERROR',
          interactiveStatus: null, checkerStatus: null, checkerVerdict: null,
          officialState: 'FINAL', officialVerdict: 'COMPILE_ERROR', submissionStatus: 'COMPILE_ERROR',
          runtimeSettlement: 'SETTLED', formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
        },
        eventId: 'parent-finalized-p3-not-closed', payload: {},
      });
    }), /PARENT_LOGICAL_WORK_NOT_CLOSED/);
    await raw(`UPDATE interactive_executions SET "interactiveDisposition"='NOT_STARTED',"checkerDisposition"='NOT_STARTED' WHERE id='${p3}';`);
    await raw(`UPDATE interactive_executions SET "gateClosedAt"=now(),"closeCause"='FINALIZATION',"cancelGeneration"="cancelGeneration"+1 WHERE id='${p3}';`);
    await rejected(`UPDATE interactive_executions SET status='COMPLETED' WHERE id='${p3}';`,
      'SQL deferred guard requires a final snapshot even when logical closure is complete');
    const finalized = await withExecutionTransaction(client, async (tx) => {
      const gate = await lockParentGate(tx, p3, 'UPDATE');
      return finalizeParent(tx, {
        executionId: p3, expectedVersion: gate.version, expectedStatus: 'FINALIZING', terminalStatus: 'COMPLETED',
        finalResult: {
          id: '17000000-0000-4000-8000-000000000003', officialEvaluationId: officialResult.id,
          parentStatus: 'COMPLETED', buildStatus: 'FAILED', buildFailureKind: 'COMPILE_ERROR',
          interactiveStatus: null, checkerStatus: null, checkerVerdict: null,
          officialState: 'FINAL', officialVerdict: 'COMPILE_ERROR', submissionStatus: 'COMPILE_ERROR',
          runtimeSettlement: 'SETTLED', formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
        },
        eventId: 'parent-finalized-p3', payload: { officialEvaluationId: officialResult.id },
      });
    });
    assert.equal(finalized, true, 'Parent and immutable typed final snapshot commit together');

    // An unresolved runtime may terminalize as INTERRUPTED after recovery is exhausted,
    // while it must never be mislabeled as a successful user cancellation.
    const unresolvedCancelParent = 'a0000000-0000-4000-8000-000000000009';
    const unresolvedCancelJob = 'b0000000-0000-4000-8000-000000000009';
    const unresolvedCancelAttempt = 'c0000000-0000-4000-8000-000000000009';
    await raw(`${parent(unresolvedCancelParent, 'cancel-unresolved', 0, 'PLAYGROUND')}
      INSERT INTO build_jobs (id,"executionId",profile,"retryPolicy","deadlineAt",status,"failureKind") VALUES ('${unresolvedCancelJob}','${unresolvedCancelParent}','linux-amd64','{}',now()+interval '1 hour','FAILED','SYSTEM_ERROR');
      INSERT INTO build_attempts (id,"buildJobId",generation) VALUES ('${unresolvedCancelAttempt}','${unresolvedCancelJob}',1);
      UPDATE build_attempts SET "settlementStatus"='UNRESOLVED' WHERE id='${unresolvedCancelAttempt}';
      UPDATE interactive_executions SET "interactiveRequired"=true,"checkerRequired"=false,"interactiveDisposition"='NOT_STARTED',"checkerDisposition"='NOT_APPLICABLE' WHERE id='${unresolvedCancelParent}';`);
    for (const [expectedStatus, nextStatus] of [
      ['CREATED', 'BUILDING'], ['BUILDING', 'DISPATCHING'], ['DISPATCHING', 'RUNNING'], ['RUNNING', 'FINALIZING'],
    ]) {
      const current = await withExecutionTransaction(client, (tx) => lockParentGate(tx, unresolvedCancelParent, 'UPDATE'));
      await withExecutionTransaction(client, (tx) => compareAndSetParent(tx, {
        executionId: unresolvedCancelParent, expectedVersion: current.version, expectedStatus, nextStatus,
      }));
    }
    const cancelIntent = await withExecutionTransaction(client, (tx) => closeParentGate(tx, {
      executionId: unresolvedCancelParent, cancellationId: 'cancel-unresolved', requestedCause: 'USER_STOP', eventId: 'cancel-unresolved-event',
    }));
    const unresolvedCancelGate = await withExecutionTransaction(client, (tx) => lockParentGate(tx, unresolvedCancelParent, 'UPDATE'));
    await assert.rejects(withExecutionTransaction(client, (tx) => finalizeParent(tx, {
      executionId: unresolvedCancelParent, expectedVersion: unresolvedCancelGate.version, expectedStatus: cancelIntent.gate.status,
      terminalStatus: 'CANCELLED', finalResult: {
        id: '17000000-0000-4000-8000-000000000094', parentStatus: 'CANCELLED', buildStatus: 'FAILED', buildFailureKind: 'SYSTEM_ERROR',
        interactiveStatus: null, checkerStatus: null, checkerVerdict: null, officialState: null, officialVerdict: null,
        submissionStatus: null, runtimeSettlement: 'UNRESOLVED', formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
      }, eventId: 'cancel-unresolved-finalize', payload: {},
    })), /PARENT_RUNTIME_NOT_SETTLED/);
    await rejected(`UPDATE interactive_executions SET status='CANCELLED' WHERE id='${unresolvedCancelParent}';`,
      'SQL terminal transition rejects CANCELLED while any runtime remains UNRESOLVED');

    const interruptedParent = 'a0000000-0000-4000-8000-00000000000a';
    const interruptedJob = 'b0000000-0000-4000-8000-00000000000a';
    const interruptedAttempt = 'c0000000-0000-4000-8000-00000000000a';
    await raw(`${parent(interruptedParent, 'finalizing-interrupted', 0, 'PLAYGROUND')}
      INSERT INTO build_jobs (id,"executionId",profile,"retryPolicy","deadlineAt",status,"failureKind") VALUES ('${interruptedJob}','${interruptedParent}','linux-amd64','{}',now()+interval '1 hour','FAILED','SYSTEM_ERROR');
      INSERT INTO build_attempts (id,"buildJobId",generation) VALUES ('${interruptedAttempt}','${interruptedJob}',1);
      UPDATE build_attempts SET "settlementStatus"='UNRESOLVED' WHERE id='${interruptedAttempt}';
      UPDATE interactive_executions SET "interactiveRequired"=true,"checkerRequired"=false,"interactiveDisposition"='NOT_STARTED',"checkerDisposition"='NOT_APPLICABLE' WHERE id='${interruptedParent}';`);
    for (const [expectedStatus, nextStatus] of [
      ['CREATED', 'BUILDING'], ['BUILDING', 'DISPATCHING'], ['DISPATCHING', 'RUNNING'], ['RUNNING', 'FINALIZING'],
    ]) {
      const current = await withExecutionTransaction(client, (tx) => lockParentGate(tx, interruptedParent, 'UPDATE'));
      await withExecutionTransaction(client, (tx) => compareAndSetParent(tx, {
        executionId: interruptedParent, expectedVersion: current.version, expectedStatus, nextStatus,
      }));
    }
    await raw(`UPDATE interactive_executions SET "gateClosedAt"=now(),"closeCause"='SYSTEM_FAILURE',"cancelGeneration"="cancelGeneration"+1 WHERE id='${interruptedParent}';`);
    const interruptedGate = await withExecutionTransaction(client, (tx) => lockParentGate(tx, interruptedParent, 'UPDATE'));
    assert.equal(await withExecutionTransaction(client, (tx) => finalizeParent(tx, {
      executionId: interruptedParent, expectedVersion: interruptedGate.version, expectedStatus: 'FINALIZING', terminalStatus: 'INTERRUPTED',
      finalResult: {
        id: '17000000-0000-4000-8000-000000000095', parentStatus: 'INTERRUPTED', buildStatus: 'FAILED', buildFailureKind: 'SYSTEM_ERROR',
        interactiveStatus: null, checkerStatus: null, checkerVerdict: null, officialState: null, officialVerdict: null,
        submissionStatus: null, runtimeSettlement: 'UNRESOLVED', formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
      }, eventId: 'finalizing-interrupted', payload: {},
    })), true, 'recovery-exhausted FINALIZING Parent may become INTERRUPTED with unresolved runtime');

    // OLE remains canonical in the new result axes while old clients receive RE-compatible RUNTIME_ERROR.
    const oleParent = 'a0000000-0000-4000-8000-00000000000b';
    const oleJob = 'b0000000-0000-4000-8000-00000000000b';
    const oleBuildAttempt = 'c0000000-0000-4000-8000-00000000000b';
    const oleArtifact = 'd0000000-0000-4000-8000-00000000000b';
    const oleSnapshot = 'e0000000-0000-4000-8000-00000000000b';
    const oleChecker = 'f0000000-0000-4000-8000-00000000000b';
    const oleTask = '11000000-0000-4000-8000-00000000000b';
    const oleCheckerAttempt = '13000000-0000-4000-8000-00000000000b';
    const oleSession = '12000000-0000-4000-8000-00000000000b';
    const oleInteractiveAttempt = '13000000-0000-4000-8000-00000000000c';
    const oleSubmission = '14000000-0000-4000-8000-00000000000b';
    await raw(`${parent(oleParent, 'ole-finalization', 1)}
      INSERT INTO build_jobs (id,"executionId",profile,"retryPolicy","deadlineAt",status) VALUES ('${oleJob}','${oleParent}','linux-amd64','{}',now()+interval '1 hour','SUCCEEDED');
      INSERT INTO build_attempts (id,"buildJobId",generation,"runtimeIdentity","launchGrantedAt","fencedAt") VALUES ('${oleBuildAttempt}','${oleJob}',1,'ole-build-runtime',now(),now());
      UPDATE build_jobs SET "currentAttemptId"='${oleBuildAttempt}',"currentGeneration"=1 WHERE id='${oleJob}';
      INSERT INTO execution_artifacts (id,"executionId","buildAttemptId",version,"objectKey","manifestKey",language,platform,"abiProfile","toolchainDigest","runtimeDigest") VALUES ('${oleArtifact}','${oleParent}','${oleBuildAttempt}',1,'artifacts/ole/a1','artifacts/ole/manifest','python','linux-amd64','abi-v1','toolchain-sha','runtime-sha');
      UPDATE execution_artifacts SET lifecycle='READY',"sizeBytes"=1,"checksumSha256"=decode(repeat('be',32),'hex'),"readyAt"=now(),"expiresAt"=now()+interval '1 hour' WHERE id='${oleArtifact}';
      UPDATE build_jobs SET "selectedArtifactId"='${oleArtifact}' WHERE id='${oleJob}';
      INSERT INTO interactive_sessions (id,"executionId","artifactId",status,"inputByteLimit") VALUES ('${oleSession}','${oleParent}','${oleArtifact}','COMPLETED',1024);
      INSERT INTO interactive_attempts (id,"sessionId",generation,"runtimeIdentity","launchGrantedAt","fencedAt","outputEpoch") VALUES ('${oleInteractiveAttempt}','${oleSession}',1,'ole-interactive-runtime',now(),now(),'ole-output');
      UPDATE interactive_sessions SET "currentAttemptId"='${oleInteractiveAttempt}',"currentGeneration"=1 WHERE id='${oleSession}';
      INSERT INTO execution_testcase_snapshots (id,"executionId",ordinal,visibility,"inputData","expectedOutput","checkerConfig",digest) VALUES ('${oleSnapshot}','${oleParent}',0,'PUBLIC','1','1','{}',decode(repeat('ef',32),'hex'));
      INSERT INTO checker_executions (id,"executionId","artifactId","snapshotRevision",profile,"policyVersion","requiredCount","shardCount",status,verdict) VALUES ('${oleChecker}','${oleParent}','${oleArtifact}',1,'linux-amd64','v1',1,1,'COMPLETED','OUTPUT_LIMIT_EXCEEDED');
      INSERT INTO checker_tasks (id,"checkerExecutionId","snapshotId",profile,ordinal,"shardId",status,verdict,"retryPolicy","terminalEventId","terminalDigest") VALUES ('${oleTask}','${oleChecker}','${oleSnapshot}','linux-amd64',0,0,'OUTPUT_LIMIT_EXCEEDED','OUTPUT_LIMIT_EXCEEDED','{}','ole-task-result',decode(repeat('cf',32),'hex'));
      INSERT INTO checker_task_attempts (id,"taskId",generation,"runtimeIdentity","launchGrantedAt","fencedAt") VALUES ('${oleCheckerAttempt}','${oleTask}',1,'ole-checker-runtime',now(),now());
      UPDATE checker_tasks SET "currentAttemptId"='${oleCheckerAttempt}',"currentGeneration"=1 WHERE id='${oleTask}';
      INSERT INTO submissions (id,"userId","problemId",language,"sourceCode",status,"executionId") VALUES ('${oleSubmission}','${ids.user}','${ids.problem}','python','print(1)','PENDING','${oleParent}');
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"buildAttemptId","runtimeIdentity","fencingVerified","terminationVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-00000000000b','ole-build-settled','${oleParent}',1,'${oleBuildAttempt}','ole-build-runtime',true,true,true,decode(repeat('a1',32),'hex'),'SETTLED');
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"checkerTaskAttemptId","runtimeIdentity","fencingVerified","terminationVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-00000000000c','ole-checker-settled','${oleParent}',1,'${oleCheckerAttempt}','ole-checker-runtime',true,true,true,decode(repeat('a2',32),'hex'),'SETTLED');`);
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, { kind: 'BUILD', attemptId: oleBuildAttempt, evidenceId: 'ole-build-settled' }));
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, { kind: 'CHECKER', attemptId: oleCheckerAttempt, evidenceId: 'ole-checker-settled' }));
    await raw(`INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"interactiveAttemptId","runtimeIdentity","fencingVerified","terminationVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-000000000011','ole-interactive-settled','${oleParent}',1,'${oleInteractiveAttempt}','ole-interactive-runtime',true,true,true,decode(repeat('a3',32),'hex'),'SETTLED');`);
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, { kind: 'INTERACTIVE', attemptId: oleInteractiveAttempt, evidenceId: 'ole-interactive-settled' }));
    for (const [expectedStatus, nextStatus] of [
      ['CREATED', 'BUILDING'], ['BUILDING', 'DISPATCHING'], ['DISPATCHING', 'RUNNING'], ['RUNNING', 'FINALIZING'],
    ]) {
      const current = await withExecutionTransaction(client, (tx) => lockParentGate(tx, oleParent, 'UPDATE'));
      await withExecutionTransaction(client, (tx) => compareAndSetParent(tx, {
        executionId: oleParent, expectedVersion: current.version, expectedStatus, nextStatus,
      }));
    }
    const oleEvaluation = await withExecutionTransaction(client, (tx) => insertOfficialEvaluationOnce(tx, {
      evaluation: {
        id: '15000000-0000-4000-8000-00000000000b', submission: { connect: { id: oleSubmission } }, execution: { connect: { id: oleParent } },
        state: 'FINAL', verdict: 'OUTPUT_LIMIT_EXCEEDED', policyVersion: 'v1', metrics: {}, digest: Buffer.alloc(32, 0xb1),
      },
      projectionKinds: ['BUSINESS_EFFECT', 'TASK_VIEW'], notification: { eventId: 'ole-official-commit', payload: {} },
    }));
    const oleGate = await withExecutionTransaction(client, (tx) => lockParentGate(tx, oleParent, 'UPDATE'));
    assert.equal(await withExecutionTransaction(client, (tx) => finalizeParent(tx, {
      executionId: oleParent, expectedVersion: oleGate.version, expectedStatus: 'FINALIZING', terminalStatus: 'COMPLETED',
      finalResult: {
        id: '17000000-0000-4000-8000-00000000000b', officialEvaluationId: oleEvaluation.id,
        parentStatus: 'COMPLETED', buildStatus: 'SUCCEEDED', buildFailureKind: null, interactiveStatus: 'COMPLETED',
        checkerStatus: 'COMPLETED', checkerVerdict: 'OUTPUT_LIMIT_EXCEEDED', officialState: 'FINAL',
        officialVerdict: 'OUTPUT_LIMIT_EXCEEDED', submissionStatus: 'RUNTIME_ERROR', runtimeSettlement: 'SETTLED',
        formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
      }, eventId: 'ole-parent-finalized', payload: {},
    })), true, 'OLE finalization preserves the canonical verdict and maps only the legacy status');
    const oleAxes = await raw(`SELECT e.verdict::text AS verdict, r."submissionStatus"::text AS legacy_status, r."officialVerdict"::text AS result_verdict FROM official_evaluations e JOIN execution_final_results r ON r."executionId"=e."executionId" WHERE e."executionId"='${oleParent}'`);
    assert.deepEqual(oleAxes.rows[0], { verdict: 'OUTPUT_LIMIT_EXCEEDED', legacy_status: 'RUNTIME_ERROR', result_verdict: 'OUTPUT_LIMIT_EXCEEDED' },
      'canonical OLE is never rewritten to RE or SYSTEM_ERROR');

    // A stopped execution after Build but before branch creation can release its artifact
    // once both required branches are durably marked NOT_STARTED.
    const preDispatchParent = 'a0000000-0000-4000-8000-00000000000c';
    const preDispatchJob = 'b0000000-0000-4000-8000-00000000000c';
    const preDispatchAttempt = 'c0000000-0000-4000-8000-00000000000c';
    const preDispatchArtifact = 'd0000000-0000-4000-8000-00000000000c';
    await raw(`${parent(preDispatchParent, 'stop-before-branches', 0, 'PROBLEM_TRIAL')}
      INSERT INTO build_jobs (id,"executionId",profile,"retryPolicy","deadlineAt",status) VALUES ('${preDispatchJob}','${preDispatchParent}','linux-amd64','{}',now()+interval '1 hour','SUCCEEDED');
      INSERT INTO build_attempts (id,"buildJobId",generation,"runtimeIdentity","launchGrantedAt","fencedAt") VALUES ('${preDispatchAttempt}','${preDispatchJob}',1,'pre-dispatch-build',now(),now());
      UPDATE build_jobs SET "currentAttemptId"='${preDispatchAttempt}',"currentGeneration"=1 WHERE id='${preDispatchJob}';
      INSERT INTO execution_artifacts (id,"executionId","buildAttemptId",version,"objectKey","manifestKey",language,platform,"abiProfile","toolchainDigest","runtimeDigest") VALUES ('${preDispatchArtifact}','${preDispatchParent}','${preDispatchAttempt}',1,'artifacts/pre-dispatch/a1','artifacts/pre-dispatch/manifest','python','linux-amd64','abi-v1','toolchain-sha','runtime-sha');
      UPDATE execution_artifacts SET lifecycle='READY',"sizeBytes"=1,"checksumSha256"=decode(repeat('de',32),'hex'),"readyAt"=now(),"expiresAt"=now()-interval '1 hour' WHERE id='${preDispatchArtifact}';
      UPDATE build_jobs SET "selectedArtifactId"='${preDispatchArtifact}' WHERE id='${preDispatchJob}';
      UPDATE interactive_executions SET "interactiveDisposition"='CANCELLED',"checkerDisposition"='CANCELLED' WHERE id='${preDispatchParent}';
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"buildAttemptId","runtimeIdentity","fencingVerified","terminationVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-00000000000d','pre-dispatch-build-settled','${preDispatchParent}',1,'${preDispatchAttempt}','pre-dispatch-build',true,true,true,decode(repeat('d1',32),'hex'),'SETTLED');`);
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, {
      kind: 'BUILD', attemptId: preDispatchAttempt, evidenceId: 'pre-dispatch-build-settled',
    }));
    for (const [expectedStatus, nextStatus] of [
      ['CREATED', 'BUILDING'], ['BUILDING', 'DISPATCHING'], ['DISPATCHING', 'RUNNING'], ['RUNNING', 'FINALIZING'],
    ]) {
      const current = await withExecutionTransaction(client, (tx) => lockParentGate(tx, preDispatchParent, 'UPDATE'));
      await withExecutionTransaction(client, (tx) => compareAndSetParent(tx, {
        executionId: preDispatchParent, expectedVersion: current.version, expectedStatus, nextStatus,
      }));
    }
    await withExecutionTransaction(client, (tx) => closeParentGate(tx, {
      executionId: preDispatchParent, cancellationId: 'stop-before-branches', requestedCause: 'USER_STOP', eventId: 'stop-before-branches-event',
    }));
    const preDispatchGate = await withExecutionTransaction(client, (tx) => lockParentGate(tx, preDispatchParent, 'UPDATE'));
    assert.equal(await withExecutionTransaction(client, (tx) => finalizeParent(tx, {
      executionId: preDispatchParent, expectedVersion: preDispatchGate.version, expectedStatus: 'STOPPING', terminalStatus: 'CANCELLED',
      finalResult: {
        id: '17000000-0000-4000-8000-00000000000c', parentStatus: 'CANCELLED', buildStatus: 'SUCCEEDED', buildFailureKind: null,
        interactiveStatus: null, checkerStatus: null, checkerVerdict: null, officialState: null, officialVerdict: null,
        submissionStatus: null, runtimeSettlement: 'SETTLED', formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
      }, eventId: 'pre-dispatch-parent-cancelled', payload: {},
    })), true);
    assert.equal(await withExecutionTransaction(client, (tx) => expireArtifactIfUnused(tx, preDispatchArtifact)), true,
      'artifact expires after Stop before branch creation closes all future consumers');
    assert.equal((await client.executionArtifact.findUnique({ where: { id: preDispatchArtifact }, select: { lifecycle: true } })).lifecycle, 'EXPIRED');

    // A branch consuming the newer Artifact B must not keep older Artifact A alive.
    const retryParent = 'a0000000-0000-4000-8000-00000000000d';
    const retryJob = 'b0000000-0000-4000-8000-00000000000d';
    const retryAttemptA = 'c0000000-0000-4000-8000-00000000000d';
    const retryAttemptB = 'c0000000-0000-4000-8000-00000000000e';
    const retryArtifactA = 'd0000000-0000-4000-8000-00000000000d';
    const retryArtifactB = 'd0000000-0000-4000-8000-00000000000e';
    const retrySession = '12000000-0000-4000-8000-00000000000d';
    const retryInteractiveAttempt = '13000000-0000-4000-8000-00000000000d';
    await raw(`${parent(retryParent, 'retry-artifact-a-b', 0, 'PLAYGROUND')}
      INSERT INTO build_jobs (id,"executionId",profile,"retryPolicy","deadlineAt",status) VALUES ('${retryJob}','${retryParent}','linux-amd64','{}',now()+interval '1 hour','SUCCEEDED');
      INSERT INTO build_attempts (id,"buildJobId",generation,"runtimeIdentity","launchGrantedAt","fencedAt") VALUES ('${retryAttemptA}','${retryJob}',1,'retry-build-a',now(),now());
      UPDATE build_jobs SET "currentAttemptId"='${retryAttemptA}',"currentGeneration"=1 WHERE id='${retryJob}';
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"buildAttemptId","runtimeIdentity","fencingVerified","terminationVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-00000000000e','retry-build-a-settled','${retryParent}',1,'${retryAttemptA}','retry-build-a',true,true,true,decode(repeat('e1',32),'hex'),'SETTLED');
      INSERT INTO execution_artifacts (id,"executionId","buildAttemptId",version,"objectKey","manifestKey",language,platform,"abiProfile","toolchainDigest","runtimeDigest") VALUES ('${retryArtifactA}','${retryParent}','${retryAttemptA}',1,'artifacts/retry/a','artifacts/retry/a-manifest','python','linux-amd64','abi-v1','toolchain-sha','runtime-sha');
      UPDATE execution_artifacts SET lifecycle='READY',"sizeBytes"=1,"checksumSha256"=decode(repeat('e2',32),'hex'),"readyAt"=now(),"expiresAt"=now()-interval '1 hour' WHERE id='${retryArtifactA}';
      UPDATE build_jobs SET "selectedArtifactId"='${retryArtifactA}' WHERE id='${retryJob}';`);
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, { kind: 'BUILD', attemptId: retryAttemptA, evidenceId: 'retry-build-a-settled' }));
    await raw(`INSERT INTO build_attempts (id,"buildJobId",generation,"runtimeIdentity","launchGrantedAt","fencedAt") VALUES ('${retryAttemptB}','${retryJob}',2,'retry-build-b',now(),now());
      UPDATE build_jobs SET "currentAttemptId"='${retryAttemptB}',"currentGeneration"=2 WHERE id='${retryJob}';
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"buildAttemptId","runtimeIdentity","fencingVerified","terminationVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-00000000000f','retry-build-b-settled','${retryParent}',2,'${retryAttemptB}','retry-build-b',true,true,true,decode(repeat('e3',32),'hex'),'SETTLED');
      INSERT INTO execution_artifacts (id,"executionId","buildAttemptId",version,"objectKey","manifestKey",language,platform,"abiProfile","toolchainDigest","runtimeDigest") VALUES ('${retryArtifactB}','${retryParent}','${retryAttemptB}',2,'artifacts/retry/b','artifacts/retry/b-manifest','python','linux-amd64','abi-v1','toolchain-sha','runtime-sha');
      UPDATE execution_artifacts SET lifecycle='READY',"sizeBytes"=1,"checksumSha256"=decode(repeat('e4',32),'hex'),"readyAt"=now(),"expiresAt"=now()+interval '1 hour' WHERE id='${retryArtifactB}';
      UPDATE build_jobs SET "selectedArtifactId"='${retryArtifactB}' WHERE id='${retryJob}';
      UPDATE interactive_executions SET "interactiveRequired"=true,"checkerRequired"=false,"checkerDisposition"='NOT_APPLICABLE' WHERE id='${retryParent}';
      INSERT INTO interactive_sessions (id,"executionId","artifactId","status","inputByteLimit") VALUES ('${retrySession}','${retryParent}','${retryArtifactB}','COMPLETED',1024);
      INSERT INTO interactive_attempts (id,"sessionId",generation,"runtimeIdentity","launchGrantedAt","fencedAt","outputEpoch") VALUES ('${retryInteractiveAttempt}','${retrySession}',1,'retry-interactive-b',now(),now(),'retry-output');
      UPDATE interactive_sessions SET "currentAttemptId"='${retryInteractiveAttempt}',"currentGeneration"=1 WHERE id='${retrySession}';
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"interactiveAttemptId","runtimeIdentity","fencingVerified","terminationVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-000000000010','retry-interactive-b-settled','${retryParent}',1,'${retryInteractiveAttempt}','retry-interactive-b',true,true,true,decode(repeat('e5',32),'hex'),'SETTLED');`);
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, { kind: 'BUILD', attemptId: retryAttemptB, evidenceId: 'retry-build-b-settled' }));
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, { kind: 'INTERACTIVE', attemptId: retryInteractiveAttempt, evidenceId: 'retry-interactive-b-settled' }));
    for (const [expectedStatus, nextStatus] of [
      ['CREATED', 'BUILDING'], ['BUILDING', 'DISPATCHING'], ['DISPATCHING', 'RUNNING'], ['RUNNING', 'FINALIZING'],
    ]) {
      const current = await withExecutionTransaction(client, (tx) => lockParentGate(tx, retryParent, 'UPDATE'));
      await withExecutionTransaction(client, (tx) => compareAndSetParent(tx, {
        executionId: retryParent, expectedVersion: current.version, expectedStatus, nextStatus,
      }));
    }
    const retryGate = await withExecutionTransaction(client, (tx) => lockParentGate(tx, retryParent, 'UPDATE'));
    assert.equal(await withExecutionTransaction(client, (tx) => finalizeParent(tx, {
      executionId: retryParent, expectedVersion: retryGate.version, expectedStatus: 'FINALIZING', terminalStatus: 'COMPLETED',
      finalResult: {
        id: '17000000-0000-4000-8000-00000000000d', parentStatus: 'COMPLETED', buildStatus: 'SUCCEEDED', buildFailureKind: null,
        interactiveStatus: 'COMPLETED', checkerStatus: null, checkerVerdict: null, officialState: null, officialVerdict: null,
        submissionStatus: null, runtimeSettlement: 'SETTLED', formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
      }, eventId: 'retry-parent-completed', payload: {},
    })), true);
    assert.equal(await withExecutionTransaction(client, (tx) => expireArtifactIfUnused(tx, retryArtifactA)), true,
      'old Artifact A expires although the completed branch references newer Artifact B');
    assert.equal((await client.executionArtifact.findUnique({ where: { id: retryArtifactA }, select: { lifecycle: true } })).lifecycle, 'EXPIRED');
    const duplicateAfterTerminal = await withExecutionTransaction(client, (tx) => insertOfficialEvaluationOnce(tx, {
      evaluation: evaluationInput('15000000-0000-4000-8000-000000000099'),
      projectionKinds: ['BUSINESS_EFFECT', 'TASK_VIEW'], notification: { eventId: 'unused-idempotent-notification', payload: {} },
    }));
    assert.deepEqual(duplicateAfterTerminal, { created: false, id: officialResult.id }, 'same-digest replay remains idempotent after terminalization');
    await assert.rejects(withExecutionTransaction(client, (tx) => insertOfficialEvaluationOnce(tx, {
      evaluation: { ...evaluationInput('15000000-0000-4000-8000-000000000099'), digest: Buffer.alloc(32, 0x52) },
      projectionKinds: ['BUSINESS_EFFECT', 'TASK_VIEW'], notification: { eventId: 'unused-conflict-notification', payload: {} },
    })), /OFFICIAL_EVALUATION_CONFLICT/);
    await rejected(`UPDATE execution_testcase_snapshots SET "inputData"='changed' WHERE id='${snapshot}';`, 'acceptance testcase snapshot cannot be modified');
    await assert.rejects(withExecutionTransaction(client, async (tx) => assertCurrentAttempt(tx, {
      table: 'build_attempts', id: ba2, generation: 0n, logicalId: job2,
      logicalColumn: 'buildJobId', logicalTable: 'build_jobs',
    })), /STALE_ATTEMPT_GENERATION/);
    await raw(`UPDATE checker_tasks SET status='INTERRUPTED',"retryBudget"=0 WHERE id='${task}';`);
    await rejected(`UPDATE checker_tasks SET status='QUEUED' WHERE id='${task}';`, 'interrupted CheckerTask cannot retry after budget exhaustion');
    await raw(`UPDATE checker_tasks SET "retryBudget"=1 WHERE id='${task}'; UPDATE checker_tasks SET status='QUEUED',"retryBudget"=0 WHERE id='${task}'; UPDATE checker_tasks SET status='INTERRUPTED',"retryBudget"=1 WHERE id='${task}'; UPDATE checker_tasks SET status='AC',verdict='ACCEPTED',"terminalEventId"='task-recovered-ac',"terminalDigest"=decode(repeat('ab',32),'hex') WHERE id='${task}';`);
    await rejected(`UPDATE checker_tasks SET status='WA',verdict='WRONG_ANSWER' WHERE id='${task}';`, 'terminal AC verdict cannot be overwritten');
    await assert.rejects(withExecutionTransaction(client, (tx) => acquireArtifactUse(tx, {
      artifactId: 'd0000000-0000-4000-8000-000000000099', executionId: p1, consumerKind: 'INTERACTIVE', consumerId: ia,
      interactiveAttemptId: ia,
    })), /ARTIFACT_BRANCH_SELECTION_MISMATCH/);
    await assert.rejects(withExecutionTransaction(client, (tx) => acquireArtifactUse(tx, {
      artifactId: artifact, executionId: p1, consumerKind: 'INTERACTIVE', consumerId: '13000000-0000-4000-8000-000000000099',
      interactiveAttemptId: '13000000-0000-4000-8000-000000000099',
    })), /ARTIFACT_CONSUMER_EXECUTION_MISMATCH/);
    await raw(`UPDATE interactive_attempts SET "fencedAt"=now() WHERE id='${ia}';`);
    await assert.rejects(withExecutionTransaction(client, (tx) => acquireArtifactUse(tx, {
      artifactId: artifact, executionId: p1, consumerKind: 'INTERACTIVE', consumerId: ia, interactiveAttemptId: ia,
    })), /ATTEMPT_FENCED/);
    await raw(`UPDATE interactive_attempts SET "fencedAt"=NULL WHERE id='${ia}';`);
    await withExecutionTransaction(client, (tx) => acquireArtifactUse(tx, {
      artifactId: artifact, executionId: p1, consumerKind: 'INTERACTIVE', consumerId: ia, interactiveAttemptId: ia,
    }));
    await withExecutionTransaction(client, (tx) => acquireArtifactUse(tx, {
      artifactId: artifact, executionId: p1, consumerKind: 'CHECKER', consumerId: checkerAttempt,
      checkerTaskAttemptId: checkerAttempt,
    }));
    await assert.rejects(withExecutionTransaction(client, (tx) => acquireArtifactUse(tx, {
      artifactId: artifact, executionId: p1, consumerKind: 'CHECKER', consumerId: checkerAttempt,
      checkerTaskAttemptId: checkerAttempt,
    })), /Unique constraint/);
    assert.equal(await withExecutionTransaction(client, (tx) => expireArtifactIfUnused(tx, artifact)), false,
      'READY Artifact remains pinned before Parent and required branches finish');
    await raw(`UPDATE build_jobs SET status='SUCCEEDED' WHERE id='${job1}';
      UPDATE checker_tasks SET status='AC',verdict='ACCEPTED',"terminalEventId"='task-two-ac',"terminalDigest"=decode(repeat('ac',32),'hex') WHERE id='${task2}';
      UPDATE checker_executions SET status='COMPLETED',verdict='ACCEPTED' WHERE id='${checker}';
      UPDATE interactive_sessions SET status='COMPLETED' WHERE id='${session}';
      UPDATE interactive_attempts SET "fencedAt"=now() WHERE id='${ia}';
      UPDATE checker_task_attempts SET "fencedAt"=now() WHERE id='${checkerAttempt}';
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"interactiveAttemptId","fencingVerified","terminationVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-000000000003','interactive-settled-ia','${p1}',1,'${ia}',true,true,true,decode(repeat('45',32),'hex'),'SETTLED');
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"checkerTaskAttemptId","fencingVerified","terminationVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-000000000004','checker-settled-task2','${p1}',1,'${checkerAttempt}',true,true,true,decode(repeat('56',32),'hex'),'SETTLED');`);
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, { kind: 'INTERACTIVE', attemptId: ia, evidenceId: 'interactive-settled-ia' }));
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, { kind: 'CHECKER', attemptId: checkerAttempt, evidenceId: 'checker-settled-task2' }));
    for (const [expectedStatus, nextStatus, expectedVersion] of [
      ['CREATED', 'BUILDING', 0n], ['BUILDING', 'DISPATCHING', 1n], ['DISPATCHING', 'RUNNING', 2n], ['RUNNING', 'FINALIZING', 3n],
    ]) {
      await withExecutionTransaction(client, async (tx) => {
        await lockParentGate(tx, p1, 'UPDATE');
        assert.equal(await compareAndSetParent(tx, { executionId: p1, expectedVersion, expectedStatus, nextStatus }), true);
      });
    }
    const acceptedEvaluation = await withExecutionTransaction(client, (tx) => insertOfficialEvaluationOnce(tx, {
      evaluation: {
        id: '15000000-0000-4000-8000-000000000001', submission: { connect: { id: submission } }, execution: { connect: { id: p1 } },
        state: 'FINAL', verdict: 'ACCEPTED', policyVersion: 'v1', metrics: {}, digest: Buffer.alloc(32, 0x71),
      },
      projectionKinds: ['BUSINESS_EFFECT', 'TASK_VIEW'], notification: { eventId: 'official-commit-p1', payload: {} },
    }));
    assert.equal(acceptedEvaluation.created, true, 'full Checker result authorizes official AC independently of Interactive');
    const p1Gate = await withExecutionTransaction(client, (tx) => lockParentGate(tx, p1, 'UPDATE'));
    assert.equal(await withExecutionTransaction(client, (tx) => finalizeParent(tx, {
      executionId: p1, expectedVersion: p1Gate.version, expectedStatus: 'FINALIZING', terminalStatus: 'COMPLETED',
      finalResult: {
        id: '17000000-0000-4000-8000-000000000001', officialEvaluationId: acceptedEvaluation.id,
        parentStatus: 'COMPLETED', buildStatus: 'SUCCEEDED', buildFailureKind: null, interactiveStatus: 'COMPLETED',
        checkerStatus: 'COMPLETED', checkerVerdict: 'ACCEPTED', officialState: 'FINAL', officialVerdict: 'ACCEPTED',
        submissionStatus: 'ACCEPTED', runtimeSettlement: 'SETTLED', formatVersion: 1,
        interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
      },
      eventId: 'parent-finalized-p1', payload: { status: 'COMPLETED' },
    })), true);
    assert.equal(await withExecutionTransaction(client, (tx) => expireArtifactIfUnused(tx, artifact)), false,
      'active durable ArtifactUse pins prevent GC after all branches settle');
    await rejected(`UPDATE execution_final_results SET "safeMetrics"='{"lateCleanup":true}' WHERE "executionId"='${p1}';`,
      'late cleanup cannot rewrite immutable final snapshot');
    await rejected(`INSERT INTO execution_testcase_snapshots (id,"executionId",ordinal,visibility,"inputData","expectedOutput","checkerConfig",digest) VALUES ('e0000000-0000-4000-8000-000000000098','${p1}',0,'PUBLIC','late','late','{}',decode(repeat('ef',32),'hex'));`,
      'sealed acceptance snapshot cannot accept a late testcase');
    await raw(`UPDATE execution_artifacts SET "expiresAt"="expiresAt"+interval '1 day' WHERE id='${artifact}'; UPDATE execution_artifacts SET "expiresAt"=now()-interval '1 hour' WHERE id='${artifact}';`);
    const inboxResults = await Promise.all([1, 2].map(() => withExecutionTransaction(client, (tx) => acceptInboxEvent(tx, {
      consumer: 'integration', eventId: 'event-1', digest: Buffer.alloc(32, 1), disposition: 'APPLIED', aggregateId: p1,
    }))));
    assert.deepEqual(inboxResults.sort(), ['DUPLICATE', 'INSERTED'], 'duplicate inbox deliveries converge to one durable row');
    const inboxConflict = await withExecutionTransaction(client, (tx) => acceptInboxEvent(tx, {
      consumer: 'integration', eventId: 'event-1', digest: Buffer.alloc(32, 9), disposition: 'APPLIED', aggregateId: p1,
    }));
    assert.equal(inboxConflict, 'DIGEST_CONFLICT');
    assert.equal(await client.executionInboxConflict.count({ where: { consumer: 'integration', eventId: 'event-1' } }), 1, 'conflicting event digest is durably quarantinable');
    const receiptResults = await Promise.all([
      withExecutionTransaction(client, (tx) => acceptRequestReceipt(tx, {
        ownerId: ids.user, requestType: 'PROBLEM_SUBMIT', idempotencyKey: 'same-request',
        requestDigest: Buffer.alloc(32, 2), protocol: 'CANONICAL', acceptedResourceId: p3,
      })),
      withExecutionTransaction(client, (tx) => acceptRequestReceipt(tx, {
        ownerId: ids.user, requestType: 'PROBLEM_SUBMIT', idempotencyKey: 'same-request',
        requestDigest: Buffer.alloc(32, 2), protocol: 'CANONICAL', acceptedResourceId: p4,
      })),
    ]);
    assert.deepEqual(receiptResults.map((result) => result.kind).sort(), ['INSERTED', 'REPLAY']);
    assert.equal(new Set(receiptResults.map((result) => result.acceptedResourceId)).size, 1, 'replay returns the first accepted resource');
    const receiptConflict = await withExecutionTransaction(client, (tx) => acceptRequestReceipt(tx, {
      ownerId: ids.user, requestType: 'PROBLEM_SUBMIT', idempotencyKey: 'same-request',
      requestDigest: Buffer.alloc(32, 3), protocol: 'CANONICAL', acceptedResourceId: p4,
    }));
    assert.equal(receiptConflict.kind, 'CONFLICT', 'same key with different request digest is rejected');
    await assert.rejects(withExecutionTransaction(client, async (tx) => {
      await enqueueExecutionOutbox(tx, { eventId: 'rollback-event', eventType: 'TEST', eventVersion: 1, executionId: p4, aggregateId: p4, payload: { test: true } });
      throw new Error('force rollback');
    }), /force rollback/);
    assert.equal((await raw(`SELECT count(*)::int AS n FROM execution_outbox WHERE "eventId"='rollback-event'`)).rows[0].n, 0, 'rollback removes outbox insert');

    const reservation = '1b000000-0000-4000-8000-000000000001';
    await raw(`INSERT INTO execution_reservations (id,"executionId","userId",pool,profile,"buildAttemptId",generation,"resourceVector",status) VALUES ('${reservation}','${p2}','${ids.user}','BUILD','linux-amd64','${ba2}',1,'{}','CLAIMED');`);
    await rejected(`UPDATE execution_reservations SET status='REVOKED',"releasedAt"=now() WHERE id='${reservation}';`, 'CLAIMED reservation cannot bypass settlement via REVOKED');
    await assert.rejects(withExecutionTransaction(client, (tx) => releaseReservationAfterSettlement(tx, reservation, 'test-evidence')), /RUNTIME_NOT_SETTLED/);
    const evidenceId = 'build-no-launch-ba2';
    await raw(`INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"buildAttemptId","noLaunchVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-000000000002','${evidenceId}','${p2}',1,'${ba2}',true,true,decode(repeat('34',32),'hex'),'SETTLED');`);
    await assert.rejects(withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, { kind: 'BUILD', attemptId: ba2, evidenceId: 'wrong-evidence' })), /SETTLEMENT_EVIDENCE_IDENTITY_MISMATCH/);
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, { kind: 'BUILD', attemptId: ba2, evidenceId }));
    const released = await withExecutionTransaction(client, (tx) => releaseReservationAfterSettlement(tx, reservation, evidenceId));
    assert.equal(released, true, 'reservation releases after persisted SETTLED state');
    assert.equal(await withExecutionTransaction(client, (tx) => releaseReservationAfterSettlement(tx, reservation, evidenceId)), false,
      'reservation release is idempotent and happens once');

    // Cancellation fence and business mutation serialize on the Parent row.
    const gateParent = 'a0000000-0000-4000-8000-000000000004';
    let signalLocked;
    const locked = new Promise((resolve) => { signalLocked = resolve; });
    let releaseGate;
    const continueClose = new Promise((resolve) => { releaseGate = resolve; });
    const closer = withExecutionTransaction(client, async (tx) => {
      await lockParentGate(tx, gateParent, 'UPDATE');
      signalLocked();
      await continueClose;
      return closeParentGate(tx, { executionId: gateParent, cancellationId: 'cancel-p4', requestedCause: 'USER_STOP', eventId: 'stop-p4' });
    });
    await locked;
    const mutation = withExecutionTransaction(client, async (tx) => {
      await assertParentGateOpen(tx, gateParent);
      return 'MUTATED';
    }).then((value) => ({ value }), (error) => ({ error }));
    const stopVsFinal = withExecutionTransaction(client, (tx) => insertOfficialEvaluationOnce(tx, {
      evaluation: {
        id: '15000000-0000-4000-8000-000000000004', submission: { connect: { id: submission4 } }, execution: { connect: { id: gateParent } },
        state: 'FINAL', verdict: 'COMPILE_ERROR', policyVersion: 'v1', metrics: {}, digest: Buffer.alloc(32, 0x61),
      },
      projectionKinds: ['BUSINESS_EFFECT', 'TASK_VIEW'], notification: { eventId: 'must-not-commit-p4-final', payload: {} },
    })).then((value) => ({ value }), (error) => ({ error }));
    releaseGate();
    assert.equal((await closer).closed, true, 'first committed user Stop closes gate and stores cancellation intent');
    assert.equal((await withExecutionTransaction(client, (tx) => closeParentGate(tx, {
      executionId: gateParent, cancellationId: 'cancel-p4', requestedCause: 'SYSTEM_FAILURE', eventId: 'stop-p4-replay',
    }))).closed, false, 'same cancellation identity is idempotent and preserves first cause');
    await assert.rejects(withExecutionTransaction(client, (tx) => closeParentGate(tx, {
      executionId: gateParent, cancellationId: 'different-cancel', requestedCause: 'SYSTEM_FAILURE', eventId: 'stop-p4-conflict',
    })), /EXECUTION_GATE_ALREADY_CLOSED/);
    assert.match((await stopVsFinal).error?.message ?? '', /PARENT_ALREADY_TERMINAL_OR_CLOSED/,
      'Stop committed first prevents a new FINAL official disposition');
    const mutationResult = await mutation;
    assert.notEqual(mutationResult.value, 'MUTATED', 'mutation cannot pass a closed Parent gate');
    assert.equal((await raw(`SELECT "gateClosedAt" IS NOT NULL AS closed FROM interactive_executions WHERE id='${gateParent}'`)).rows[0].closed, true);
    const incomplete = await withExecutionTransaction(client, (tx) => insertOfficialEvaluationOnce(tx, {
      evaluation: {
        id: '15000000-0000-4000-8000-000000000005', submission: { connect: { id: submission4 } }, execution: { connect: { id: gateParent } },
        state: 'INCOMPLETE', verdict: null, incompleteCause: 'USER_CANCELLED', policyVersion: 'v1', metrics: {}, digest: Buffer.alloc(32, 0x62),
      },
      projectionKinds: ['BUSINESS_EFFECT', 'TASK_VIEW'], notification: { eventId: 'official-incomplete-p4', payload: {} },
    }));
    assert.equal(incomplete.created, true, 'closure can commit INCOMPLETE with projection and notification intents');
    assert.equal(await client.executionOutbox.count({ where: { eventId: 'stop-p4' } }), 1, 'cancellation intent is durable with the gate close');
    await raw(`UPDATE interactive_executions SET "interactiveDisposition"='NOT_STARTED',"checkerDisposition"='NOT_STARTED' WHERE id='${gateParent}';`);
    const incompleteGate = await withExecutionTransaction(client, (tx) => lockParentGate(tx, gateParent, 'UPDATE'));
    assert.equal(await withExecutionTransaction(client, (tx) => finalizeParent(tx, {
      executionId: gateParent, expectedVersion: incompleteGate.version, expectedStatus: 'STOPPING', terminalStatus: 'CANCELLED',
      finalResult: {
        id: '17000000-0000-4000-8000-000000000004', officialEvaluationId: incomplete.id,
        parentStatus: 'CANCELLED', buildStatus: 'FAILED', buildFailureKind: 'COMPILE_ERROR',
        interactiveStatus: null, checkerStatus: null, checkerVerdict: null,
        officialState: 'INCOMPLETE', officialVerdict: null, submissionStatus: 'SYSTEM_ERROR', runtimeSettlement: 'SETTLED',
        formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
      }, eventId: 'incomplete-parent-finalized', payload: {},
    })), true, 'INCOMPLETE official disposition retains the legacy SYSTEM_ERROR fallback');

    // A terminal Parent can still retain its Artifact while a queued CheckerTask may consume it.
    const gcParent = 'a0000000-0000-4000-8000-000000000006';
    const gcJob = 'b0000000-0000-4000-8000-000000000006';
    const gcAttempt = 'c0000000-0000-4000-8000-000000000006';
    const gcArtifact = 'd0000000-0000-4000-8000-000000000006';
    const gcSnapshot = 'e0000000-0000-4000-8000-000000000006';
    const gcSnapshot2 = 'e0000000-0000-4000-8000-000000000007';
    const gcChecker = 'f0000000-0000-4000-8000-000000000006';
    const gcTask = '11000000-0000-4000-8000-000000000006';
    const gcRetryTask = '11000000-0000-4000-8000-000000000007';
    const gcSession = '12000000-0000-4000-8000-000000000006';
    const gcInteractiveAttempt = '13000000-0000-4000-8000-000000000006';
    const gcCheckerAttempt = '13000000-0000-4000-8000-000000000007';
    await raw(`${parent(gcParent, 'gc-queued-task', 2, 'PROBLEM_TRIAL')}
      INSERT INTO build_jobs (id,"executionId",profile,"retryPolicy","deadlineAt",status) VALUES ('${gcJob}','${gcParent}','linux-amd64','{}',now()+interval '1 hour','SUCCEEDED');
      INSERT INTO build_attempts (id,"buildJobId",generation,"settlementStatus") VALUES ('${gcAttempt}','${gcJob}',1,'PENDING');
      INSERT INTO execution_artifacts (id,"executionId","buildAttemptId",version,"objectKey","manifestKey",language,platform,"abiProfile","toolchainDigest","runtimeDigest") VALUES ('${gcArtifact}','${gcParent}','${gcAttempt}',1,'artifacts/${gcParent}/a1','artifacts/${gcParent}/manifest','python','linux-amd64','abi-v1','toolchain-sha','runtime-sha');
      UPDATE execution_artifacts SET lifecycle='READY',"sizeBytes"=1,"checksumSha256"=decode(repeat('ac',32),'hex'),"readyAt"=now(),"expiresAt"=now()-interval '1 hour' WHERE id='${gcArtifact}';
      UPDATE build_jobs SET "selectedArtifactId"='${gcArtifact}' WHERE id='${gcJob}';
      INSERT INTO execution_testcase_snapshots (id,"executionId",ordinal,visibility,"inputData","expectedOutput","checkerConfig",digest) VALUES ('${gcSnapshot}','${gcParent}',0,'PUBLIC','1','1','{}',decode(repeat('ef',32),'hex')),('${gcSnapshot2}','${gcParent}',1,'PUBLIC','2','2','{}',decode(repeat('ef',32),'hex'));
      INSERT INTO checker_executions (id,"executionId","artifactId","snapshotRevision",profile,"policyVersion","requiredCount","shardCount") VALUES ('${gcChecker}','${gcParent}','${gcArtifact}',1,'linux-amd64','v1',2,1);
      INSERT INTO checker_tasks (id,"checkerExecutionId","snapshotId",profile,ordinal,"shardId",status,"retryBudget","retryPolicy","nextEligibleAt") VALUES ('${gcTask}','${gcChecker}','${gcSnapshot}','linux-amd64',0,0,'QUEUED',0,'{}',NULL),('${gcRetryTask}','${gcChecker}','${gcSnapshot2}','linux-amd64',1,0,'QUEUED',2,'{}',NULL);
      INSERT INTO checker_task_attempts (id,"taskId",generation,"runtimeIdentity","launchGrantedAt") VALUES ('${gcCheckerAttempt}','${gcRetryTask}',1,'gc-checker-runtime',now());
      UPDATE checker_tasks SET status='RUNNING',"currentAttemptId"='${gcCheckerAttempt}',"currentGeneration"=1,"nextEligibleAt"=NULL WHERE id='${gcRetryTask}';
      INSERT INTO interactive_sessions (id,"executionId","artifactId","inputByteLimit") VALUES ('${gcSession}','${gcParent}','${gcArtifact}',1024);
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"buildAttemptId","noLaunchVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-000000000008','gc-build-no-launch','${gcParent}',1,'${gcAttempt}',true,true,decode(repeat('89',32),'hex'),'SETTLED');
      INSERT INTO interactive_attempts (id,"sessionId",generation,"outputEpoch") VALUES ('${gcInteractiveAttempt}','${gcSession}',1,'gc-race-epoch');
      UPDATE interactive_sessions SET status='STARTING',"currentAttemptId"='${gcInteractiveAttempt}',"currentGeneration"=1 WHERE id='${gcSession}';`);
    let signalAcquired;
    const acquired = new Promise((resolve) => { signalAcquired = resolve; });
    let releaseAcquire;
    const holdAcquire = new Promise((resolve) => { releaseAcquire = resolve; });
    const acquiring = withExecutionTransaction(client, async (tx) => {
      await acquireArtifactUse(tx, { artifactId: gcArtifact, executionId: gcParent, consumerKind: 'INTERACTIVE',
        consumerId: gcInteractiveAttempt, interactiveAttemptId: gcInteractiveAttempt });
      signalAcquired();
      await holdAcquire;
    });
    await Promise.race([acquired, acquiring.then(() => { throw new Error('artifact acquisition transaction completed before test barrier'); })]);
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, {
      kind: 'BUILD', attemptId: gcAttempt, evidenceId: 'gc-build-no-launch',
    }));
    const closingGcParent = withExecutionTransaction(client, (tx) => closeParentGate(tx, {
      executionId: gcParent, cancellationId: 'cancel-gc-parent', requestedCause: 'USER_STOP', eventId: 'cancel-gc-parent',
    }));
    releaseAcquire();
    await acquiring;
    await closingGcParent;
    await raw(`INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"interactiveAttemptId","noLaunchVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-000000000006','gc-race-no-launch','${gcParent}',1,'${gcInteractiveAttempt}',true,true,decode(repeat('67',32),'hex'),'SETTLED');
      UPDATE interactive_sessions SET status='CANCELLED' WHERE id='${gcSession}'; UPDATE checker_executions SET status='CANCELLED' WHERE id='${gcChecker}';
      UPDATE checker_tasks SET status='CANCELLED',"nextEligibleAt"=NULL WHERE "checkerExecutionId"='${gcChecker}';
      UPDATE checker_task_attempts SET "fencedAt"=now() WHERE id='${gcCheckerAttempt}';
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"checkerTaskAttemptId","runtimeIdentity","fencingVerified","terminationVerified","resourceCleanupVerified","evidenceDigest",settlement) VALUES ('19000000-0000-4000-8000-000000000009','gc-checker-settled','${gcParent}',1,'${gcCheckerAttempt}','gc-checker-runtime',true,true,true,decode(repeat('91',32),'hex'),'SETTLED');`);
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, {
      kind: 'INTERACTIVE', attemptId: gcInteractiveAttempt, evidenceId: 'gc-race-no-launch',
    }));
    await withExecutionTransaction(client, (tx) => settleAttemptFromEvidence(tx, {
      kind: 'CHECKER', attemptId: gcCheckerAttempt, evidenceId: 'gc-checker-settled',
    }));
    const gcGate = await withExecutionTransaction(client, (tx) => lockParentGate(tx, gcParent, 'UPDATE'));
    await assert.rejects(withExecutionTransaction(client, (tx) => finalizeParent(tx, {
      executionId: gcParent, expectedVersion: gcGate.version, expectedStatus: 'STOPPING', terminalStatus: 'EXPIRED',
      finalResult: {
        id: '17000000-0000-4000-8000-000000000096', parentStatus: 'EXPIRED', buildStatus: 'SUCCEEDED',
        buildFailureKind: null, interactiveStatus: 'CANCELLED', checkerStatus: 'CANCELLED', checkerVerdict: null,
        officialState: null, officialVerdict: null, submissionStatus: null, runtimeSettlement: 'SETTLED',
        formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
      }, eventId: 'parent-expired-wrong-cause', payload: {},
    })), /EXPIRED_REQUIRES_DEADLINE_CAUSE/);
    assert.equal(await withExecutionTransaction(client, (tx) => finalizeParent(tx, {
      executionId: gcParent, expectedVersion: gcGate.version, expectedStatus: 'STOPPING', terminalStatus: 'CANCELLED',
      finalResult: {
        id: '17000000-0000-4000-8000-000000000006', parentStatus: 'CANCELLED', buildStatus: 'SUCCEEDED',
        buildFailureKind: null, interactiveStatus: 'CANCELLED', checkerStatus: 'CANCELLED', checkerVerdict: null,
        officialState: null, officialVerdict: null, submissionStatus: null, runtimeSettlement: 'SETTLED',
        formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {},
      },
      eventId: 'parent-finalized-gc-parent', payload: { status: 'CANCELLED' },
    })), true);
    assert.equal(await withExecutionTransaction(client, (tx) => expireArtifactIfUnused(tx, gcArtifact)), false,
      'active durable ArtifactUse pin prevents GC after Parent terminalization');
    assert.equal((await client.executionArtifact.findUnique({ where: { id: gcArtifact }, select: { lifecycle: true } })).lifecycle, 'READY');
    await rejected(`UPDATE execution_artifacts SET lifecycle='FAILED' WHERE id='${artifact}';`, 'READY Artifact quarantine requires an explicit integrity cause');
    await raw(`UPDATE execution_artifacts SET lifecycle='FAILED',"quarantineCause"='integration integrity check' WHERE id='${artifact}';`);
    await rejected(`UPDATE execution_artifacts SET "checksumSha256"=decode(repeat('ff',32),'hex') WHERE id='${artifact}';`,
      'verified metadata stays immutable after Artifact quarantine');
    await rejected(`UPDATE execution_artifacts SET lifecycle='READY' WHERE id='${artifact}';`, 'FAILED Artifact cannot return to READY');

    assert.equal(await client.executionFinalResult.count({ where: { executionId: p3 } }), 1);
    assert.equal(await client.executionOutbox.count({ where: { eventId: 'parent-finalized-p3' } }), 1);
    assert.equal(await withExecutionTransaction(client, (tx) => finalizeParent(tx, {
      executionId: p3,
      expectedVersion: 2n,
      expectedStatus: 'FINALIZING',
      terminalStatus: 'COMPLETED',
      finalResult: { id: '17000000-0000-4000-8000-000000000099', officialEvaluationId: officialResult.id,
        parentStatus: 'COMPLETED', buildStatus: 'FAILED', buildFailureKind: 'COMPILE_ERROR',
        interactiveStatus: null, checkerStatus: null, checkerVerdict: null, officialState: 'FINAL', officialVerdict: 'COMPILE_ERROR',
        submissionStatus: 'COMPILE_ERROR', runtimeSettlement: 'SETTLED', formatVersion: 1, interactiveSummary: {}, checkerSummary: {}, safeMetrics: {} },
      eventId: 'parent-finalized-p3-retry',
      payload: { status: 'COMPLETED' },
    })), false, 'finalization CAS prevents terminal result overwrite');

    // BE-2.2 canonical acceptance integration tests run against this disposable migrated DB.
    assert.equal(resolveCanonicalEnabled('PLAYGROUND', { CANONICAL_PLAYGROUND_ENABLED: true, CANONICAL_TRIAL_ENABLED: false, CANONICAL_SUBMIT_ENABLED: false }), true);
    assert.equal(resolveCanonicalEnabled('PROBLEM_TRIAL', { CANONICAL_PLAYGROUND_ENABLED: true, CANONICAL_TRIAL_ENABLED: false, CANONICAL_SUBMIT_ENABLED: true }), false);
    assert.equal(resolveCanonicalEnabled('PROBLEM_SUBMIT', { CANONICAL_PLAYGROUND_ENABLED: false, CANONICAL_TRIAL_ENABLED: true, CANONICAL_SUBMIT_ENABLED: true }), true);
    const acceptanceSettings = {
      canonicalEnabled: true, maxSnapshotBytes: 1024 * 1024, userWorkLimit: 1000, globalWorkLimit: 1000,
      outputLimitBytes: 1024 * 1024, policyVersion: 'integration-v1', submissionTimeoutSeconds: 1800,
      buildMaxAttempts: 1,
      cppImageDigest: `sha256:${'a'.repeat(64)}`, pythonImageDigest: `sha256:${'b'.repeat(64)}`,
    };
    const hiddenTestcaseId = randomUUID();
    await client.testcase.create({ data: { id: hiddenTestcaseId, problemId: ids.problem, inputData: 'hidden-input',
      expectedOutput: 'hidden-output', isHidden: true, orderIndex: 2, version: 1 } });
    await client.roadmapProblem.create({ data: { roadmapId: ids.roadmap, problemId: ids.problem, orderIndex: 4 } });

    const playgroundRequest = { type: 'PLAYGROUND', ownerId: ids.user, idempotencyKey: `be22-play-${randomUUID()}`,
      language: 'python', sourceCode: 'print(7 + 13)' };
    const playgroundAccepted = await acceptExecutionRequest(playgroundRequest, { client, settings: acceptanceSettings });
    assert.equal(playgroundAccepted.status, 'BUILDING');
    assert.equal(await client.submission.count({ where: { executionId: playgroundAccepted.executionId } }), 0);
    assert.equal(await client.executionTestcaseSnapshot.count({ where: { executionId: playgroundAccepted.executionId } }), 0);
    assert.equal(await client.interactiveExecution.count({ where: { id: playgroundAccepted.executionId, interactiveRequired: true, checkerRequired: false } }), 1);
    assert.equal(await client.admissionWorkQuota.findUnique({ where: { executionId: playgroundAccepted.executionId } }), null,
      'Playground does not reserve Checker admission work');

    const trialRequest = { type: 'PROBLEM_TRIAL', ownerId: ids.user, idempotencyKey: `be22-trial-${randomUUID()}`,
      problemId: ids.problem, language: 'cpp', sourceCode: '#include <iostream>\nint main(){return 0;}' };
    const trialAccepted = await acceptExecutionRequest(trialRequest, { client, settings: acceptanceSettings });
    const trialSnapshots = await client.executionTestcaseSnapshot.findMany({ where: { executionId: trialAccepted.executionId }, orderBy: { ordinal: 'asc' } });
    assert.equal(trialSnapshots.length, 1, 'Trial captures only public testcase rows');
    assert.equal(trialSnapshots[0].visibility, 'PUBLIC');
    assert.equal((await client.admissionWorkQuota.findUnique({ where: { executionId: trialAccepted.executionId } })).totalWorkUnits, 1n,
      'Trial reserves exactly its public Checker work units');
    assert.equal(JSON.stringify(trialAccepted).includes('hidden-input'), false, 'response must not expose hidden input');
    assert.equal((await client.interactiveExecution.findUnique({ where: { id: trialAccepted.executionId } })).snapshotSealedAt instanceof Date, true);

    const submitRequest = { type: 'PROBLEM_SUBMIT', ownerId: ids.user, idempotencyKey: `be22-submit-${randomUUID()}`,
      problemId: ids.problem, language: 'python', sourceCode: 'print(input())' };
    const submitAccepted = await acceptExecutionRequest(submitRequest, { client, settings: acceptanceSettings });
    assert.ok(submitAccepted.submissionId);
    assert.equal(await client.submission.count({ where: { executionId: submitAccepted.executionId } }), 1);
    assert.equal(await client.submission.count({ where: { id: submitAccepted.submissionId, status: 'PENDING', totalTestcases: 2 } }), 1);
    assert.equal(await client.executionTestcaseSnapshot.count({ where: { executionId: submitAccepted.executionId } }), 2);
    assert.equal((await client.admissionWorkQuota.findUnique({ where: { executionId: submitAccepted.executionId } })).totalWorkUnits, 2n,
      'official Submit reserves exactly its public and hidden snapshot work units');
    assert.equal(await client.executionProgressScope.count({ where: { executionId: submitAccepted.executionId, roadmapId: ids.roadmap } }), 1);
    assert.equal(await client.checkerExecution.count({ where: { executionId: submitAccepted.executionId } }), 0, 'branches wait for Artifact READY');
    assert.equal(await client.interactiveSession.count({ where: { executionId: submitAccepted.executionId } }), 0, 'session waits for Artifact READY');
    assert.equal(await client.buildJob.count({ where: { executionId: submitAccepted.executionId } }), 1);
    const acceptedBuildPolicy = await client.buildJob.findUnique({ where: { executionId: submitAccepted.executionId }, select: { retryBudget: true, retryPolicy: true } });
    assert.equal(acceptedBuildPolicy.retryBudget, 0);
    assert.deepEqual(acceptedBuildPolicy.retryPolicy, { maxAttempts: 1, policyVersion: 'integration-v1' });
    for (const maxAttempts of [0, 2, 4]) {
      const policyRequest = { ...playgroundRequest, idempotencyKey: `be22-build-policy-${maxAttempts}-${randomUUID()}` };
      await assert.rejects(acceptExecutionRequest(policyRequest, { client, settings: { ...acceptanceSettings, buildMaxAttempts: maxAttempts } }),
        /INVALID_BUILD_RETRY_POLICY/);
    }
    assert.equal(await client.buildAttempt.count({ where: { buildJob: { executionId: submitAccepted.executionId }, generation: 1n } }), 1);
    assert.equal(await client.executionArtifact.count({ where: { executionId: submitAccepted.executionId, lifecycle: 'BUILDING' } }), 1);
    assert.equal(await client.executionOutbox.count({ where: { executionId: submitAccepted.executionId, eventType: 'BuildRequested' } }), 1);

    const replayAfterFlagOff = await acceptExecutionRequest(submitRequest, { client, settings: { ...acceptanceSettings, canonicalEnabled: false } });
    assert.equal(replayAfterFlagOff.executionId, submitAccepted.executionId);
    assert.equal(replayAfterFlagOff.submissionId, submitAccepted.submissionId);
    assert.equal(replayAfterFlagOff.replayed, true);
    await acceptExecutionRequest(submitRequest, { client, settings: { ...acceptanceSettings, buildMaxAttempts: 4 } });
    assert.deepEqual(await client.buildJob.findUnique({ where: { executionId: submitAccepted.executionId }, select: { retryBudget: true, retryPolicy: true } }), acceptedBuildPolicy,
      'replay and later policy configuration cannot rewrite the accepted Build retry policy');
    await assert.rejects(acceptExecutionRequest({ ...submitRequest, sourceCode: 'print(0)' }, { client, settings: { ...acceptanceSettings, canonicalEnabled: false } }),
      error => error?.code === 'IDEMPOTENCY_CONFLICT');
    const concurrentKeyRequest = { ...playgroundRequest, idempotencyKey: `be22-concurrent-${randomUUID()}` };
    const concurrentAccepts = await Promise.all([
      acceptExecutionRequest(concurrentKeyRequest, { client, settings: acceptanceSettings }),
      acceptExecutionRequest(concurrentKeyRequest, { client, settings: acceptanceSettings }),
    ]);
    assert.equal(concurrentAccepts[0].executionId, concurrentAccepts[1].executionId);
    assert.equal(await client.interactiveExecution.count({ where: { id: concurrentAccepts[0].executionId } }), 1,
      'concurrent duplicate requests create one Parent');
    const differentOwnerId = randomUUID();
    await client.user.create({ data: { id: differentOwnerId, name: 'Other Fixture', email: `${differentOwnerId}@example.test`, pwd: 'hash', role: 'STUDENT' } });
    const differentOwnerReplayKey = `be22-user-scope-${randomUUID()}`;
    const ownerOne = await acceptExecutionRequest({ ...playgroundRequest, idempotencyKey: differentOwnerReplayKey }, { client, settings: acceptanceSettings });
    const ownerTwo = await acceptExecutionRequest({ ...playgroundRequest, ownerId: differentOwnerId, idempotencyKey: differentOwnerReplayKey }, { client, settings: acceptanceSettings });
    assert.notEqual(ownerOne.executionId, ownerTwo.executionId, 'idempotency keys are owner scoped');

    const sealedSnapshot = trialSnapshots[0];
    await assert.rejects(client.executionTestcaseSnapshot.update({ where: { id: sealedSnapshot.id }, data: { inputData: 'mutated' } }),
      'database trigger rejects post-acceptance snapshot mutation');
    await client.problem.update({ where: { id: ids.problem }, data: { timeLimit: 3210, memoryLimit: 384, checkerType: 'FLOAT' } });
    const frozenExecution = await client.interactiveExecution.findUnique({ where: { id: trialAccepted.executionId } });
    assert.equal(frozenExecution.snapshotRevision, 1);
    assert.equal(frozenExecution.limits.timeLimitMs, 1000);
    assert.equal(frozenExecution.limits.memoryLimitMiB, 256);
    assert.deepEqual(trialSnapshots[0].checkerConfig, { type: 'TOKENS' });
    const sourceDigest = await client.interactiveExecution.findUnique({ where: { id: trialAccepted.executionId }, select: { sourceDigest: true } });
    assert.equal(Buffer.from(sourceDigest.sourceDigest).length, 32);

    // Problem FOR SHARE versus admin FOR UPDATE: acceptance waits and captures one complete version.
    let signalEditLock;
    const lockedProblemEdit = new Promise(resolve => { signalEditLock = resolve; });
    let releaseProblemEdit;
    const waitForEdit = new Promise(resolve => { releaseProblemEdit = resolve; });
    const editing = client.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM problems WHERE id = ${ids.problem}::uuid FOR UPDATE`;
      signalEditLock();
      await waitForEdit;
      const currentVersion = (await tx.problem.findUnique({ where: { id: ids.problem }, select: { testcaseVersion: true } })).testcaseVersion;
      await tx.testcase.updateMany({ where: { problemId: ids.problem, deletedAt: null }, data: { deletedAt: new Date() } });
      await tx.testcase.create({ data: { problemId: ids.problem, inputData: 'new-public', expectedOutput: 'new-answer', isHidden: false, orderIndex: 1, version: currentVersion + 1 } });
      await tx.testcase.create({ data: { problemId: ids.problem, inputData: 'new-hidden', expectedOutput: 'new-secret', isHidden: true, orderIndex: 2, version: currentVersion + 1 } });
      await tx.problem.update({ where: { id: ids.problem }, data: { testcaseVersion: { increment: 1 } } });
    }, { timeout: 15000 });
    await lockedProblemEdit;
    const concurrentSnapshotRequest = { type: 'PROBLEM_SUBMIT', ownerId: ids.user, idempotencyKey: `be22-snapshot-race-${randomUUID()}`,
      problemId: ids.problem, language: 'cpp', sourceCode: 'int main(){return 0;}' };
    let acceptanceFinishedDuringEdit = false;
    const acceptingDuringEdit = acceptExecutionRequest(concurrentSnapshotRequest, { client, settings: acceptanceSettings })
      .finally(() => { acceptanceFinishedDuringEdit = true; });
    await delay(75);
    assert.equal(acceptanceFinishedDuringEdit, false, 'acceptance waits behind the admin Problem update lock');
    releaseProblemEdit();
    await editing;
    const raceAccepted = await acceptingDuringEdit;
    const raceSnapshots = await client.executionTestcaseSnapshot.findMany({ where: { executionId: raceAccepted.executionId } });
    assert.equal(raceSnapshots.length, 2);
    assert.equal(new Set(raceSnapshots.map(snapshot => snapshot.sourceVersion)).size, 1, 'snapshot cannot mix testcase versions');
    assert.ok(raceSnapshots.every(snapshot => snapshot.sourceVersion === 2));
    assert.ok(raceSnapshots.some(snapshot => snapshot.inputData === 'new-public'));
    assert.ok(raceSnapshots.some(snapshot => snapshot.inputData === 'new-hidden'));
    await client.testcase.updateMany({ where: { problemId: ids.problem, deletedAt: null }, data: { deletedAt: new Date() } });
    assert.deepEqual(await client.executionTestcaseSnapshot.findMany({ where: { executionId: raceAccepted.executionId }, orderBy: { ordinal: 'asc' } }), raceSnapshots,
      'later testcase edits do not mutate the accepted snapshot');

    const trialZeroRequest = { type: 'PROBLEM_TRIAL', ownerId: ids.user, idempotencyKey: `be22-zero-public-${randomUUID()}`,
      problemId: ids.problem, language: 'python', sourceCode: 'print(1)' };
    await client.testcase.updateMany({ where: { problemId: ids.problem, deletedAt: null }, data: { deletedAt: new Date() } });
    const trialZero = await acceptExecutionRequest(trialZeroRequest, { client, settings: acceptanceSettings });
    assert.equal(await client.executionTestcaseSnapshot.count({ where: { executionId: trialZero.executionId } }), 0,
      'zero public cases remains an accepted Trial without Playground fallback');
    assert.equal(await client.admissionWorkQuota.findUnique({ where: { executionId: trialZero.executionId } }), null,
      'zero-public-case Trial does not reserve phantom Checker work');
    await assert.rejects(acceptExecutionRequest({ ...submitRequest, idempotencyKey: `be22-no-cases-${randomUUID()}` }, { client, settings: acceptanceSettings }),
      error => error?.code === 'NO_TESTCASES');
    const noCaseKey = `be22-no-cases-rollback-${randomUUID()}`;
    await assert.rejects(acceptExecutionRequest({ ...submitRequest, idempotencyKey: noCaseKey }, { client, settings: acceptanceSettings }),
      error => error?.code === 'NO_TESTCASES');
    assert.equal(await client.executionRequestReceipt.count({ where: { ownerId: ids.user, requestType: 'PROBLEM_SUBMIT', idempotencyKey: noCaseKey } }), 0,
      'rejected acceptance rolls back its receipt');
    const largeProblem = await client.problem.create({ data: {
      title: 'Snapshot testcase count guard', slug: `snapshot-count-${randomUUID()}`,
      description: 'Disposable integration fixture', difficulty: 'EASY', isActive: true,
    } });
    await client.testcase.createMany({ data: Array.from({ length: 1001 }, (_, orderIndex) => ({
      problemId: largeProblem.id, inputData: 'x', expectedOutput: 'x', isHidden: false, orderIndex,
    })) });
    const tooManyTestcasesKey = `be22-too-many-testcases-${randomUUID()}`;
    await assert.rejects(acceptExecutionRequest({ ...trialRequest, problemId: largeProblem.id, idempotencyKey: tooManyTestcasesKey },
      { client, settings: acceptanceSettings }), error => error?.code === 'TOO_MANY_TESTCASES');
    assert.equal(await client.executionRequestReceipt.count({ where: { ownerId: ids.user, requestType: 'PROBLEM_TRIAL', idempotencyKey: tooManyTestcasesKey } }), 0,
      'testcase-count limit rejects before accepting or storing a snapshot');
    const disabledKey = `be22-disabled-${randomUUID()}`;
    await assert.rejects(acceptExecutionRequest({ ...playgroundRequest, idempotencyKey: disabledKey },
      { client, settings: { ...acceptanceSettings, canonicalEnabled: false } }), error => error?.code === 'CANONICAL_EXECUTION_DISABLED');
    assert.equal(await client.executionRequestReceipt.count({ where: { ownerId: ids.user, requestType: 'PLAYGROUND', idempotencyKey: disabledKey } }), 0,
      'disabled canonical admission leaves no receipt');
    const currentVersion = (await client.problem.findUnique({ where: { id: ids.problem }, select: { testcaseVersion: true } })).testcaseVersion;
    await client.testcase.create({ data: { problemId: ids.problem, inputData: 'payload-too-large', expectedOutput: 'payload-too-large',
      isHidden: false, orderIndex: 1, version: currentVersion + 1 } });
    await client.problem.update({ where: { id: ids.problem }, data: { testcaseVersion: { increment: 1 } } });
    const oversizedKey = `be22-oversized-${randomUUID()}`;
    await assert.rejects(acceptExecutionRequest({ ...trialRequest, idempotencyKey: oversizedKey },
      { client, settings: { ...acceptanceSettings, maxSnapshotBytes: 8 } }), error => error?.code === 'SNAPSHOT_TOO_LARGE');
    assert.equal(await client.executionRequestReceipt.count({ where: { ownerId: ids.user, requestType: 'PROBLEM_TRIAL', idempotencyKey: oversizedKey } }), 0,
      'oversized snapshot rolls back receipt and admission rows');
    await client.testcase.updateMany({ where: { problemId: ids.problem, deletedAt: null }, data: { deletedAt: new Date() } });
    const raceVersion = (await client.problem.findUnique({ where: { id: ids.problem }, select: { testcaseVersion: true } })).testcaseVersion;
    await client.testcase.create({ data: { problemId: ids.problem, inputData: 'race-input', expectedOutput: 'race-output',
      isHidden: false, orderIndex: 1, version: raceVersion + 1 } });
    await client.problem.update({ where: { id: ids.problem }, data: { testcaseVersion: { increment: 1 } } });
    const sealRollbackKey = `be22-seal-rollback-${randomUUID()}`;
    await raw(`CREATE FUNCTION reject_be22_parent_seal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF OLD.status='CREATED' AND NEW.status='BUILDING' THEN RAISE EXCEPTION 'forced seal rollback'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_be22_parent_seal BEFORE UPDATE ON interactive_executions FOR EACH ROW EXECUTE FUNCTION reject_be22_parent_seal();`);
    try {
      await assert.rejects(acceptExecutionRequest({ ...playgroundRequest, idempotencyKey: sealRollbackKey }, { client, settings: acceptanceSettings }));
    } finally {
      await raw('DROP TRIGGER reject_be22_parent_seal ON interactive_executions; DROP FUNCTION reject_be22_parent_seal();');
    }
    assert.equal(await client.executionRequestReceipt.count({ where: { ownerId: ids.user, requestType: 'PLAYGROUND', idempotencyKey: sealRollbackKey } }), 0,
      'snapshot seal failure rolls back Parent and receipt');
    const outboxRollbackKey = `be22-outbox-rollback-${randomUUID()}`;
    await raw(`CREATE FUNCTION reject_be22_build_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."eventType"='BuildRequested' THEN RAISE EXCEPTION 'forced outbox rollback'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_be22_build_outbox BEFORE INSERT ON execution_outbox FOR EACH ROW EXECUTE FUNCTION reject_be22_build_outbox();`);
    try {
      await assert.rejects(acceptExecutionRequest({ ...playgroundRequest, idempotencyKey: outboxRollbackKey }, { client, settings: acceptanceSettings }));
    } finally {
      await raw('DROP TRIGGER reject_be22_build_outbox ON execution_outbox; DROP FUNCTION reject_be22_build_outbox();');
    }
    assert.equal(await client.executionRequestReceipt.count({ where: { ownerId: ids.user, requestType: 'PLAYGROUND', idempotencyKey: outboxRollbackKey } }), 0,
      'outbox insert failure rolls back all acceptance data');

    const quotaUserId = randomUUID();
    await client.user.create({ data: { id: quotaUserId, name: 'Quota Fixture', email: `${quotaUserId}@example.test`, pwd: 'hash', role: 'STUDENT' } });
    const quotaRequest = (key) => ({ ...submitRequest, type: 'PROBLEM_TRIAL', ownerId: quotaUserId, idempotencyKey: key });
    const quotaResults = await Promise.allSettled([
      acceptExecutionRequest(quotaRequest(`be22-quota-a-${randomUUID()}`), { client, settings: { ...acceptanceSettings, userWorkLimit: 1 } }),
      acceptExecutionRequest(quotaRequest(`be22-quota-b-${randomUUID()}`), { client, settings: { ...acceptanceSettings, userWorkLimit: 1 } }),
    ]);
    assert.equal(quotaResults.filter(result => result.status === 'fulfilled').length, 1,
      'concurrent admissions cannot oversubscribe the per-user durable work budget');
    assert.equal(quotaResults.filter(result => result.status === 'rejected' && result.reason?.code === 'CHECKER_CAPACITY_LIMIT').length, 1);
    assert.equal(await client.interactiveExecution.count({ where: { userId: quotaUserId } }), 1,
      'quota loser rolls back Parent and related records');
    assert.equal(await client.executionRequestReceipt.count({ where: { ownerId: quotaUserId } }), 1,
      'quota loser leaves no receipt');
    const changedEnvStyleRequest = quotaRequest(`be22-quota-db-authority-${randomUUID()}`);
    await assert.rejects(acceptExecutionRequest(changedEnvStyleRequest, { client,
      settings: { ...acceptanceSettings, userWorkLimit: 1000, globalWorkLimit: 1000 } }),
    error => error?.code === 'CHECKER_CAPACITY_LIMIT', 'existing PostgreSQL budget remains authoritative when configured defaults change');
    const userBudget = await client.capacityBudget.findFirst({ where: { scopeKind: 'USER', scopeId: quotaUserId, profileKey: 'execution-admission-v1' } });
    await client.capacityBudget.update({ where: { scopeKind_scopeId_profileKey: { scopeKind: 'USER', scopeId: quotaUserId, profileKey: 'execution-admission-v1' } },
      data: { allocatedVector: { workUnits: 'corrupt' } } });
    await assert.rejects(acceptExecutionRequest(quotaRequest(`be22-quota-corrupt-${randomUUID()}`), { client,
      settings: { ...acceptanceSettings, userWorkLimit: 1000 } }), /ADMISSION_BUDGET_INVALID_WORK_UNITS/,
    'corrupt durable allocation fails closed instead of being treated as zero');
    await client.capacityBudget.update({ where: { scopeKind_scopeId_profileKey: { scopeKind: 'USER', scopeId: quotaUserId, profileKey: 'execution-admission-v1' } },
      data: { allocatedVector: userBudget.allocatedVector } });

    // Roadmap membership writes use Problem-before-Roadmap locks, so acceptance sees a whole committed membership set.
    const insertedRoadmap = await createRoadmapAdminService({ title: 'BE-2.2 concurrent insert', problems: [] }, client);
    let signalProblemBlock;
    const problemBlockAcquired = new Promise(resolve => { signalProblemBlock = resolve; });
    let releaseProblemBlock;
    const waitProblemBlock = new Promise(resolve => { releaseProblemBlock = resolve; });
    const problemBlocker = client.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM problems WHERE id = ${ids.problem}::uuid FOR UPDATE`;
      signalProblemBlock();
      await waitProblemBlock;
    }, { timeout: 15000 });
    await problemBlockAcquired;
    const creatingMembership = createRoadmapAdminService({ title: 'BE-2.2 inserted membership', problems: [{ problemId: ids.problem }] }, client);
    let writerQueued = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query ILIKE '%problems%' AND query ILIKE '%FOR UPDATE%'`);
      if (result.rows[0].count > 0) { writerQueued = true; break; }
      await delay(20);
    }
    assert.equal(writerQueued, true, 'Roadmap creation is queued on its Problem lock before acceptance starts');
    const insertRaceRequest = { ...submitRequest, idempotencyKey: `be22-roadmap-insert-race-${randomUUID()}` };
    let insertAcceptanceFinished = false;
    const acceptingAfterInsert = acceptExecutionRequest(insertRaceRequest, { client, settings: acceptanceSettings })
      .finally(() => { insertAcceptanceFinished = true; });
    await delay(75);
    assert.equal(insertAcceptanceFinished, false, 'acceptance waits for the membership writer Problem lock');
    releaseProblemBlock();
    await problemBlocker;
    const createdMembershipRoadmap = await creatingMembership;
    const insertRaceAccepted = await acceptingAfterInsert;
    assert.equal(await client.executionProgressScope.count({ where: { executionId: insertRaceAccepted.executionId, roadmapId: createdMembershipRoadmap.id } }), 1,
      'acceptance includes a membership committed before it acquires the Problem lock');

    let signalDeleteProblemBlock;
    const deleteProblemBlockAcquired = new Promise(resolve => { signalDeleteProblemBlock = resolve; });
    let releaseDeleteProblemBlock;
    const waitDeleteProblemBlock = new Promise(resolve => { releaseDeleteProblemBlock = resolve; });
    const deleteProblemBlocker = client.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM problems WHERE id = ${ids.problem}::uuid FOR UPDATE`;
      signalDeleteProblemBlock();
      await waitDeleteProblemBlock;
    }, { timeout: 15000 });
    await deleteProblemBlockAcquired;
    const deletingMembership = updateRoadmapAdminService(createdMembershipRoadmap.id, { problems: [] }, client);
    writerQueued = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query ILIKE '%problems%' AND query ILIKE '%FOR UPDATE%'`);
      if (result.rows[0].count > 0) { writerQueued = true; break; }
      await delay(20);
    }
    assert.equal(writerQueued, true, 'Roadmap update is queued on its Problem lock before acceptance starts');
    const deleteRaceRequest = { ...submitRequest, idempotencyKey: `be22-roadmap-delete-race-${randomUUID()}` };
    let deleteAcceptanceFinished = false;
    const acceptingAfterDelete = acceptExecutionRequest(deleteRaceRequest, { client, settings: acceptanceSettings })
      .finally(() => { deleteAcceptanceFinished = true; });
    await delay(75);
    assert.equal(deleteAcceptanceFinished, false, 'acceptance waits for the membership deletion Problem lock');
    releaseDeleteProblemBlock();
    await deleteProblemBlocker;
    await deletingMembership;
    const deleteRaceAccepted = await acceptingAfterDelete;
    assert.equal(await client.executionProgressScope.count({ where: { executionId: deleteRaceAccepted.executionId, roadmapId: createdMembershipRoadmap.id } }), 0,
      'acceptance excludes a membership deleted before it acquires the Problem lock');
    assert.equal((await updateRoadmapAdminService(insertedRoadmap.id, { problems: [{ problemId: ids.problem }] }, client))?.problems.length, 1,
      'Roadmap admin membership replacement succeeds through the common lock protocol');

    // BE-2.2.1 admission-work release uses only durable task shares and runtime settlement.
    const quotaProfile = 'execution-admission-v1';
    const allocatedBefore = async (scopeKind, scopeId) => {
      const row = await client.capacityBudget.findUnique({ where: { scopeKind_scopeId_profileKey: { scopeKind, scopeId, profileKey: quotaProfile } } });
      return Number(row?.allocatedVector?.workUnits ?? 0);
    };
    const addBudgetAllocation = async (ownerId, units) => {
      for (const scope of [
        { scopeKind: 'GLOBAL', scopeId: 'global', ownerUserId: null },
        { scopeKind: 'USER', scopeId: ownerId, ownerUserId: ownerId },
      ]) {
        const where = { scopeKind_scopeId_profileKey: { scopeKind: scope.scopeKind, scopeId: scope.scopeId, profileKey: quotaProfile } };
        const existing = await client.capacityBudget.findUnique({ where });
        const current = Number(existing?.allocatedVector?.workUnits ?? 0);
        if (existing) await client.capacityBudget.update({ where, data: { allocatedVector: { ...existing.allocatedVector, workUnits: current + units }, version: { increment: 1 } } });
        else await client.capacityBudget.create({ data: { ...scope, profileKey: quotaProfile,
          configuredLimit: { workUnits: 1000000 }, allocatedVector: { workUnits: units } } });
      }
    };
    const createQuotaOnlyParent = async (units, key, executionId = randomUUID()) => {
      await raw(parent(executionId, key, 0, 'PROBLEM_TRIAL'));
      await client.admissionWorkQuota.create({ data: { executionId, ownerId: ids.user, totalWorkUnits: BigInt(units), remainingWorkUnits: BigInt(units) } });
      await addBudgetAllocation(ids.user, units);
      return executionId;
    };
    const globalBeforeQuotaTests = await allocatedBefore('GLOBAL', 'global');
    const userBeforeQuotaTests = await allocatedBefore('USER', ids.user);

    // Different users compete for one remaining slot in the global budget.
    const globalBudgetWhere = { scopeKind_scopeId_profileKey: {
      scopeKind: 'GLOBAL', scopeId: 'global', profileKey: quotaProfile,
    } };
    const globalBudget = await client.capacityBudget.findUnique({ where: globalBudgetWhere });
    assert.ok(globalBudget);
    const globalAllocated = Number(globalBudget.allocatedVector.workUnits);
    const originalGlobalLimit = globalBudget.configuredLimit;
    await client.capacityBudget.update({ where: globalBudgetWhere, data: {
      configuredLimit: { ...originalGlobalLimit, workUnits: globalAllocated + 1 }, version: { increment: 1 },
    } });
    const globalUserA = randomUUID();
    const globalUserB = randomUUID();
    await client.user.createMany({ data: [globalUserA, globalUserB].map(id => ({
      id, name: 'Global Quota Test', email: `${id}@example.test`, pwd: 'hash', role: 'STUDENT',
    })) });
    const acceptedGlobalExecutions = [];
    try {
      const makeGlobalRequest = (ownerId, label) => ({ ...trialRequest, ownerId,
        idempotencyKey: `quota-global-${label}-${randomUUID()}` });
      const results = await Promise.allSettled([
        acceptExecutionRequest(makeGlobalRequest(globalUserA, 'a'), { client,
          settings: { ...acceptanceSettings, userWorkLimit: 10, globalWorkLimit: globalAllocated + 1 } }),
        acceptExecutionRequest(makeGlobalRequest(globalUserB, 'b'), { client,
          settings: { ...acceptanceSettings, userWorkLimit: 10, globalWorkLimit: globalAllocated + 1 } }),
      ]);
      const fulfilled = results.filter(result => result.status === 'fulfilled');
      const rejectedResults = results.filter(result => result.status === 'rejected');
      acceptedGlobalExecutions.push(...fulfilled.map(result => result.value.executionId));
      assert.equal(fulfilled.length, 1, 'only one user acquires the final global work unit');
      assert.equal(rejectedResults.length, 1);
      assert.equal(rejectedResults[0].reason?.code, 'CHECKER_CAPACITY_LIMIT');
    } finally {
      for (const executionId of acceptedGlobalExecutions) {
        await withExecutionTransaction(client, async tx => {
          await closeParentGate(tx, { executionId, cancellationId: `quota-global-stop-${randomUUID()}`,
            requestedCause: 'USER_STOP', eventId: `quota-global-stop-event-${randomUUID()}` });
          await releaseUnmaterializedAdmissionQuota(tx, executionId);
        });
      }
      await client.capacityBudget.update({ where: globalBudgetWhere, data: {
        configuredLimit: originalGlobalLimit, version: { increment: 1 },
      } });
    }
    assert.equal(await allocatedBefore('GLOBAL', 'global'), globalBeforeQuotaTests,
      'global race cleanup restores the original allocation');

    // Fixed low UUID allows the reconciliation cursor test to place a broken
    // candidate before a healthy candidate deterministically.
    const quotaParent = '00000000-0000-4000-8000-000000000000';
    const quotaBuildJob = randomUUID();
    const quotaBuildAttempt = randomUUID();
    const quotaArtifact = randomUUID();
    const quotaSnapshot1 = randomUUID();
    const quotaSnapshot2 = randomUUID();
    const quotaChecker = randomUUID();
    const quotaShard = randomUUID();
    const quotaTask1 = randomUUID();
    const quotaTask2 = randomUUID();
    const quotaTaskAttempt = randomUUID();
    await raw(`${parent(quotaParent, `quota-task-fixture-${randomUUID()}`, 2, 'PROBLEM_TRIAL')}
      INSERT INTO build_jobs (id,"executionId",profile,"retryPolicy","deadlineAt",status) VALUES ('${quotaBuildJob}','${quotaParent}','linux-amd64','{}',now()+interval '1 hour','SUCCEEDED');
      INSERT INTO build_attempts (id,"buildJobId",generation) VALUES ('${quotaBuildAttempt}','${quotaBuildJob}',1);
      UPDATE build_jobs SET "currentAttemptId"='${quotaBuildAttempt}',"currentGeneration"=1 WHERE id='${quotaBuildJob}';
      INSERT INTO execution_artifacts (id,"executionId","buildAttemptId",version,"objectKey","manifestKey",language,platform,"abiProfile","toolchainDigest","runtimeDigest") VALUES ('${quotaArtifact}','${quotaParent}','${quotaBuildAttempt}',1,'artifacts/${quotaParent}/binary','artifacts/${quotaParent}/manifest','python','linux-amd64','abi-v1','toolchain-sha','runtime-sha');
      UPDATE execution_artifacts SET lifecycle='READY',"sizeBytes"=1,"checksumSha256"=decode(repeat('a2',32),'hex'),"readyAt"=now(),"expiresAt"=now()+interval '1 hour' WHERE id='${quotaArtifact}';
      UPDATE build_jobs SET "selectedArtifactId"='${quotaArtifact}' WHERE id='${quotaBuildJob}';
      INSERT INTO execution_testcase_snapshots (id,"executionId",ordinal,visibility,"inputData","expectedOutput","checkerConfig",digest) VALUES
        ('${quotaSnapshot1}','${quotaParent}',0,'PUBLIC','1','1','{}',decode(repeat('a3',32),'hex')),
        ('${quotaSnapshot2}','${quotaParent}',1,'PUBLIC','2','2','{}',decode(repeat('a4',32),'hex'));
      INSERT INTO checker_executions (id,"executionId","artifactId","snapshotRevision",profile,"policyVersion","requiredCount","shardCount") VALUES ('${quotaChecker}','${quotaParent}','${quotaArtifact}',1,'linux-amd64','v1',2,1);
      INSERT INTO checker_counter_shards (id,"checkerExecutionId","shardId","requiredCount") VALUES ('${quotaShard}','${quotaChecker}',0,2);
      INSERT INTO checker_tasks (id,"checkerExecutionId","snapshotId",profile,ordinal,"shardId","workShare","retryPolicy") VALUES
        ('${quotaTask1}','${quotaChecker}','${quotaSnapshot1}','linux-amd64',0,0,2,'{}'),
        ('${quotaTask2}','${quotaChecker}','${quotaSnapshot2}','linux-amd64',1,0,2,'{}');
      INSERT INTO checker_task_attempts (id,"taskId",generation,"runtimeIdentity","launchGrantedAt") VALUES ('${quotaTaskAttempt}','${quotaTask2}',1,'quota-task-runtime',now());
      UPDATE checker_tasks SET status='RUNNING',"currentAttemptId"='${quotaTaskAttempt}',"currentGeneration"=1 WHERE id='${quotaTask2}';
      INSERT INTO admission_work_quotas ("executionId","ownerId","totalWorkUnits","remainingWorkUnits") VALUES ('${quotaParent}','${ids.user}',5,5);
      UPDATE checker_tasks SET status='CANCELLED',"terminalEventId"='quota-cancel-no-launch',"terminalDigest"=decode(repeat('a1',32),'hex') WHERE id='${quotaTask1}';`);
    await addBudgetAllocation(ids.user, 5);
    const taskReleaseRace = await Promise.all([
      withExecutionTransaction(client, tx => releaseCheckerTaskQuota(tx, quotaTask1)),
      withExecutionTransaction(client, tx => releaseCheckerTaskQuota(tx, quotaTask1)),
    ]);
    assert.equal(taskReleaseRace.filter(Boolean).length, 1, 'concurrent duplicate task release commits once');
    assert.equal((await client.admissionWorkQuota.findUnique({ where: { executionId: quotaParent } })).remainingWorkUnits, 3n,
      'task release decrements only the task share');
    assert.equal(await allocatedBefore('GLOBAL', 'global'), globalBeforeQuotaTests + 3,
      'global allocation decreases exactly once for the task share');
    assert.equal(await allocatedBefore('USER', ids.user), userBeforeQuotaTests + 3,
      'per-user allocation decreases with the same task share');
    assert.equal(await withExecutionTransaction(client, tx => releaseCheckerTaskQuota(tx, quotaTask1)), false,
      'sequential duplicate task release is a no-op');
    assert.equal((await client.checkerTask.findUnique({ where: { id: quotaTask1 }, select: { workReleasedAt: true } })).workReleasedAt instanceof Date, true,
      'per-task release receipt is durable');

    // Build failure releases all work that never became CheckerTask rows.
    const buildFailedQuotaParent = await createQuotaOnlyParent(3, `quota-build-failed-${randomUUID()}`);
    const failedBuildJob = await client.buildJob.create({ data: { executionId: buildFailedQuotaParent, status: 'FAILED', profile: 'fixture',
      retryBudget: 1, retryPolicy: { maxAttempts: 2, policyVersion: 'test-v1' }, deadlineAt: new Date(Date.now() + 60000),
      failureKind: 'SYSTEM_ERROR' } });
    const failedBuildAttempt = await client.buildAttempt.create({ data: { buildJobId: failedBuildJob.id, generation: 1n } });
    await client.buildJob.update({ where: { id: failedBuildJob.id }, data: {
      currentAttemptId: failedBuildAttempt.id, currentGeneration: 1n,
    } });
    const failedBuildEvidenceId = `quota-build-settled-${randomUUID()}`;
    await raw(`INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"buildAttemptId","noLaunchVerified","resourceCleanupVerified","evidenceDigest",settlement)
      VALUES ('${randomUUID()}','${failedBuildEvidenceId}','${buildFailedQuotaParent}',1,'${failedBuildAttempt.id}',true,true,decode(repeat('b4',32),'hex'),'SETTLED');`);
    await withExecutionTransaction(client, tx => settleAttemptFromEvidence(tx, {
      kind: 'BUILD', attemptId: failedBuildAttempt.id, evidenceId: failedBuildEvidenceId,
    }));
    assert.equal(await withExecutionTransaction(client, tx => releaseUnmaterializedAdmissionQuota(tx, buildFailedQuotaParent)), 0n,
      'FAILED Build with retry budget remaining retains unmaterialized work');
    await client.buildJob.update({ where: { id: failedBuildJob.id }, data: { retryBudget: 0 } });
    assert.equal(await withExecutionTransaction(client, tx => releaseUnmaterializedAdmissionQuota(tx, buildFailedQuotaParent)), 3n,
      'FAILED Build releases reserved work only after retry exhaustion and settled current attempt');
    assert.equal((await client.admissionWorkQuota.findUnique({ where: { executionId: buildFailedQuotaParent } })).releasedAt instanceof Date, true);

    // A running task, an unresolved interrupted task, and an unsettled old attempt retain their share.
    assert.equal(await withExecutionTransaction(client, tx => releaseCheckerTaskQuota(tx, quotaTask2)), false, 'RUNNING task retains its share');
    await raw(`UPDATE checker_tasks SET status='INTERRUPTED' WHERE id='${quotaTask2}';`);
    assert.equal(await withExecutionTransaction(client, tx => releaseCheckerTaskQuota(tx, quotaTask2)), false,
      'INTERRUPTED task with unresolved runtime retains its share');
    assert.equal((await client.checkerTaskAttempt.findUnique({ where: { id: quotaTaskAttempt }, select: { settlementStatus: true } })).settlementStatus, 'PENDING',
      'unsettled prior attempt blocks release even when the logical task is interrupted');

    const parentClose = await withExecutionTransaction(client, tx => closeParentGate(tx, {
      executionId: quotaParent, cancellationId: `quota-stop-${randomUUID()}`, requestedCause: 'USER_STOP', eventId: `quota-stop-event-${randomUUID()}`,
    }));
    assert.equal(parentClose.closed, true);
    assert.equal(await withExecutionTransaction(client, tx => releaseUnmaterializedAdmissionQuota(tx, quotaParent)), 1n,
      'closed Parent releases only the one unmaterialized unit, preserving both task shares');
    assert.equal((await client.admissionWorkQuota.findUnique({ where: { executionId: quotaParent } })).remainingWorkUnits, 2n,
      'unmaterialized release cannot consume a still-reserved task share');

    await raw(`UPDATE checker_tasks SET status='CANCELLED',"terminalEventId"='quota-task-cancelled',"terminalDigest"=decode(repeat('b1',32),'hex') WHERE id='${quotaTask2}';`);
    await raw(`UPDATE checker_task_attempts SET "fencedAt"=now() WHERE id='${quotaTaskAttempt}';
      INSERT INTO runtime_settlement_evidence (id,"evidenceId","executionId",generation,"checkerTaskAttemptId","runtimeIdentity","fencingVerified","terminationVerified","resourceCleanupVerified","evidenceDigest",settlement)
      VALUES ('${randomUUID()}','quota-attempt-settled-${randomUUID()}','${quotaParent}',1,'${quotaTaskAttempt}','quota-task-runtime',true,true,true,decode(repeat('b2',32),'hex'),'SETTLED');`);
    const evidence = await client.runtimeSettlementEvidence.findFirst({ where: { checkerTaskAttemptId: quotaTaskAttempt }, select: { evidenceId: true } });
    await withExecutionTransaction(client, tx => settleAttemptFromEvidence(tx, { kind: 'CHECKER', attemptId: quotaTaskAttempt, evidenceId: evidence.evidenceId }));
    assert.equal(await withExecutionTransaction(client, tx => releaseCheckerTaskQuota(tx, quotaTask2)), true,
      'terminal task releases its share after durable SETTLED evidence');
    assert.equal((await client.admissionWorkQuota.findUnique({ where: { executionId: quotaParent } })).remainingWorkUnits, 0n);
    assert.equal((await client.admissionWorkQuota.findUnique({ where: { executionId: quotaParent } })).releasedAt instanceof Date, true,
      'last logical task release closes the aggregate quota receipt');
    assert.equal(await allocatedBefore('GLOBAL', 'global'), globalBeforeQuotaTests,
      'global allocation returns to its exact pre-test value');
    assert.equal(await allocatedBefore('USER', ids.user), userBeforeQuotaTests,
      'per-user allocation returns to its exact pre-test value');

    // Different terminal tasks serialize their updates on the shared quota row.
    const resetTasks = await client.checkerTask.updateMany({ where: { id: { in: [quotaTask1, quotaTask2] } }, data: {
      workReleasedAt: null, version: { increment: 1 },
    } });
    assert.equal(resetTasks.count, 2);
    await client.admissionWorkQuota.update({ where: { executionId: quotaParent }, data: {
      remainingWorkUnits: 4n, releasedAt: null, version: { increment: 1 },
    } });
    await addBudgetAllocation(ids.user, 4);
    const parallelTaskRelease = await Promise.all([
      withExecutionTransaction(client, tx => releaseCheckerTaskQuota(tx, quotaTask1)),
      withExecutionTransaction(client, tx => releaseCheckerTaskQuota(tx, quotaTask2)),
    ]);
    assert.deepEqual(parallelTaskRelease, [true, true], 'two terminal tasks release concurrently exactly once');
    const parallelQuota = await client.admissionWorkQuota.findUnique({ where: { executionId: quotaParent } });
    assert.equal(parallelQuota.remainingWorkUnits, 0n);
    assert.equal(parallelQuota.releasedAt instanceof Date, true);
    assert.equal(await allocatedBefore('GLOBAL', 'global'), globalBeforeQuotaTests,
      'concurrent task releases preserve global accounting');
    assert.equal(await allocatedBefore('USER', ids.user), userBeforeQuotaTests,
      'concurrent task releases preserve per-user accounting');

    // Parent-close reconciliation and rollback are durable and repeatable.
    const recoveryParent = await createQuotaOnlyParent(2, `quota-recovery-${randomUUID()}`);
    await withExecutionTransaction(client, tx => closeParentGate(tx, {
      executionId: recoveryParent, cancellationId: `quota-recovery-stop-${randomUUID()}`, requestedCause: 'USER_STOP',
      eventId: `quota-recovery-event-${randomUUID()}`,
    }));
    await assert.rejects(client.$transaction(async tx => {
      await releaseUnmaterializedAdmissionQuota(tx, recoveryParent);
      throw new Error('forced quota transaction rollback');
    }), /forced quota transaction rollback/);
    assert.equal((await client.admissionWorkQuota.findUnique({ where: { executionId: recoveryParent } })).remainingWorkUnits, 2n,
      'rollback restores quota state');
    assert.equal(await reconcileAdmissionQuota(client), 1, 'reconciliation recovers the durable closed-Parent reservation');
    assert.equal(await reconcileAdmissionQuota(client), 0, 'repeated reconciliation leaves allocations unchanged');
    assert.equal((await client.admissionWorkQuota.findUnique({ where: { executionId: recoveryParent } })).remainingWorkUnits, 0n);
    assert.equal(await allocatedBefore('GLOBAL', 'global'), globalBeforeQuotaTests,
      'reconciliation restores the shared global allocation exactly');
    assert.equal(await allocatedBefore('USER', ids.user), userBeforeQuotaTests,
      'reconciliation restores the per-user allocation exactly');

    // Two maintenance instances can reconcile the same durable reservation concurrently.
    const concurrentRecoveryParent = await createQuotaOnlyParent(2, `quota-concurrent-recovery-${randomUUID()}`);
    await withExecutionTransaction(client, tx => closeParentGate(tx, {
      executionId: concurrentRecoveryParent, cancellationId: `concurrent-stop-${randomUUID()}`,
      requestedCause: 'USER_STOP', eventId: `concurrent-stop-event-${randomUUID()}`,
    }));
    const workerResults = await Promise.all([
      reconcileAdmissionQuota(client, 1000),
      reconcileAdmissionQuota(client, 1000),
    ]);
    assert.ok(workerResults.every(Number.isSafeInteger));
    assert.equal(workerResults.reduce((sum, count) => sum + count, 0), 1,
      'concurrent reconciliation releases a reservation exactly once');
    assert.equal((await client.admissionWorkQuota.findUnique({ where: { executionId: concurrentRecoveryParent } })).remainingWorkUnits, 0n);
    assert.equal(await allocatedBefore('GLOBAL', 'global'), globalBeforeQuotaTests);
    assert.equal(await allocatedBefore('USER', ids.user), userBeforeQuotaTests);

    // A corrupt low-key candidate must not starve a healthy later execution.
    await client.checkerTask.update({ where: { id: quotaTask2 }, data: { workReleasedAt: null, version: { increment: 1 } } });
    await client.admissionWorkQuota.update({ where: { executionId: quotaParent }, data: {
      remainingWorkUnits: 1n, releasedAt: null, version: { increment: 1 },
    } });
    const healthyParent = await createQuotaOnlyParent(1, `quota-healthy-after-error-${randomUUID()}`,
      '00000000-0000-4000-8000-000000000001');
    await withExecutionTransaction(client, tx => closeParentGate(tx, {
      executionId: healthyParent, cancellationId: `healthy-stop-${randomUUID()}`,
      requestedCause: 'USER_STOP', eventId: `healthy-stop-event-${randomUUID()}`,
    }));
    const savedConsoleError = console.error;
    const reconciliationLogs = [];
    console.error = (...values) => reconciliationLogs.push(values.join(' '));
    let recoveredAfterCorruption;
    try {
      recoveredAfterCorruption = await reconcileAdmissionQuota(client, 1, {
        onReconciliationFailure() { throw new Error('METRICS_UNAVAILABLE'); },
      });
    } finally {
      console.error = savedConsoleError;
    }
    assert.ok(recoveredAfterCorruption >= 1, 'healthy later candidate is processed after the corrupt candidate fails');
    assert.ok(reconciliationLogs.some(line => line.includes('admission_quota_reconciliation_failed')),
      'candidate failure is recorded as a structured log');
    assert.ok(reconciliationLogs.some(line => line.includes('admission_quota_telemetry_callback_failed')),
      'a throwing telemetry callback is logged separately');
    const corruptedQuota = await client.admissionWorkQuota.findUnique({ where: { executionId: quotaParent } });
    const healthyQuota = await client.admissionWorkQuota.findUnique({ where: { executionId: healthyParent } });
    assert.equal(corruptedQuota.remainingWorkUnits, 1n, 'corrupt quota remains unchanged');
    assert.equal(healthyQuota.remainingWorkUnits, 0n, 'healthy quota is reconciled despite prior candidate failure');
    assert.equal(await allocatedBefore('GLOBAL', 'global'), globalBeforeQuotaTests,
      'candidate failure does not alter global accounting');
    assert.equal(await allocatedBefore('USER', ids.user), userBeforeQuotaTests,
      'candidate failure does not alter per-user accounting');
    await assert.rejects(withExecutionTransaction(client, tx => releaseCheckerTaskQuota(tx, quotaTask2)), /ADMISSION_QUOTA_UNDERFLOW/);
    assert.equal(await allocatedBefore('GLOBAL', 'global'), globalBeforeQuotaTests,
      'quota underflow cannot drive global allocation negative');
    assert.equal(await allocatedBefore('USER', ids.user), userBeforeQuotaTests,
      'quota underflow cannot drive per-user allocation negative');

    // Missing quota is an integrity failure. Neither a closed Parent nor its
    // existing CheckerTasks may cause a missing reservation to be fabricated.
    const missingQuotaParent = randomUUID();
    await raw(`${parent(missingQuotaParent, `quota-missing-${randomUUID()}`, 1, 'PROBLEM_TRIAL')}
      INSERT INTO execution_testcase_snapshots (id,"executionId",ordinal,visibility,"inputData","expectedOutput","checkerConfig",digest)
      VALUES ('${randomUUID()}','${missingQuotaParent}',0,'PUBLIC','1','1','{}',decode(repeat('b7',32),'hex'));`);
    await withExecutionTransaction(client, tx => closeParentGate(tx, {
      executionId: missingQuotaParent, cancellationId: `missing-quota-stop-${randomUUID()}`,
      requestedCause: 'USER_STOP', eventId: `missing-quota-stop-event-${randomUUID()}`,
    }));
    const globalBeforeMissingQuota = await allocatedBefore('GLOBAL', 'global');
    const userBeforeMissingQuota = await allocatedBefore('USER', ids.user);
    await assert.rejects(withExecutionTransaction(client, tx => releaseUnmaterializedAdmissionQuota(tx, missingQuotaParent)),
      /ADMISSION_QUOTA_MISSING/);
    assert.equal(await client.admissionWorkQuota.count({ where: { executionId: missingQuotaParent } }), 0,
      'missing quota is not silently created');
    assert.equal(await allocatedBefore('GLOBAL', 'global'), globalBeforeMissingQuota);
    assert.equal(await allocatedBefore('USER', ids.user), userBeforeMissingQuota);

    const existingQuota = await client.admissionWorkQuota.findUnique({ where: { executionId: quotaParent } });
    await client.admissionWorkQuota.delete({ where: { executionId: quotaParent } });
    await assert.rejects(withExecutionTransaction(client, tx => releaseUnmaterializedAdmissionQuota(tx, quotaParent)),
      /ADMISSION_QUOTA_MISSING/, 'existing CheckerTasks without their quota are an integrity failure');
    await client.admissionWorkQuota.create({ data: {
      executionId: quotaParent, ownerId: existingQuota.ownerId,
      totalWorkUnits: existingQuota.totalWorkUnits,
      remainingWorkUnits: existingQuota.remainingWorkUnits,
      releasedAt: existingQuota.releasedAt,
      version: existingQuota.version,
    } });

    // Corrupt the aggregate into the zero-remaining edge case while an
    // unreleased task share still exists. Audit reports but never repairs it.
    await client.checkerTask.update({ where: { id: quotaTask1 }, data: {
      workShare: 3n, workReleasedAt: null, version: { increment: 1 },
    } });
    await client.admissionWorkQuota.update({ where: { executionId: quotaParent }, data: {
      remainingWorkUnits: 0n, releasedAt: new Date(), version: { increment: 1 },
    } });

    // Multiple deterministic missing-quota rows exercise audit keyset paging,
    // last-batch coverage, and duplicate suppression with batch size one.
    const auditFixtureIds = [
      'f0000000-0000-4000-8000-000000000001',
      'f0000000-0000-4000-8000-000000000002',
      'f0000000-0000-4000-8000-000000000003',
    ];
    for (const [index, executionId] of auditFixtureIds.entries()) {
      await raw(`${parent(executionId, `quota-audit-page-${index}-${randomUUID()}`, 1, 'PROBLEM_TRIAL')}
        INSERT INTO execution_testcase_snapshots (id,"executionId",ordinal,visibility,"inputData","expectedOutput","checkerConfig",digest)
        VALUES ('${randomUUID()}','${executionId}',0,'PUBLIC','1','1','{}',decode(repeat('b8',32),'hex'));`);
    }
    const auditedIds = [];
    const auditQuotaBefore = await client.admissionWorkQuota.findUnique({ where: { executionId: quotaParent } });
    const auditTaskBefore = await client.checkerTask.findUnique({ where: { id: quotaTask1 } });
    const auditGlobalBefore = await client.capacityBudget.findUnique({ where: globalBudgetWhere });
    const auditUserBefore = await client.capacityBudget.findUnique({ where: { scopeKind_scopeId_profileKey: {
      scopeKind: 'USER', scopeId: ids.user, profileKey: quotaProfile,
    } } });
    const auditRecordCountsBefore = {
      quotas: await client.admissionWorkQuota.count(),
      tasks: await client.checkerTask.count(),
      budgets: await client.capacityBudget.count(),
    };
    const savedAuditConsoleError = console.error;
    const auditLogs = [];
    console.error = (...values) => auditLogs.push(values.join(' '));
    let auditViolationCount;
    try {
      auditViolationCount = await auditAdmissionQuotaIntegrity(client, 1, {
        onIntegrityViolation(violation) {
          auditedIds.push(violation.executionId);
          throw new Error('METRICS_UNAVAILABLE');
        },
      });
    } finally {
      console.error = savedAuditConsoleError;
    }
    assert.ok(auditViolationCount >= auditFixtureIds.length + 2,
      'audit reports zero-quota inconsistency and quota-less parents across batches');
    for (const executionId of auditFixtureIds) assert.ok(auditedIds.includes(executionId), `audit reaches final batch ${executionId}`);
    assert.equal(new Set(auditedIds).size, auditedIds.length, 'UUID cursor does not audit an execution twice');
    assert.ok(auditLogs.some(line => line.includes('admission_quota_telemetry_callback_failed')),
      'throwing integrity telemetry is logged without aborting the audit');
    assert.ok(auditLogs.some(line => line.includes(quotaParent) && line.includes('ADMISSION_QUOTA_STATE_INCONSISTENT')),
      'zero remaining quota with an unreleased task is reported as inconsistent');
    assert.deepEqual(await client.admissionWorkQuota.findUnique({ where: { executionId: quotaParent } }), auditQuotaBefore,
      'audit does not mutate quota');
    assert.deepEqual(await client.checkerTask.findUnique({ where: { id: quotaTask1 } }), auditTaskBefore,
      'audit does not mutate CheckerTask');
    assert.deepEqual(await client.capacityBudget.findUnique({ where: globalBudgetWhere }), auditGlobalBefore,
      'audit does not mutate global CapacityBudget');
    assert.deepEqual(await client.capacityBudget.findUnique({ where: { scopeKind_scopeId_profileKey: {
      scopeKind: 'USER', scopeId: ids.user, profileKey: quotaProfile,
    } } }), auditUserBefore, 'audit does not mutate user CapacityBudget');
    assert.deepEqual({
      quotas: await client.admissionWorkQuota.count(),
      tasks: await client.checkerTask.count(),
      budgets: await client.capacityBudget.count(),
    }, auditRecordCountsBefore, 'audit does not create or delete quota, task, or budget records');

    const auditFailureStages = [];
    await assert.rejects(auditAdmissionQuotaIntegrity({
      async $queryRaw() { throw new Error('DATABASE_UNAVAILABLE'); },
    }, 1, { onReconciliationFailure(stage) { auditFailureStages.push(stage); } }), /DATABASE_UNAVAILABLE/);
    assert.deepEqual(auditFailureStages, ['integrity_audit'], 'database scan failure is reported and propagated');
  } finally {
    grpcClient?.close();
    grpcRestartClient?.close();
    grpcSecondClient?.close();
    grpcServer?.forceShutdown();
    grpcRestartServer?.forceShutdown();
    if (hostAgentServer?.listening) await new Promise(resolve => hostAgentServer.close(() => resolve()));
    if (certDir) await rm(certDir, { recursive: true, force: true });
    await client?.$disconnect().catch(() => {});
    await pool?.end().catch(() => {});
    if (createdContainerId) {
      const inspection = dockerSpawnSync(['inspect', '--format',
        '{{.Id}}|{{.Name}}|{{.Config.Image}}|{{index .Config.Labels "judge.acceptance"}}|{{index .Config.Labels "judge.acceptance.run"}}', createdContainerId],
      { encoding: 'utf8', timeout: 15000 });
      if (inspection.status === 0) {
        const [id, name, image, acceptanceLabel, runLabel] = inspection.stdout.trim().split('|');
        assert.deepEqual({ id, name, image, acceptanceLabel, runLabel }, {
          id: createdContainerId, name: `/${container}`, image: postgresTestImage,
          acceptanceLabel: 'task-62.2-6b', runLabel: acceptanceRunId,
        }, 'refuse cleanup unless the exact test container identity and run labels match');
        docker('rm', '-f', createdContainerId);
      } else if (!/No such (object|container)/i.test(inspection.stderr)) {
        throw new Error(`Unable to verify disposable test container before cleanup: ${inspection.stderr || inspection.error}`);
      }
    }
  }
});
