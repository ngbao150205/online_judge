// Day 2 reclaim acceptance, baseline a400702; install in backend/tests.
// Independent disposable PostgreSQL, production claim + authorization + grant + reclaim.
// No production evidence is seeded. Expiry and failure injection are test-only.
import assert from 'node:assert/strict';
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
import { issueHostLaunchGrant, consumeHostLaunchGrant, settleHostLaunchGrant } from '../dist/src/services/host-agent/launch-grant.service.js';
import { reclaimExpiredBuildLeases, refreshBuildSlotGauges } from '../dist/src/services/build/build-dispatcher.service.js';
import { buildSlotCleanupFailuresTotal, buildSlotsClaimed, buildSlotsReclaimedTotal, buildSlotsReleasedTotal, buildSlotsReserved } from '../dist/src/monitoring/metrics.js';

const image = 'sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1';
const ids = { user: randomUUID(), problem: randomUUID() };
const sha = v => createHash('sha256').update(v).digest('hex');
const docker = (...args) => execFileSync('docker', ['--context', 'desktop-linux', ...args], {encoding:'utf8', timeout:60000});
const runId = process.env.ACCEPTANCE_RUN_ID;
const marker = 'day2-reclaim';
async function metricValue(metric, labels = {}) {
  const data = await metric.get();
  return data.values.find(v => Object.entries(labels).every(([key, value]) => v.labels[key] === value))?.value ?? 0;
}
test('Day 2 PostgreSQL Reclaim acceptance', {skip: process.env.RUN_POSTGRES_INTEGRATION !== 'true', timeout:240000}, async t => {
  assert.match(runId ?? '', /^[a-f0-9]{32}$/);
  assert.equal(process.env.DOCKER_CONTEXT,'desktop-linux');
  for (const v of ['DOCKER_HOST','DOCKER_TLS_VERIFY','DOCKER_CERT_PATH','DOCKER_API_VERSION','DOCKER_CONFIG']) assert.equal(process.env[v],undefined);
  assert.equal(process.env.POSTGRES_TEST_IMAGE,image);
  assert.equal(docker('image','inspect',image,'--format','{{.Id}}').trim(),image);
  const name = 'judge-day2-reclaim-' + runId;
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
    const reclaimedMetric=()=>metricValue(buildSlotsReclaimedTotal);
    const releasedMetric=()=>metricValue(buildSlotsReleasedTotal,{reason:'reclaim'});
    async function state(x){
      const [attempt,job,artifact,reservations,evidence,grants,commands]=await Promise.all([
        client.buildAttempt.findUniqueOrThrow({where:{id:x.attemptId}}),client.buildJob.findUniqueOrThrow({where:{id:x.buildJobId}}),
        client.executionArtifact.findUniqueOrThrow({where:{id:x.artifactId}}),client.executionReservation.findMany({where:{buildAttemptId:x.attemptId}}),
        client.runtimeSettlementEvidence.findMany({where:{buildAttemptId:x.attemptId}}),client.hostLaunchGrant.findMany({where:{buildAttemptId:x.attemptId}}),
        client.hostAgentCommand.findMany({where:{buildAttemptId:x.attemptId}})
      ]);return {attempt,job,artifact,reservations,evidence,grants,commands};
    }
    function noErrors(result){assert.deepEqual(result.failed,[]);}
    function settled(s,{terminal=true}={}){
      assert.ok(s.attempt.fencedAt);assert.equal(s.attempt.settlementStatus,'SETTLED');
      assert.equal(s.reservations.length,1);assert.equal(s.reservations[0].status,'RELEASED');assert.ok(s.reservations[0].releasedAt);
      assert.equal(s.evidence.length,1);assert.equal(s.evidence[0].settlement,'SETTLED');assert.equal(s.evidence[0].generation,1n);
      assert.equal(s.evidence[0].executionId,s.job.executionId);assert.equal(s.evidence[0].runtimeIdentity,s.attempt.runtimeIdentity);
      assert.ok(s.evidence[0].resourceCleanupVerified);assert.ok(s.evidence[0].fencingVerified);assert.ok(s.evidence[0].terminationVerified);
      assert.equal(s.evidence[0].noLaunchVerified,false);
      assert.equal(s.reservations[0].evidenceRef,s.evidence[0].evidenceRef);
      assert.equal(s.grants.length,0);assert.equal(s.commands.length,0);assert.equal(s.job.selectedArtifactId,null);
      if(terminal){assert.equal(s.job.status,'FAILED');assert.equal(s.job.failureCode,'BUILD_LEASE_EXPIRED_NO_GRANT');assert.equal(s.artifact.lifecycle,'FAILED');}
    }
    await t.test('PG-01 unclaimed Attempt without lease is not reclaimed',async()=>{
      const x=await createBuildFixture('int main(){}','unclaimed');
      const before=await state(x);assert.equal(before.attempt.leaseUntil,null);noErrors(await reclaim());
      assert.deepEqual(await state(x),before);
    });
    let baseline;
    await t.test('PG-02/12 claimed no-grant/no-authorization settles exact generation and releases once',async()=>{
      baseline=await claimed('no-grant');
      const reclaimedBefore=await reclaimedMetric(),releasedBefore=await releasedMetric();
      const before=await state(baseline);assert.ok(before.attempt.launchGrantedAt);assert.equal(before.reservations[0].status,'CLAIMED');
      await expire(baseline);const r=await reclaim();noErrors(r);assert.equal(r.settledNoGrant,1);assert.equal(r.reservationsReleased,1);
      assert.equal(await reclaimedMetric()-reclaimedBefore,1);assert.equal(await releasedMetric()-releasedBefore,1);
      settled(await state(baseline));
    });
    await t.test('PG-06 replay is a no-op for settled Attempt',async()=>{
      assert.ok(baseline);const before=await state(baseline),reclaimedBefore=await reclaimedMetric(),releasedBefore=await releasedMetric();const r=await reclaim();noErrors(r);
      assert.equal(r.reservationsReleased,0);assert.deepEqual(await state(baseline),before);
      assert.equal(await reclaimedMetric(),reclaimedBefore);assert.equal(await releasedMetric(),releasedBefore);
    });
    await t.test('PG-03 authorization without Grant fails closed',async()=>{
      const x=await claimed('auth-only');await authorized(x);await expire(x);const r=await reclaim();noErrors(r);assert.equal(r.unresolved,1);
      const s=await state(x);assert.ok(s.attempt.fencedAt);assert.equal(s.attempt.settlementStatus,'UNRESOLVED');
      assert.equal(s.reservations[0].status,'CLAIMED');assert.equal(s.evidence.length,0);assert.equal(s.commands.length,0);
      const again=await reclaim();noErrors(again);assert.deepEqual(await state(x),s);
    });
    await t.test('PG-14 gauges refresh from durable PostgreSQL reservation state',async()=>{
      const expected=await pool.query(`SELECT status::text AS status,count(*)::int AS count FROM execution_reservations WHERE pool='BUILD'::"WorkerPool" AND status IN ('RESERVED'::"ReservationStatus",'CLAIMED'::"ReservationStatus") GROUP BY status`);
      const actual=Object.fromEntries(expected.rows.map(row=>[row.status,row.count]));
      const refreshed=await refreshBuildSlotGauges(client);
      assert.deepEqual(refreshed,{reserved:actual.RESERVED??0,claimed:actual.CLAIMED??0});
      const reserved=await buildSlotsReserved.get(),claimedRows=await buildSlotsClaimed.get();
      assert.equal(reserved.values[0].value,actual.RESERVED??0);assert.equal(claimedRows.values[0].value,actual.CLAIMED??0);
      const failedRefresh=await refreshBuildSlotGauges({$queryRaw:async()=>{throw new Error('test-only temporary database outage');}});
      assert.equal(failedRefresh,null);
      assert.equal((await buildSlotsReserved.get()).values[0].value,actual.RESERVED??0,'failed refresh preserves last-known gauge');
      const recovered=await refreshBuildSlotGauges(client);
      assert.deepEqual(recovered,{reserved:actual.RESERVED??0,claimed:actual.CLAIMED??0},'later PostgreSQL refresh restores gauges from durable state');
    });
    for(const consume of [false,true]){
      await t.test(consume?'PG-05 consumed Grant requires cancellation':'PG-04 issued Grant requires cancellation',async()=>{
        const x=await claimed(consume?'consumed':'issued'),auth=await authorized(x),grant=await issued(x,auth);
        if(consume)await consumeHostLaunchGrant(principal,grant.grantId,{requestId:'consume-'+x.attemptId,agentInstanceId,hostBootId,fencingEpoch:'1',workspaceAuthorizationId:auth.authorizationId,executionId:x.executionId,buildJobId:x.buildJobId,buildAttemptId:x.attemptId,generation:'1',workspaceId:auth.workspaceId,permitDigestHex:grant.permit.digestHex},grantSettings);
        await expire(x);const r=await reclaim();noErrors(r);assert.equal(r.cancelCommandsEnqueued,1);
        const s=await state(x);assert.equal(s.grants[0].status,'CANCEL_REQUESTED');assert.equal(s.commands.length,1);assert.equal(s.commands[0].grantId,grant.grantId);assert.equal(s.commands[0].commandType,'CANCEL_BUILD');
        assert.equal(s.attempt.settlementStatus,'PENDING');assert.equal(s.reservations[0].status,'CLAIMED');assert.equal(s.evidence.length,0);
        noErrors(await reclaim());assert.deepEqual(await state(x),s);
      });
    }
    await t.test('PG-07 simultaneous reclaim calls release exactly once',async()=>{
      const x=await claimed('concurrent-reclaim'),reclaimedBefore=await reclaimedMetric(),releasedBefore=await releasedMetric();await expire(x);
      const results=await Promise.all([reclaim(),reclaim()]);results.forEach(noErrors);
      assert.equal(results.reduce((n,r)=>n+r.settledNoGrant,0),1);assert.equal(results.reduce((n,r)=>n+r.reservationsReleased,0),1);
      assert.equal(await reclaimedMetric()-reclaimedBefore,1);assert.equal(await releasedMetric()-releasedBefore,1);
      settled(await state(x));
    });
    await t.test('PG-08 fresh grant issuance concurrent with expired-attempt reclaim is rejected',async()=>{
      const x=await claimed('race-issue'),auth=await authorized(x);await expire(x);
      const [a,b]=await Promise.allSettled([reclaim(),issued(x,auth)]);
      assert.equal(a.status,'fulfilled');noErrors(a.value);assert.equal(b.status,'rejected');assert.ok(b.reason instanceof HostAgentError);assert.equal(b.reason.code,'BUILD_LEASE_INVALID');
      const s=await state(x);assert.equal(s.grants.length,0);assert.equal(s.attempt.settlementStatus,'UNRESOLVED');assert.equal(s.reservations[0].status,'CLAIMED');
    });
    await t.test('PG-09 injected reservation update failure rolls back reclaim atomically',async()=>{
      const x=await claimed('rollback');await expire(x);const before=await state(x),reclaimedBefore=await reclaimedMetric(),releasedBefore=await releasedMetric(),failuresBefore=await metricValue(buildSlotCleanupFailuresTotal,{stage:'reclaim'});
      await pool.query(`CREATE FUNCTION day2_test_fail_release() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."buildAttemptId"='${x.attemptId}'::uuid AND NEW.status='RELEASED' THEN RAISE EXCEPTION 'DAY2_TEST_FORCED_RELEASE_FAILURE'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER day2_test_fail_release BEFORE UPDATE ON execution_reservations FOR EACH ROW EXECUTE FUNCTION day2_test_fail_release();`);
      try{const r=await reclaim();assert.equal(r.failed.length,1);assert.equal(r.failed[0].buildAttemptId,x.attemptId);assert.equal(r.reservationsReleased,0);assert.deepEqual(await state(x),before);assert.equal(await reclaimedMetric(),reclaimedBefore);assert.equal(await releasedMetric(),releasedBefore);assert.equal(await metricValue(buildSlotCleanupFailuresTotal,{stage:'reclaim'})-failuresBefore,1);}
      finally{await pool.query('DROP TRIGGER day2_test_fail_release ON execution_reservations; DROP FUNCTION day2_test_fail_release();');}
      noErrors(await reclaim());assert.equal(await reclaimedMetric()-reclaimedBefore,1);assert.equal(await releasedMetric()-releasedBefore,1);settled(await state(x));
    });

    await t.test('PG-13 actual grant settlement commits once, replays safely, rejects conflicts, and records only committed releases',async()=>{
      const x=await claimed('direct-settlement'),auth=await authorized(x),grant=await issued(x,auth);
      const consumeInput={requestId:'consume-'+x.attemptId,agentInstanceId,hostBootId,fencingEpoch:'1',workspaceAuthorizationId:auth.authorizationId,executionId:x.executionId,buildJobId:x.buildJobId,buildAttemptId:x.attemptId,generation:'1',workspaceId:auth.workspaceId,permitDigestHex:grant.permit.digestHex};
      await consumeHostLaunchGrant(principal,grant.grantId,consumeInput,grantSettings);
      const releasedBefore=await metricValue(buildSlotsReleasedTotal,{reason:'settle'});
      const settleInput={agentInstanceId,hostBootId,fencingEpoch:'1',evidenceDigestHex:'c'.repeat(64),evidenceReference:'day2-direct-settlement:'+x.attemptId,releaseReason:'BUILD_COMPLETE'};
      const before=await state(x);
      await pool.query(`CREATE FUNCTION day2_test_fail_settle_release() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."buildAttemptId"='${x.attemptId}'::uuid AND NEW.status='RELEASED' THEN RAISE EXCEPTION 'DAY2_TEST_FORCED_SETTLEMENT_RELEASE_FAILURE'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER day2_test_fail_settle_release BEFORE UPDATE ON execution_reservations FOR EACH ROW EXECUTE FUNCTION day2_test_fail_settle_release();`);
      try{
        await assert.rejects(settleHostLaunchGrant(principal,grant.grantId,settleInput,grantSettings));
        assert.deepEqual(await state(x),before);
        assert.equal(await metricValue(buildSlotsReleasedTotal,{reason:'settle'}),releasedBefore);
      }finally{await pool.query('DROP TRIGGER day2_test_fail_settle_release ON execution_reservations; DROP FUNCTION day2_test_fail_settle_release();');}
      const settledResult=await settleHostLaunchGrant(principal,grant.grantId,settleInput,grantSettings);
      assert.equal(settledResult.status,'SETTLED');assert.equal(settledResult.replayed,false);
      const after=await state(x);assert.equal(after.attempt.settlementStatus,'SETTLED');assert.equal(after.reservations[0].status,'RELEASED');assert.equal(after.grants[0].status,'SETTLED');assert.equal(after.evidence.length,1);
      assert.equal(await metricValue(buildSlotsReleasedTotal,{reason:'settle'})-releasedBefore,1);
      const replay=await settleHostLaunchGrant(principal,grant.grantId,settleInput,grantSettings);
      assert.equal(replay.replayed,true);assert.equal(await metricValue(buildSlotsReleasedTotal,{reason:'settle'})-releasedBefore,1);
      await assert.rejects(settleHostLaunchGrant(principal,grant.grantId,{...settleInput,fencingEpoch:'2'},grantSettings),e=>e instanceof HostAgentError&&e.code==='GRANT_AUTHORITY_MISMATCH');
      assert.equal(await metricValue(buildSlotsReleasedTotal,{reason:'settle'})-releasedBefore,1);
    });
    await t.test('PG-10A fenced worker cannot renew lease',async()=>{
      const x=await claimed('stale-renew');await expire(x);noErrors(await reclaim());settled(await state(x));
      const before=await state(x);
      await assert.rejects(unary('renewBuildLease',{connection,attempt:{executionId:x.executionId,buildJobId:x.buildJobId,attemptId:x.attemptId,fencingGeneration:'1'},requestId:'renew-stale-'+x.attemptId,leaseId:x.claim.leaseId,leaseToken:x.claim.leaseToken,renewalSequence:'1'}),e=>e.code===status.FAILED_PRECONDITION);
      assert.deepEqual(await state(x),before);
    });
    await t.test('PG-11 positive retry budget preserves job without selecting artifact',async()=>{
      const x=await claimed('retryable',1);await expire(x);noErrors(await reclaim());const s=await state(x);settled(s,{terminal:false});
      assert.equal(s.job.status,'RUNNING');assert.equal(s.job.retryBudget,1);assert.equal(s.job.currentGeneration,1n);
    });

    await t.test(
      'LIVE-R1-R8 autonomous dispatcher reclaim restores worker capacity',
      async () => {
        const a = await claimed('live-loop-owner');

        const activeReservations =
          await client.executionReservation.count({
            where: {
              workerId,
              pool: 'BUILD',
              status: { in: ['RESERVED', 'CLAIMED'] }
            }
          });

        assert.ok(activeReservations > 0);

        // Test-only capacity setup in the disposable database.
        // Existing reservations occupy every provisioned slot.
        await pool.query(
          `UPDATE worker_registrations
           SET "resourceCapacity"=$2::jsonb
           WHERE "workerId"=$1`,
          [
            workerId,
            JSON.stringify({
              maxSlots: activeReservations
            })
          ]
        );

        const b = await createBuildFixture(
          'int main(){return 0;}',
          'live-loop-probe'
        );

        const claimProbe = suffix => unary('claimBuildAttempt', {
          connection,
          attempt: {
            executionId: b.executionId,
            buildJobId: b.buildJobId,
            attemptId: b.attemptId,
            fencingGeneration: '1'
          },
          requestId: 'live-loop-probe-' + suffix,
          idempotencyKey: 'live-loop-probe-' + suffix,
          targetProfile: buildProfile
        });

        const blocked = await claimProbe('before');

        assert.equal(
          blocked.disposition,
          'NO_CAPACITY',
          'Worker must have no free slot before recovery'
        );

        const childCode = `
          import { setTimeout as delay } from 'node:timers/promises';

          import prisma, {
            databasePool
          } from './dist/src/config/db.js';

          import {
            startBuildDispatcherLoop
          } from './dist/src/services/build/build-dispatcher.loop.js';

          const loop = startBuildDispatcherLoop({
            enableDispatchScan: false,
            enableReclaim: true,
            enableParentCancellation: false,
            enableParentLifecycle: false,
            reclaimIntervalMs: 100,
            batchLimit: 100
          });

          try {
            await delay(250);
            console.log('DAY2_DISPATCHER_LOOP_READY');

            await delay(6000);
          } finally {
            await loop.close();

            await prisma.$disconnect();

            if (!databasePool.ended) {
              await databasePool.end();
            }
          }
        `;

        let output = '';

        const child = spawn(
          process.execPath,
          ['--input-type=module', '-e', childCode],
          {
            cwd: process.cwd(),
            env: {
              ...process.env,
              DATABASE_URL:
                'postgresql://postgres:' +
                password +
                '@127.0.0.1:' +
                port +
                '/judge_day2_test',

              BUILD_DISPATCHER_ENABLED: 'true',
              BUILD_OUTBOX_PUBLISHER_ENABLED: 'false'
            },
            stdio: ['ignore', 'pipe', 'pipe']
          }
        );

        child.stdout.on('data', chunk => {
          output += chunk.toString();
        });

        child.stderr.on('data', chunk => {
          output += chunk.toString();
        });

        const childDone = new Promise(resolve => {
          child.once('error', error => {
            resolve({ error });
          });

          child.once('close', (code, signal) => {
            resolve({ code, signal });
          });
        });

        const watchdog = setTimeout(() => {
          if (child.exitCode === null) {
            child.kill('SIGKILL');
          }
        }, 15000);

        try {
          for (let i = 0; i < 100; i++) {
            if (output.includes('DAY2_DISPATCHER_LOOP_READY')) {
              break;
            }

            if (child.exitCode !== null) {
              break;
            }

            await delay(50);
          }

          assert.ok(
            output.includes('DAY2_DISPATCHER_LOOP_READY'),
            output
          );

          const beforeExpiry = await state(a);

          assert.equal(
            beforeExpiry.attempt.settlementStatus,
            'PENDING'
          );

          assert.equal(
            beforeExpiry.reservations[0].status,
            'CLAIMED'
          );

          // Controlled lease expiration in the isolated fixture.
          // Do not call reclaimExpiredBuildLeases() here.
          await expire(a);

          let recovered = false;

          for (let i = 0; i < 80; i++) {
            const current = await state(a);

            if (
              current.attempt.settlementStatus === 'SETTLED' &&
              current.reservations[0].status === 'RELEASED'
            ) {
              recovered = true;
              break;
            }

            await delay(50);
          }

          assert.ok(
            recovered,
            'Autonomous dispatcher did not recover capacity: ' + output
          );

          settled(await state(a));

          const accepted = await claimProbe('after');

          assert.equal(
            accepted.disposition,
            'CLAIMED',
            'Recovered capacity must be reusable'
          );

          const probeState = await state(b);

          assert.equal(
            probeState.reservations.length,
            1
          );

          assert.equal(
            probeState.reservations[0].status,
            'CLAIMED'
          );

          assert.equal(
            probeState.job.status,
            'RUNNING'
          );

          assert.equal(
            await client.executionReservation.count({
              where: {
                workerId,
                pool: 'BUILD',
                status: {
                  in: ['RESERVED', 'CLAIMED']
                }
              }
            }),
            activeReservations
          );

          const result = await childDone;

          assert.equal(
            result.code,
            0,
            JSON.stringify(result) + '\n' + output
          );

          t.diagnostic(output.trim());

          t.diagnostic(
            'LIVE_R1_R8_CAPACITY_RECOVERY_VERIFIED'
          );

        } finally {
          clearTimeout(watchdog);

          if (child.exitCode === null) {
            child.kill('SIGKILL');
          }

          await childDone;
        }
      }
    );

    // Explicitly not covered: valid-grant-before-expiry lock race, stale artifact
    // result commit, actual workspace cleanup, new retry scheduling and UNRESOLVED liveness.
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
