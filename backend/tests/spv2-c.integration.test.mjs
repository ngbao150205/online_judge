// SPV2 Day 2 C: disposable PostgreSQL admission, mTLS claim/fetch, no-grant reclaim.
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
import grpc, { ServerCredentials, status } from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import { workerGatewayHandlers } from '../dist/src/grpc/worker-server.js';
import { activateHostAgent, registerHostAgent } from '../dist/src/services/host-agent/registration.service.js';
import { acceptExecutionRequest } from '../dist/src/services/execution/acceptance.service.js';
import { reclaimExpiredBuildLeases } from '../dist/src/services/build/build-dispatcher.service.js';

const image = 'sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1';
const ids = { user: randomUUID(), problem: randomUUID() };
const sha = v => createHash('sha256').update(v).digest('hex');
const docker = (...args) => execFileSync('docker', ['--context', 'desktop-linux', ...args], {encoding:'utf8', timeout:60000});
const runId = process.env.ACCEPTANCE_RUN_ID;
const marker = 'spv2-c';
test('SPV2 C PostgreSQL admission, claim, fetch and release', {skip: process.env.RUN_POSTGRES_INTEGRATION !== 'true', timeout:240000}, async t => {
  assert.match(runId ?? '', /^[a-f0-9]{32}$/);
  assert.equal(process.env.DOCKER_CONTEXT,'desktop-linux');
  for (const v of ['DOCKER_HOST','DOCKER_TLS_VERIFY','DOCKER_CERT_PATH','DOCKER_API_VERSION','DOCKER_CONFIG']) assert.equal(process.env[v],undefined);
  assert.equal(process.env.POSTGRES_TEST_IMAGE,image);
  assert.equal(docker('image','inspect',image,'--format','{{.Id}}').trim(),image);
  const name = 'judge-spv2-c-' + runId;
  const password = randomBytes(24).toString('hex');
  let containerId, pool, client, certDir, grpcServer, grpcClient, stream;
  const buildProfile = 'linux-amd64-c-gcc14';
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
    await pool.query(`INSERT INTO worker_registrations ("workerId","stableHostIdentity",pool,profile,"certificateIdentity","certificateKeyRef","certificateFingerprint",capabilities,"resourceCapacity","updatedAt") VALUES ($1,$2,'BUILD',$3,$4,'keyref:day2',$5,'["c.gcc14"]','{"maxSlots":32}',now())`,[workerId,hostId,buildProfile,workerUri,fingerprint]);
    const proto=grpc.loadPackageDefinition(protoLoader.loadSync(path.resolve(process.cwd(),'../proto/judge/worker/v1/worker.proto'),{longs:String,enums:String,defaults:true,oneofs:true}));
    const gateway=proto.judge.worker.v1.WorkerGateway;
    grpcServer=new grpc.Server({'grpc.max_receive_message_length':1<<20,'grpc.max_send_message_length':1<<20});
    const buildTokenKey='day2-test-build-token-material-at-least-32-bytes';
    grpcServer.addService(gateway.service,workerGatewayHandlers(
      {trustDomain:'test.local',backendInstanceId:'day2-backend',leaseSeconds:600,db:client},
      {enabled:true,tokenHmacKey:buildTokenKey,tokenKeyVersion:'test-v1',leaseSeconds:120,maxSourceBytes:65536,db:client}));
    const grpcPort=await new Promise((resolve,reject)=>grpcServer.bindAsync('127.0.0.1:0',ServerCredentials.createSsl(ca,[{cert_chain:serverCert,private_key:execFileSync('cat',[f('server.key')])}],true),(e,p)=>e?reject(e):resolve(p)));
    grpcClient=new gateway('localhost:'+grpcPort,grpc.credentials.createSsl(ca,await readFile(f('client.key')),clientCert));
    stream=grpcClient.control();
    async function frame(payload){
      const next=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('worker control frame timeout')),5000);stream.once('data',v=>{clearTimeout(timer);resolve(v);});stream.once('error',e=>{clearTimeout(timer);reject(e);});});
      stream.write(payload);return next;
    }
    const ack=await frame({protocolMajor:1,eventId:'register-day2',register:{workerId,bootId:workerBootId,pool:'BUILD',stableHostIdentity:hostId,profile:buildProfile,protocolMajor:1,minMinor:0,maxMinor:0,capabilities:['c.gcc14'],capacity:{maxSlots:32,activeSlots:0},requestId:'register-day2'}});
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

    const imageDigest = 'sha256:' + 'a'.repeat(64); // test-only metadata; no image pulled.
    const settings = {
      canonicalEnabled: true, maxSnapshotBytes: 1048576, userWorkLimit: 1000, globalWorkLimit: 1000,
      outputLimitBytes: 1048576, policyVersion: 'spv2-c-test-v1', submissionTimeoutSeconds: 1800,
      buildMaxAttempts: 1, targetPlatform: 'linux/amd64', cppImageDigest: imageDigest,
      pythonImageDigest: 'sha256:' + 'b'.repeat(64),
    };
    const input = { type: 'PLAYGROUND', ownerId: ids.user, idempotencyKey: 'spv2-c-admission',
      language: 'c', sourceCode: 'int main(void) { return 0; }' };
    await assert.rejects(acceptExecutionRequest({ ...input, idempotencyKey: 'spv2-c-arm64' },
      { client, settings: { ...settings, targetPlatform: 'linux/arm64' } }),
      err => err.code === 'EXECUTION_LANGUAGE_UNSUPPORTED');
    assert.equal(await client.interactiveExecution.count({ where: { userId: ids.user } }), 0);
    for (const [language, sourceCode, profile, abi] of [
      ['cpp', 'int main() { return 0; }', 'linux-amd64-cpp-gcc14', 'gcc-14-linux-amd64'],
      ['python', 'print(1)', 'linux-amd64-python312', 'python-3.12-linux-amd64'],
      ['javascript', 'console.log(1);', 'linux-amd64-node24-js', 'node-24-linux-amd64'],
      ['typescript', 'const x: number = 1;', 'linux-amd64-node24-ts59', 'node-24-linux-amd64'],
    ]) {
      const request = { ...input, language, sourceCode, idempotencyKey: `spv2-profile-${language}` };
      const nodeBuild = abi === 'node-24-linux-amd64';
      if (nodeBuild) {
        await assert.rejects(acceptExecutionRequest(request, { client, settings: {
          ...settings, nodeBuildsEnabled: false, nodeImageDigest: imageDigest,
        } }), error => error.code === 'EXECUTION_LANGUAGE_UNSUPPORTED');
      }
      await assert.rejects(acceptExecutionRequest(request, { client, settings: {
        ...settings, nodeBuildsEnabled: true, nodeImageDigest: imageDigest, targetPlatform: 'linux/arm64',
      } }), error => error.code === 'EXECUTION_LANGUAGE_UNSUPPORTED');
      const result = await acceptExecutionRequest(request, { client, settings: {
        ...settings, nodeBuildsEnabled: nodeBuild, nodeImageDigest: imageDigest,
      } });
      const artifact = await client.executionArtifact.findFirstOrThrow({ where: { executionId: result.executionId } });
      assert.equal(artifact.platform, 'linux/amd64');
      assert.equal(artifact.abiProfile, abi);
      assert.equal(artifact.language, language);
      const job = await client.buildJob.findUniqueOrThrow({ where: { executionId: result.executionId } });
      assert.equal(job.profile, profile);
      assert.equal(job.retryBudget, 0);
      const event = await client.executionOutbox.findFirstOrThrow({ where: { executionId: result.executionId, eventType: 'BuildRequested' } });
      assert.equal(event.payload.toolchainProfile, profile);
      assert.equal(event.payload.sourceDigest, sha(sourceCode));
      assert.equal(event.payload.targetPlatform, 'linux/amd64');
      assert.equal(event.payload.language, language);
    }
    const accepted = await acceptExecutionRequest(input, { client, settings });
    assert.equal(accepted.status, 'BUILDING');
    const replay = await acceptExecutionRequest(input, { client, settings });
    assert.equal(replay.executionId, accepted.executionId);
    assert.equal(replay.replayed, true);
    const job = await client.buildJob.findUniqueOrThrow({ where: { executionId: accepted.executionId } });
    assert.equal(job.profile, buildProfile);
    assert.equal(job.retryBudget, 0);
    assert.equal(job.currentGeneration, 1n);
    const artifact = await client.executionArtifact.findFirstOrThrow({ where: { executionId: accepted.executionId } });
    assert.equal(artifact.language, 'c');
    assert.equal(artifact.platform, 'linux/amd64');
    assert.equal(artifact.abiProfile, 'gcc-14-linux-amd64');
    assert.equal(artifact.toolchainDigest, imageDigest);
    assert.equal(artifact.runtimeDigest, imageDigest);
    const events = await client.executionOutbox.findMany({ where: { executionId: accepted.executionId, eventType: 'BuildRequested' } });
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.language, 'c');
    assert.equal(events[0].payload.toolchainProfile, buildProfile);
    assert.equal(events[0].payload.targetPlatform, 'linux/amd64');
    const attempt = { executionId: accepted.executionId, buildJobId: job.id,
      attemptId: job.currentAttemptId, fencingGeneration: '1' };
    const claim = await unary('claimBuildAttempt', { connection, attempt,
      requestId: 'spv2-c-claim', idempotencyKey: 'spv2-c-claim', targetProfile: buildProfile });
    assert.equal(claim.disposition, 'CLAIMED');
    const fetched = await unary('fetchBuildInput', { connection, attempt, requestId: 'spv2-c-fetch',
      leaseId: claim.leaseId, leaseToken: claim.leaseToken, sourceRef: 'interactive-execution:' + accepted.executionId });
    assert.equal(fetched.language, 'c');
    assert.deepEqual(Buffer.from(fetched.source), Buffer.from(input.sourceCode));
    assert.equal(Buffer.from(fetched.expectedSha256).toString('hex'), sha(input.sourceCode));
    const immutable = JSON.parse(Buffer.from(fetched.immutableConfig).toString('utf8'));
    assert.equal(immutable.targetProfile, buildProfile);
    assert.equal(immutable.artifact.platform, 'linux/amd64');
    assert.equal(immutable.artifact.abiProfile, 'gcc-14-linux-amd64');
    assert.equal(immutable.artifact.toolchainDigest, imageDigest);
    assert.equal(immutable.fencingGeneration, '1');
    assert.deepEqual(immutable.limits, { timeLimitMs: 60000, memoryLimitMiB: 512, outputLimitBytes: 1048576 });
    t.diagnostic('SPV2_C_ADMISSION_CLAIM_FETCH_VERIFIED');

    // Test-only expiry in the disposable container; use the real reclaim service.
    assert.equal((await pool.query('UPDATE build_attempts SET "leaseUntil"=clock_timestamp()-interval \'1 second\' WHERE id=$1',
      [job.currentAttemptId])).rowCount, 1);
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
    t.diagnostic('SPV2_C_CAPACITY_RELEASE_VERIFIED');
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
