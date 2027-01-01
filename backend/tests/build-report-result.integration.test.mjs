// SPV2 Day 2: dedicated ReportBuildResult acceptance.
// Day 2 reclaim acceptance, baseline a400702; install in backend/tests.
// Independent disposable PostgreSQL, production claim + authorization + grant + reclaim.
// No production evidence is seeded. Expiry and failure injection are test-only.
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { ArtifactStorageService } from '../dist/src/services/build/artifact-storage.service.js';
import { stopExecutionService } from '../dist/src/services/execution/stop.service.js';
import { createHash, generateKeyPairSync, randomUUID, X509Certificate, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import grpc, { ServerCredentials, status } from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import { workerGatewayHandlers } from '../dist/src/grpc/worker-server.js';
import { activateHostAgent, authorizeWorkspace, registerHostAgent, HostAgentError } from '../dist/src/services/host-agent/registration.service.js';
import { issueHostLaunchGrant, consumeHostLaunchGrant, settleHostLaunchGrant, settlePregrantWorkspace } from '../dist/src/services/host-agent/launch-grant.service.js';
import { buildSlotsReleasedTotal } from '../dist/src/monitoring/metrics.js';
import { reclaimExpiredBuildLeases } from '../dist/src/services/build/build-dispatcher.service.js';

const image = 'sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1';
const ids = { user: randomUUID(), problem: randomUUID() };
const sha = v => createHash('sha256').update(v).digest('hex');
const docker = (...args) => execFileSync('docker', ['--context', 'desktop-linux', ...args], {encoding:'utf8', timeout:60000});
const runId = process.env.ACCEPTANCE_RUN_ID;
const marker = 'spv2-build-report';
test('Submission Pipeline V2 ReportBuildResult acceptance', {skip: process.env.RUN_POSTGRES_INTEGRATION !== 'true', timeout:240000}, async t => {
  assert.match(runId ?? '', /^[a-f0-9]{32}$/);
  assert.equal(process.env.DOCKER_CONTEXT,'desktop-linux');
  for (const v of ['DOCKER_HOST','DOCKER_TLS_VERIFY','DOCKER_CERT_PATH','DOCKER_API_VERSION','DOCKER_CONFIG']) assert.equal(process.env[v],undefined);
  assert.equal(process.env.POSTGRES_TEST_IMAGE,image);
  assert.equal(docker('image','inspect',image,'--format','{{.Id}}').trim(),image);
  const name = 'judge-spv2-report-' + runId;
  const password = randomBytes(24).toString('hex');
  let containerId, pool, client, certDir, grpcServer, grpcClient, stream;
  const buildProfile = 'linux-amd64-cpp-gcc14';
  try {
    containerId = docker('create','--pull=never','--name',name,'--label','judge.acceptance='+marker,'--label','judge.acceptance.run='+runId,
      '--memory','512m','--cpus','1','--pids-limit','256','--tmpfs','/var/lib/postgresql/data:rw,noexec,nosuid,size=384m',
      '-p','127.0.0.1::5432','-e','POSTGRES_PASSWORD='+password,'-e','POSTGRES_DB=judge_day2_test',image).trim();
    assert.match(containerId,/^[a-f0-9]{64}$/);
    docker('start',containerId);
    let ready=false;
    for(let i=0;i<60;i++){try{docker('exec',containerId,'pg_isready','-h','127.0.0.1','-U','postgres','-d','judge_day2_test');ready=true;break;}catch{await delay(500);}}
    assert.ok(ready,'disposable database ready');
    const portText=docker('port',containerId,'5432/tcp').trim();
    assert.match(portText,/^127\.0\.0\.1:\d+$/);
    const port=Number(portText.split(':')[1]);
    pool=new pg.Pool({connectionString:`postgresql://postgres:${password}@127.0.0.1:${port}/judge_day2_test`,max:12});
    const root=new URL('../prisma/migrations/',import.meta.url);
    for(const dir of (await readdir(root,{withFileTypes:true})).filter(d=>d.isDirectory()).map(d=>d.name).sort()){
      const sql=await readFile(new URL(dir+'/migration.sql',root),'utf8');
      execFileSync('docker',['--context','desktop-linux','exec','-i',containerId,'psql','-U','postgres','-d','judge_day2_test','-v','ON_ERROR_STOP=1'],{input:sql,encoding:'utf8',timeout:60000});
    }
    await pool.query('INSERT INTO users (id,name,email,pwd,role,"createdAt") VALUES ($1,$2,$3,$4,\'STUDENT\',now())',[ids.user,'Fixture User','day2@example.test','hash']);
    await pool.query(`INSERT INTO problems (id,title,slug,description,difficulty,"timeLimit","memoryLimit","isActive","checkerType") VALUES ($1,'Fixture','day2-fixture','Description','EASY',1000,256,true,'TOKENS')`,[ids.problem]);
    client=new PrismaClient({adapter:new PrismaPg(pool),transactionOptions:{maxWait:5000,timeout:30000}});
    await client.$connect();
    // Reuse the proven mTLS worker registration/claim pattern from the supplied suite.
    certDir=await mkdtemp(path.join(tmpdir(),'judge-day2-mtls-'));
    const f=n=>path.join(certDir,n);
    const openssl=args=>execFileSync('openssl',args,{stdio:'ignore',timeout:30000});
    openssl(['req','-x509','-newkey','rsa:2048','-nodes','-keyout',f('ca.key'),'-out',f('ca.pem'),'-subj','/CN=Day2 Test CA','-days','2']);
    const workerId='day2-worker',hostId='day2-host',workerBootId='day2-boot';
    const workerUri=`spiffe://test.local/worker/${workerId}/pool/BUILD`;
    async function cert(name,san,usage){
      openssl(['req','-newkey','rsa:2048','-nodes','-keyout',f(name+'.key'),'-out',f(name+'.csr'),'-subj','/CN='+name]);
      await writeFile(f(name+'.ext'),`subjectAltName=${san}\nextendedKeyUsage=${usage}\n`);
      openssl(['x509','-req','-in',f(name+'.csr'),'-CA',f('ca.pem'),'-CAkey',f('ca.key'),'-CAcreateserial','-out',f(name+'.pem'),'-days','2','-extfile',f(name+'.ext')]);
    }
    await cert('server','DNS:localhost','serverAuth');await cert('client','URI:'+workerUri,'clientAuth');
    const ca=await readFile(f('ca.pem')), serverCert=await readFile(f('server.pem')), clientCert=await readFile(f('client.pem'));
    const fingerprint=sha(new X509Certificate(clientCert).raw);
    await pool.query(`INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt") VALUES ($1,$2,'BUILD',$3,$4,'keyref:day2',$5,'["cpp.gcc14"]','{"maxSlots":32}',now())`,[workerId,hostId,buildProfile,workerUri,fingerprint]);
    const proto=grpc.loadPackageDefinition(protoLoader.loadSync(path.resolve(process.cwd(),'../proto/judge/worker/v1/worker.proto'),{longs:String,enums:String,defaults:true,oneofs:true}));
    const gateway=proto.judge.worker.v1.WorkerGateway;
    grpcServer=new grpc.Server({'grpc.max_receive_message_length':1<<20,'grpc.max_send_message_length':1<<20});
    const buildTokenKey='day2-test-build-token-material-at-least-32-bytes';

    // Actual production artifact verifier.
    // Only the S3 transport is replaced using in-memory object fixtures.
    const storage = new ArtifactStorageService({
      enabled:true,
      bucket:'spv2-report-isolated',
      region:'ap-southeast-1',
      endpoint:'http://127.0.0.1:1',
      forcePathStyle:true,
      accessKeyId:'test-only',
      secretAccessKey:'test-only',
      presignTtlSeconds:60,
      maxArtifactBytes:1048576,
      conditionalWrite:true
    });

    const objects = new Map();
    const readHooks = new Map();
    let storageEnabled = true;

    storage.isEnabled = () => storageEnabled;

    assert.ok(storage.internalClient);

    storage.internalClient.send = async command => {
      const key = command.input.Key;
      const hook = readHooks.get(key);

      if (hook) await hook();

      const body = objects.get(key);

      if (!body) {
        throw Object.assign(new Error('Object missing'), {
          name:'NoSuchKey',
          $metadata:{httpStatusCode:404}
        });
      }

      switch (command.constructor.name) {
        case 'HeadObjectCommand':
          return {ContentLength:body.length};
        case 'GetObjectCommand':
          return {Body:Readable.from([body])};
        default:
          throw new Error('UNEXPECTED_S3_OPERATION');
      }
    };

    grpcServer.addService(gateway.service,workerGatewayHandlers(
      {trustDomain:'test.local',backendInstanceId:'day2-backend',leaseSeconds:600,db:client},
      {enabled:true,tokenHmacKey:buildTokenKey,tokenKeyVersion:'test-v1',leaseSeconds:120,maxSourceBytes:65536,db:client,artifactStorage:storage}));
    const grpcPort=await new Promise((resolve,reject)=>grpcServer.bindAsync('127.0.0.1:0',ServerCredentials.createSsl(ca,[{cert_chain:serverCert,private_key:execFileSync('cat',[f('server.key')])}],true),(e,p)=>e?reject(e):resolve(p)));
    grpcClient=new gateway('localhost:'+grpcPort,grpc.credentials.createSsl(ca,await readFile(f('client.key')),clientCert));
    stream=grpcClient.control();
    async function frame(payload){
      const next=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('worker control frame timeout')),5000);stream.once('data',v=>{clearTimeout(timer);resolve(v);});stream.once('error',e=>{clearTimeout(timer);reject(e);});});
      stream.write(payload);return next;
    }
    const ack=await frame({protocolMajor:1,eventId:'register-day2',register:{workerId,bootId:workerBootId,pool:'BUILD',stableHostIdentity:hostId,profile:buildProfile,protocolMajor:1,minMinor:0,maxMinor:0,capabilities:['cpp.gcc14'],capacity:{maxSlots:32,activeSlots:0},requestId:'register-day2'}});
    const connection=ack.registered.connection;
    await frame({protocolMajor:1,eventId:'heartbeat-day2',heartbeat:{connection,heartbeatSequence:'1',renewalSequence:'1',capacity:{maxSlots:32,activeSlots:0},healthy:true,requestId:'heartbeat-day2'}});
    const unary=(method,request)=>new Promise((resolve,reject)=>grpcClient[method](request,(err,res)=>err?reject(err):resolve(res)));
    const policy=Buffer.alloc(32,0xab),hostIdentity=`spiffe://host.test/host-agent/${hostId}`,hostFingerprint=sha('day2-test-host-certificate');
    await pool.query(`INSERT INTO host_agent_registrations ("stableHostIdentity",status,"resourcePolicyId","resourcePolicyDigest","createdAt","updatedAt") VALUES ($1,'PROVISIONED','build-policy-v1',$2,now(),now())`,[hostId,policy]);
    await pool.query(`INSERT INTO host_agent_certificates (id,"hostId","certificateIdentity",fingerprint,status,"notBefore","notAfter","createdAt") VALUES ($1,$2,$3,$4,'ACTIVE',now()-interval '1 hour',now()+interval '1 day',now())`,[randomUUID(),hostId,hostIdentity,hostFingerprint]);
    const principal={hostId,certificateIdentity:hostIdentity,certificateFingerprint:hostFingerprint};
    const hostSettings={db:client,leaseSeconds:600,authorizationSeconds:90,workerTrustDomain:'test.local',backendInstanceId:'day2-backend',buildLeaseHmacKey:buildTokenKey,buildLeaseHmacKeyVersion:'test-v1'};
    const agentInstanceId=randomUUID(),hostBootId=randomUUID();
    await registerHostAgent(principal,{requestId:'day2-register-host',agentInstanceId,hostBootId},hostSettings);
    const activated=await activateHostAgent(principal,{requestId:'day2-activate-host',agentInstanceId,hostBootId,expectedFencingEpoch:'0',reconciliationReady:true},hostSettings);
    assert.equal(activated.fencingEpoch,'1');
    const keys=generateKeyPairSync('ed25519');
    const grantSettings={db:client,buildLeaseHmacKey:buildTokenKey,buildLeaseHmacKeyVersion:'test-v1',grantTtlSeconds:600,permitV2:{activeSigningKeyId:'integration-v2',privateSigningKey:keys.privateKey,verificationKeyRing:new Map([['integration-v2',keys.publicKey]]),maxPermitLifetimeSeconds:600n}};
    async function createBuildFixture(sourceCode, suffix, { corruptDigest = false, deadlineOffsetMs = 10 * 60_000, retryBudget = 0 } = {}) {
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
        retryBudget, retryPolicy: { maxAttempts: retryBudget + 1, policyVersion: 'build-claim-test-v1', requiredCapabilities: [] }, deadlineAt,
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
    async function claimed(suffix, retryBudget=0){
      const x=await createBuildFixture('int main(){return 0;}\n',suffix,{retryBudget});
      const claim=await unary('claimBuildAttempt',{connection,attempt:{executionId:x.executionId,buildJobId:x.buildJobId,attemptId:x.attemptId,fencingGeneration:'1'},requestId:suffix+'-claim',idempotencyKey:suffix+'-claim',targetProfile:buildProfile});
      assert.equal(claim.disposition,'CLAIMED');
      return {...x,claim,common:{agentInstanceId,hostBootId,fencingEpoch:'1',executionId:x.executionId,buildJobId:x.buildJobId,buildAttemptId:x.attemptId,generation:'1',workerId,workerBootId,leaseId:claim.leaseId,leaseToken:claim.leaseToken}};
    }
    async function authorized(x){
      const auth=await authorizeWorkspace(principal,{...x.common,requestId:'auth-'+x.attemptId,resourcePolicyId:'build-policy-v1',policyDigest:policy.toString('hex')},hostSettings);
      assert.equal(auth.decision,'AUTHORIZED');return auth;
    }
    async function issued(x,auth){return issueHostLaunchGrant(principal,{...x.common,requestId:'issue-'+x.attemptId,workspaceAuthorizationId:auth.authorizationId},grantSettings);}
    async function expire(x){assert.equal((await pool.query('UPDATE build_attempts SET "leaseUntil"=clock_timestamp()-interval \'1 second\' WHERE id=$1',[x.attemptId])).rowCount,1);}
    const reclaim=()=>reclaimExpiredBuildLeases(client,{limit:100});
    async function state(x){
      const [attempt,job,artifact,reservations,evidence,grants,commands]=await Promise.all([
        client.buildAttempt.findUniqueOrThrow({where:{id:x.attemptId}}),client.buildJob.findUniqueOrThrow({where:{id:x.buildJobId}}),
        client.executionArtifact.findUniqueOrThrow({where:{id:x.artifactId}}),client.executionReservation.findMany({where:{buildAttemptId:x.attemptId}}),
        client.runtimeSettlementEvidence.findMany({where:{buildAttemptId:x.attemptId}}),client.hostLaunchGrant.findMany({where:{buildAttemptId:x.attemptId}}),
        client.hostAgentCommand.findMany({where:{buildAttemptId:x.attemptId}})
      ]);return {attempt,job,artifact,reservations,evidence,grants,commands};
    }

    const OK = 'BUILD_RESULT_SUCCEEDED';
    const CE = 'BUILD_RESULT_COMPILE_ERROR';

    async function fixture(label) {
      const x = await claimed(label);
      const auth = await authorized(x);
      const grant = await issued(x, auth);

      await consumeHostLaunchGrant(
        principal,
        grant.grantId,
        {
          requestId:'consume-'+x.attemptId,
          agentInstanceId,
          hostBootId,
          fencingEpoch:'1',
          workspaceAuthorizationId:auth.authorizationId,
          executionId:x.executionId,
          buildJobId:x.buildJobId,
          buildAttemptId:x.attemptId,
          generation:'1',
          workspaceId:auth.workspaceId,
          permitDigestHex:grant.permit.digestHex
        },
        grantSettings
      );

      return { ...x, grantId: grant.grantId };
    }

    function makeReport(x, reportedStatus=OK) {
      const base = `artifacts/${x.executionId}/${x.attemptId}`;
      const payload = Buffer.from('spv2-test-artifact:'+x.attemptId);
      const checksum = sha(payload);
      const eventId = 'build-result:'+x.attemptId+':1';

      const manifest = {
        schemaVersion:1,
        executionId:x.executionId,
        buildJobId:x.buildJobId,
        buildAttemptId:x.attemptId,
        fencingGeneration:'1',
        artifactId:x.artifactId,
        artifactVersion:1,
        objectKey:base+'/payload',
        language:'cpp',
        platform:'linux/amd64',
        abiProfile:'gcc-14-linux-amd64',
        toolchainDigest:'sha256:'+'a'.repeat(64),
        runtimeDigest:'sha256:'+'a'.repeat(64),
        checksumSha256:checksum,
        sizeBytes:payload.length,
        completionEventId:eventId
      };

      objects.set(base+'/payload',payload);
      objects.set(base+'/manifest',Buffer.from(JSON.stringify(manifest)));

      return {
        connection,
        attempt:{
          executionId:x.executionId,
          buildJobId:x.buildJobId,
          attemptId:x.attemptId,
          fencingGeneration:'1'
        },
        requestId:'report-'+x.attemptId,
        eventId,
        leaseId:x.claim.leaseId,
        leaseToken:x.claim.leaseToken,
        status:reportedStatus,
        failureCode:reportedStatus===CE?'COMPILE_ERROR':'',
        artifactId:x.artifactId,
        artifactVersion:1,
        objectKey:base+'/payload',
        manifestKey:base+'/manifest',
        ...(reportedStatus===OK?{
          artifactSha256:Buffer.from(checksum,'hex'),
          artifactSizeBytes:String(payload.length)
        }:{})
      };
    }

    const report = req => unary('reportBuildResult',req);

    function accepted(res, lifecycle, jobStatus) {
      assert.equal(res.disposition,'ACCEPTED');
      assert.equal(res.artifactLifecycle,lifecycle);
      assert.equal(res.buildJobStatus,jobStatus);
    }

    function pending(s) {
      assert.equal(s.attempt.outcomeEventId,null);
      assert.equal(s.artifact.lifecycle,'BUILDING');
      assert.equal(s.job.status,'RUNNING');
      assert.equal(s.job.selectedArtifactId,null);
      assert.equal(s.attempt.settlementStatus,'PENDING');
      assert.equal(s.reservations.length,1);
      assert.equal(s.reservations[0].status,'CLAIMED');
    }

    function committed(s,x,req,success) {
      assert.equal(s.attempt.outcomeEventId,req.eventId);
      assert.equal(s.attempt.outcomeDigest.length,32);
      assert.equal(s.artifact.lifecycle,success?'READY':'FAILED');
      assert.equal(s.job.status,success?'SUCCEEDED':'FAILED');
      assert.equal(s.job.selectedArtifactId,success?x.artifactId:null);

      // Reporting the outcome must NOT release physical capacity.
      assert.equal(s.attempt.settlementStatus,'PENDING');
      assert.equal(s.reservations.length,1);
      assert.equal(s.reservations[0].status,'CLAIMED');
      assert.equal(s.evidence.length,0);

      if(success) {
        assert.equal(s.attempt.outcome,'SUCCEEDED');
        assert.equal(s.artifact.sizeBytes,BigInt(req.artifactSizeBytes));
        assert.equal(
          Buffer.from(s.artifact.checksumSha256).toString('hex'),
          req.artifactSha256.toString('hex')
        );
      }
    }

    let baseline, baselineReq;

    async function settledSlots() {
      return (await buildSlotsReleasedTotal.get()).values.find(metric => metric.labels.reason === 'settle').value;
    }

    function pregrantEvidence(x, auth) {
      return { agentInstanceId, hostBootId, fencingEpoch: '1', executionId: x.executionId,
        buildJobId: x.buildJobId, buildAttemptId: x.attemptId, generation: '1',
        workerId, workspaceAuthorizationId: auth.authorizationId, workspaceId: auth.workspaceId,
        cleanupReference: 'dir:' + auth.workspaceId + ':removed' };
    }

    await t.test('PG-PRE capacity=1, outcome alone, authenticated cleanup, replay and late grant', async () => {
      await pool.query(`UPDATE worker_registrations SET "resourceCapacity"='{"maxSlots":1}' WHERE "workerId"=$1`, [workerId]);
      try {
        const x = await claimed('pre-capacity-a');
        const auth = await authorized(x);
        const evidence = pregrantEvidence(x, auth);
        const dbBefore = await state(x);
        assert.equal(dbBefore.grants.length, 0);
        const blocked = await createBuildFixture('int main(){}', 'pre-blocked', { retryBudget: 0 });
        const claimNext = () => unary('claimBuildAttempt', { connection,
          attempt: { executionId: blocked.executionId, buildJobId: blocked.buildJobId, attemptId: blocked.attemptId, fencingGeneration: '1' },
          requestId: 'pre-capacity-b-claim', idempotencyKey: 'pre-capacity-b-claim', targetProfile: buildProfile });
        assert.equal((await claimNext()).disposition, 'NO_CAPACITY');
        await assert.rejects(report(makeReport(x)), err =>
          err.code === status.FAILED_PRECONDITION && err.details.includes('BUILD_SUCCESS_REQUIRES_CONSUMED_GRANT'));
        const req = makeReport(x, 'BUILD_RESULT_SYSTEM_ERROR');
        req.failureCode = 'BUILD_SCRATCH_QUOTA_EXCEEDED';
        accepted(await report(req), 'FAILED', 'FAILED');
        const afterReport = await state(x);
        committed(afterReport, x, req, false);
        assert.equal((await claimNext()).disposition, 'NO_CAPACITY');
        assert.equal((await report(req)).disposition, 'DUPLICATE');
        for (const [caller, payload] of [
          [{ ...principal, hostId: 'wrong-host' }, evidence],
          [principal, { ...evidence, fencingEpoch: '2' }],
          [principal, { ...evidence, workspaceId: randomUUID() }],
          [principal, { ...evidence, generation: '2' }],
        ]) {
          await assert.rejects(settlePregrantWorkspace(caller, payload, hostSettings), HostAgentError);
        }
        assert.deepEqual(await state(x), afterReport);
        const releasedBefore = await settledSlots();
        const results = await Promise.all([
          settlePregrantWorkspace(principal, evidence, hostSettings),
          settlePregrantWorkspace(principal, evidence, hostSettings),
        ]);
        assert.deepEqual(results.map(r => r.replayed).sort(), [false, true]);
        assert.equal(await settledSlots(), releasedBefore + 1);
        const done = await state(x);
        assert.equal(done.attempt.settlementStatus, 'SETTLED');
        assert.equal(done.reservations[0].status, 'RELEASED');
        assert.equal(done.evidence.length, 1);
        assert.equal(done.evidence[0].fencingVerified, true);
        assert.equal(done.evidence[0].terminationVerified, true);
        assert.equal(done.job.failureCode, req.failureCode);
        assert.equal(done.grants.length, 0);
        assert.equal(await client.buildAttempt.count({ where: { buildJobId: x.buildJobId } }), 1);
        await assert.rejects(issued(x, auth), HostAgentError);
        await assert.rejects(settlePregrantWorkspace(principal, { ...evidence, cleanupReference: 'conflicting:reference' }, hostSettings),
          err => err.code === 'PREGRANT_EVIDENCE_CONFLICT');
        assert.equal((await report(req)).disposition, 'DUPLICATE');
        assert.deepEqual(await state(x), done);
        const next = await claimNext();
        assert.equal(next.disposition, 'CLAIMED');
        const y = { ...blocked, claim: next, common: { ...x.common, executionId: blocked.executionId, buildJobId: blocked.buildJobId,
          buildAttemptId: blocked.attemptId, leaseId: next.leaseId, leaseToken: next.leaseToken } };
        const nextAuth = await authorized(y);
        await settlePregrantWorkspace(principal, pregrantEvidence(y, nextAuth), hostSettings);
        assert.equal((await state(y)).job.failureCode, 'PREGRANT_WORKSPACE_RELEASED');
        const settledWithoutReport = await state(y);
        const late = makeReport(y, 'BUILD_RESULT_SYSTEM_ERROR');
        late.failureCode = 'BUILD_SCRATCH_QUOTA_EXCEEDED';
        assert.equal((await report(late)).disposition, 'REJECTED');
        assert.deepEqual(await state(y), settledWithoutReport);
      } finally {
        await pool.query(`UPDATE worker_registrations SET "resourceCapacity"='{"maxSlots":32}' WHERE "workerId"=$1`, [workerId]);
      }
    });

    await t.test('PG-PRE issuance versus cleanup, and reclaim versus authenticated cleanup', async () => {
      const x = await claimed('pre-issue-race');
      const auth = await authorized(x);
      const outcomes = await Promise.allSettled([
        issued(x, auth), settlePregrantWorkspace(principal, pregrantEvidence(x, auth), hostSettings),
      ]);
      assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
      const raced = await state(x);
      if (raced.grants.length) {
        assert.equal(raced.reservations[0].status, 'CLAIMED');
        assert.equal(raced.evidence.length, 0);
        await expire(x);
        await reclaim();
      } else {
        assert.equal(raced.reservations[0].status, 'RELEASED');
        assert.equal(raced.evidence.length, 1);
      }

      const y = await claimed('pre-reclaim-race');
      const yAuth = await authorized(y);
      await expire(y);
      await Promise.all([reclaim(), settlePregrantWorkspace(principal, pregrantEvidence(y, yAuth), hostSettings)]);
      const settled = await state(y);
      assert.equal(settled.attempt.settlementStatus, 'SETTLED');
      assert.equal(settled.reservations[0].status, 'RELEASED');
      assert.equal(settled.evidence.length, 1);
    });

    await t.test('PG-PRE Stop, cleanup rollback and replay after simulated lost acknowledgement', async () => {
      const x = await claimed('pre-stop-rollback');
      const auth = await authorized(x);
      const staged = makeReport(x, 'BUILD_RESULT_SYSTEM_ERROR');
      staged.failureCode = 'BUILD_SCRATCH_QUOTA_EXCEEDED';
      const [stopped, reported] = await Promise.all([
        stopExecutionService({ userId: ids.user, executionId: x.executionId, cancellationId: 'pre-stop' }, client),
        report(staged),
      ]);
      assert.equal(stopped.closed, true);
      assert.ok(['ACCEPTED', 'REJECTED'].includes(reported.disposition));
      const evidence = pregrantEvidence(x, auth);
      const before = await state(x);
      const releasedBefore = await settledSlots();
      await pool.query(`CREATE FUNCTION d2e_abort_pregrant_release() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW."evidenceRef" LIKE 'pregrant-cleanup:%' THEN RAISE EXCEPTION 'pregrant rollback fixture'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER d2e_abort_pregrant_release BEFORE UPDATE ON execution_reservations
        FOR EACH ROW EXECUTE FUNCTION d2e_abort_pregrant_release()`);
      try {
        await assert.rejects(settlePregrantWorkspace(principal, evidence, hostSettings), /pregrant rollback fixture/);
        assert.deepEqual(await state(x), before);
        assert.equal(await settledSlots(), releasedBefore);
      } finally {
        await pool.query('DROP TRIGGER d2e_abort_pregrant_release ON execution_reservations; DROP FUNCTION d2e_abort_pregrant_release()');
      }
      await settlePregrantWorkspace(principal, evidence, hostSettings);
      const after = await state(x);
      assert.equal(after.reservations[0].status, 'RELEASED');
      assert.equal(after.evidence.length, 1);
      assert.equal((await settlePregrantWorkspace(principal, evidence, hostSettings)).replayed, true);
      assert.deepEqual(await state(x), after);
      assert.equal(await settledSlots(), releasedBefore + 1);
    });

    await t.test('BR-01 success commits verified AMD64 artifact',async()=>{
      baseline=await fixture('br01-success');
      baselineReq=makeReport(baseline);

      pending(await state(baseline));

      accepted(await report(baselineReq),'READY','SUCCEEDED');

      committed(await state(baseline),baseline,baselineReq,true);
    });

    await t.test('BR-02 exact replay is idempotent',async()=>{
      const before=await state(baseline);

      const result=await report(baselineReq);

      assert.equal(result.disposition,'DUPLICATE');
      assert.equal(result.artifactLifecycle,'READY');
      assert.equal(result.buildJobStatus,'SUCCEEDED');
      assert.deepEqual(await state(baseline),before);
    });

    await t.test('BR-03 changed payload conflicts with prior outcome',async()=>{
      const before=await state(baseline);

      const result=await report({
        ...baselineReq,
        artifactSha256:Buffer.alloc(32,0xff)
      });

      assert.equal(result.disposition,'REJECTED');
      assert.equal(result.safeErrorCode,'BUILD_OUTCOME_EVENT_CONFLICT');
      assert.deepEqual(await state(baseline),before);
    });

    await t.test('BR-04 compile error commits without artifact upload',async()=>{
      const x=await fixture('br04-compile-error');
      const req=makeReport(x,CE);

      objects.delete(req.objectKey);
      objects.delete(req.manifestKey);

      accepted(await report(req),'FAILED','FAILED');

      const s=await state(x);
      committed(s,x,req,false);
      assert.equal(s.attempt.outcome,'COMPILE_ERROR');
      assert.equal(s.job.failureKind,'COMPILE_ERROR');
    });

    for(const scenario of [
      {
        id:'BR-05',
        name:'checksum mismatch',
        modify:m=>({...m,checksumSha256:'f'.repeat(64)}),
        code:'ARTIFACT_CHECKSUM_MISMATCH'
      },
      {
        id:'BR-06',
        name:'size mismatch',
        modify:m=>({...m,sizeBytes:m.sizeBytes+1}),
        code:'ARTIFACT_SIZE_MISMATCH'
      },
      {
        id:'BR-07',
        name:'platform metadata mismatch',
        modify:m=>({...m,platform:'linux/arm64'}),
        code:'ARTIFACT_METADATA_MISMATCH'
      }
    ]) {
      await t.test(scenario.id+' '+scenario.name,async()=>{
        const x=await fixture(scenario.id);
        const req=makeReport(x);

        const manifest=JSON.parse(objects.get(req.manifestKey).toString());

        objects.set(
          req.manifestKey,
          Buffer.from(JSON.stringify(scenario.modify(manifest)))
        );

        const result=await report(req);

        accepted(result,'FAILED','FAILED');
        assert.equal(result.safeErrorCode,scenario.code);

        const s=await state(x);
        committed(s,x,req,false);
        assert.equal(s.job.failureKind,'SYSTEM_ERROR');
        assert.equal(s.job.failureCode,scenario.code);
      });
    }

    await t.test('BR-D2E trusted resource error rejects artifact and leaves settlement independent', async () => {
      const x = await fixture('br-d2e-scratch-quota');
      const req = makeReport(x, 'BUILD_RESULT_SYSTEM_ERROR');
      req.failureCode = 'BUILD_SCRATCH_QUOTA_EXCEEDED';
      req.retryableHint = false;
      const before = await state(x);
      await assert.rejects(report({ ...req, status: CE }), error =>
        error.code === status.INVALID_ARGUMENT && error.details.includes('BUILD_RESOURCE_FAILURE_STATUS_MISMATCH'));
      assert.deepEqual(await state(x), before);
      const first = await report(req);
      accepted(first, 'FAILED', 'FAILED');
      assert.equal(first.safeErrorCode, req.failureCode);
      const after = await state(x);
      committed(after, x, req, false);
      assert.equal(after.job.failureCode, req.failureCode);
      assert.equal(after.job.failureKind, 'SYSTEM_ERROR');
      assert.equal(after.attempt.outcome, 'SYSTEM_ERROR');
      assert.equal(await client.buildAttempt.count({ where: { buildJobId: x.buildJobId } }), 1);
      assert.equal((await report(req)).disposition, 'DUPLICATE');
      assert.deepEqual(await state(x), after);

      // Exercise the existing authenticated post-launch settlement boundary
      // with fixture evidence. An outcome report cannot release the slot.
      const evidence = { agentInstanceId, hostBootId, fencingEpoch: '1',
        evidenceDigestHex: sha('fixture-cleanup-' + x.attemptId), evidenceReference: 'fixture:quota-cleanup',
        releaseReason: 'BUILD_FAILED' };
      assert.equal((await settleHostLaunchGrant(principal, x.grantId, evidence, grantSettings)).replayed, false);
      const settled = await state(x);
      assert.equal(settled.attempt.settlementStatus, 'SETTLED');
      assert.equal(settled.reservations[0].status, 'RELEASED');
      assert.equal(settled.evidence.length, 1);
      assert.equal(settled.artifact.lifecycle, 'FAILED');
      assert.equal((await settleHostLaunchGrant(principal, x.grantId, evidence, grantSettings)).replayed, true);
      assert.equal((await report(req)).disposition, 'DUPLICATE');
      assert.deepEqual(await state(x), settled);
    });

    await t.test('BR-08 invalid lease token changes nothing',async()=>{
      const x=await fixture('br08-token');
      const req=makeReport(x);
      const before=await state(x);

      await assert.rejects(
        report({...req,leaseToken:'invalid-token'}),
        e=>e.code===status.PERMISSION_DENIED
      );

      assert.deepEqual(await state(x),before);
    });

    await t.test('BR-09 stale generation changes nothing',async()=>{
      const x=await fixture('br09-generation');
      const req=makeReport(x);
      const before=await state(x);

      await assert.rejects(
        report({...req,attempt:{...req.attempt,fencingGeneration:'2'}}),
        e=>e.code===status.FAILED_PRECONDITION
      );

      assert.deepEqual(await state(x),before);
    });

    await t.test('BR-10 expired lease blocks result commit',async()=>{
      const x=await fixture('br10-expired');
      const req=makeReport(x);

      await expire(x);

      const before=await state(x);
      const res=await report(req);

      assert.equal(res.disposition,'REJECTED');
      assert.equal(res.safeErrorCode,'BUILD_LEASE_EXPIRED');
      assert.deepEqual(await state(x),before);
    });

    await t.test('BR-11 concurrent reports commit exactly once',async()=>{
      const x=await fixture('br11-concurrent');
      const req=makeReport(x);

      const results=await Promise.all([
        report(req),
        report(req)
      ]);

      assert.deepEqual(
        results.map(r=>r.disposition).sort(),
        ['ACCEPTED','DUPLICATE']
      );

      committed(await state(x),x,req,true);
    });

    await t.test('BR-12 transaction failure rolls back all outcome changes',async()=>{
      const x=await fixture('br12-rollback');
      const req=makeReport(x);
      const before=await state(x);

      await pool.query(`
        CREATE FUNCTION spv2_test_fail_report()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.id='${x.buildJobId}'::uuid
             AND NEW.status='SUCCEEDED' THEN
            RAISE EXCEPTION 'SPV2_TEST_FORCED_REPORT_FAILURE';
          END IF;
          RETURN NEW;
        END $$;

        CREATE TRIGGER spv2_test_fail_report
        BEFORE UPDATE ON build_jobs
        FOR EACH ROW EXECUTE FUNCTION spv2_test_fail_report();
      `);

      try {
        await assert.rejects(
          report(req),
          e=>e.code===status.INTERNAL
        );

        assert.deepEqual(await state(x),before);
      } finally {
        await pool.query(`
          DROP TRIGGER spv2_test_fail_report ON build_jobs;
          DROP FUNCTION spv2_test_fail_report();
        `);
      }

      accepted(await report(req),'READY','SUCCEEDED');
      committed(await state(x),x,req,true);
    });

    await t.test('BR-13 Stop between preflight and result commit',async()=>{
      const x=await fixture('br13-stop-race');
      const req=makeReport(x);

      let stopped=false;

      readHooks.set(req.manifestKey,async()=>{
        if(stopped)return;

        const res=await stopExecutionService({
          executionId:x.executionId,
          userId:ids.user,
          cancellationId:'spv2-stop-'+x.attemptId
        },client);

        assert.equal(res.closed,true);
        stopped=true;
      });

      try {
        const result=await report(req);

        assert.ok(stopped);
        assert.equal(result.disposition,'REJECTED');
        assert.equal(result.safeErrorCode,'PARENT_GATE_CLOSED');

        pending(await state(x));

        const parent=await client.interactiveExecution.findUniqueOrThrow({
          where:{id:x.executionId}
        });

        assert.equal(parent.status,'STOPPING');
      } finally {
        readHooks.delete(req.manifestKey);
      }
    });

    await t.test('BR-14 storage unavailable does not commit result',async()=>{
      const x=await fixture('br14-storage-unavailable');
      const req=makeReport(x);
      const before=await state(x);

      readHooks.set(req.manifestKey,async()=>{
        throw new Error('SPV2_TEST_STORAGE_UNAVAILABLE');
      });

      try {
        await assert.rejects(
          report(req),
          e=>e.code===status.UNAVAILABLE
        );
        assert.deepEqual(await state(x),before);
      } finally {
        readHooks.delete(req.manifestKey);
      }

      accepted(await report(req),'READY','SUCCEEDED');
      committed(await state(x),x,req,true);
    });

    await t.test('BR-15 disabled storage cannot confirm success',async()=>{
      const x=await fixture('br15-storage-disabled');
      const req=makeReport(x);
      const before=await state(x);

      storageEnabled=false;

      try {
        await assert.rejects(
          report(req),
          e=>e.code===status.FAILED_PRECONDITION
        );

        assert.deepEqual(await state(x),before);
      } finally {
        storageEnabled=true;
      }
    });

    t.diagnostic('SPV2_REPORT_RESULT_CASES_EXECUTED');
  } finally {
    stream?.cancel();grpcClient?.close();grpcServer?.forceShutdown();
    if(certDir)await rm(certDir,{recursive:true,force:true});
    await client?.$disconnect().catch(()=>{});
    await pool?.end().catch(()=>{});
    if(containerId){
      const actual=docker('inspect','--format','{{.Id}}|{{.Name}}|{{.Image}}|{{index .Config.Labels "judge.acceptance"}}|{{index .Config.Labels "judge.acceptance.run"}}',containerId).trim();
      assert.equal(actual,[containerId,'/'+name,image,marker,runId].join('|'),'refuse cleanup of any other container');
      docker('rm','-f',containerId);
    }
  }
});
