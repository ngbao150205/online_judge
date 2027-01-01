// D2-2B PostgreSQL Stop/Cancellation acceptance, source baseline 9485f57.
// Independent disposable PostgreSQL; production acceptance, mTLS claim, Stop, consumer, lifecycle.
// No live lab database or queue is used. Test-only fault and exhausted-work fixtures are labelled.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, X509Certificate, randomBytes } from 'node:crypto';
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
import { buildSlotsReleasedTotal } from '../dist/src/monitoring/metrics.js';


const image = 'sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1';
const ids = { user: randomUUID(), other: randomUUID() };
const sha = v => createHash('sha256').update(v).digest('hex');
const docker = (...args) => execFileSync('docker', ['--context', 'desktop-linux', ...args], {encoding:'utf8', timeout:60000});
const runId = process.env.ACCEPTANCE_RUN_ID;
const marker = 'day2-cancellation';
async function releasedMetric(reason = 'parent_cancel') {
  const data = await buildSlotsReleasedTotal.get();
  return data.values.find(v => v.labels.reason === reason)?.value ?? 0;
}
test('Day 2 PostgreSQL Stop/Cancellation acceptance', {skip: process.env.RUN_POSTGRES_INTEGRATION !== 'true', timeout:240000}, async t => {
  assert.match(runId ?? '', /^[a-f0-9]{32}$/);
  assert.equal(process.env.DOCKER_CONTEXT,'desktop-linux');
  for (const v of ['DOCKER_HOST','DOCKER_TLS_VERIFY','DOCKER_CERT_PATH','DOCKER_API_VERSION','DOCKER_CONFIG']) assert.equal(process.env[v],undefined);
  assert.equal(process.env.POSTGRES_TEST_IMAGE,image);
  assert.equal(docker('image','inspect',image,'--format','{{.Id}}').trim(),image);
  const name = 'judge-day2-cancellation-' + runId;
  const password = randomBytes(24).toString('hex');
  let containerId, pool, client, certDir, grpcServer, grpcClient, stream, defaultDb, defaultPool;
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
    const connectionString=`postgresql://postgres:${password}@127.0.0.1:${port}/judge_day2_test`;
    pool=new pg.Pool({connectionString,max:12});
    process.env.DATABASE_URL=connectionString;
    // Never start server.ts or a queue publisher. All service dependencies receive this client.
    process.env.BUILD_DISPATCHER_ENABLED='false';
    process.env.BUILD_OUTBOX_PUBLISHER_ENABLED='false';
    const root=new URL('../prisma/migrations/',import.meta.url);
    for(const dir of (await readdir(root,{withFileTypes:true})).filter(d=>d.isDirectory()).map(d=>d.name).sort()){
      const sql=await readFile(new URL(dir+'/migration.sql',root),'utf8');
      execFileSync('docker',['--context','desktop-linux','exec','-i',containerId,'psql','-U','postgres','-d','judge_day2_test','-v','ON_ERROR_STOP=1'],{input:sql,encoding:'utf8',timeout:60000});
    }
    await pool.query('INSERT INTO users (id,name,email,pwd,role,"createdAt") VALUES ($1,$2,$3,$4,\'STUDENT\',now())',[ids.user,'Fixture User','day2@example.test','hash']);
    await pool.query(`INSERT INTO users (id,name,email,pwd,role,"createdAt") VALUES ($1,'Other fixture','day2-other@example.test','hash','STUDENT',now())`,[ids.other]);
    client=new PrismaClient({adapter:new PrismaPg(pool),transactionOptions:{maxWait:5000,timeout:30000}});
    await client.$connect();
    ({default: defaultDb, databasePool: defaultPool}=await import('../dist/src/config/db.js'));
    const {workerGatewayHandlers}=await import('../dist/src/grpc/worker-server.js');
    const {activateHostAgent, authorizeWorkspace, registerHostAgent}=await import('../dist/src/services/host-agent/registration.service.js');
    const {issueHostLaunchGrant, consumeHostLaunchGrant}=await import('../dist/src/services/host-agent/launch-grant.service.js');
    const {acceptExecutionRequest}=await import('../dist/src/services/execution/acceptance.service.js');
    const {stopExecutionService}=await import('../dist/src/services/execution/stop.service.js');
    const {consumeParentCancellationEvents}=await import('../dist/src/services/build/parent-cancellation-consumer.service.js');
    const {reconcileParentLifecycles}=await import('../dist/src/services/build/parent-lifecycle.service.js');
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
    async function createFixture(label, timeoutSeconds=600) {
      const accepted=await acceptExecutionRequest({
        type:'PLAYGROUND',ownerId:ids.user,language:'cpp',
        idempotencyKey:'stop-'+label+'-'+randomUUID(),
        sourceCode:'int main(){return 0;}\n',
      },{client,settings:{
        canonicalEnabled:true,maxSnapshotBytes:1048576,userWorkLimit:1000,
        globalWorkLimit:1000,outputLimitBytes:65536,policyVersion:'stop-integration-v1',
        submissionTimeoutSeconds:timeoutSeconds,buildMaxAttempts:1,
        targetPlatform:'linux/amd64',cppImageDigest:'sha256:'+'a'.repeat(64),
      }});
      assert.equal(accepted.status,'BUILDING');
      const job=await client.buildJob.findUniqueOrThrow({where:{executionId:accepted.executionId}});
      assert.equal(job.status,'QUEUED');
      assert.equal(job.currentGeneration,1n);
      const attempt=await client.buildAttempt.findUniqueOrThrow({where:{id:job.currentAttemptId}});
      const artifact=await client.executionArtifact.findUniqueOrThrow({where:{buildAttemptId:attempt.id}});
      const buildEventId='build-request:'+attempt.id+':1';
      const event=await client.executionOutbox.findUniqueOrThrow({where:{eventId:buildEventId}});
      assert.equal(event.eventType,'BuildRequested');
      assert.equal(event.deliveredAt,null);
      return {executionId:accepted.executionId,buildJobId:job.id,attemptId:attempt.id,
        artifactId:artifact.id,buildEventId,deadlineAt:job.deadlineAt,
        cancellationId:'stop:'+label+':'+randomUUID()};
    }
    const claim=(x,label)=>unary('claimBuildAttempt',{
      connection,attempt:{executionId:x.executionId,buildJobId:x.buildJobId,
        attemptId:x.attemptId,fencingGeneration:'1'},
      requestId:label+'-claim',idempotencyKey:x.buildEventId,targetProfile:buildProfile,
    });
    async function claimed(label){
      const x=await createFixture(label);
      const c=await claim(x,label);
      assert.equal(c.disposition,'CLAIMED');
      return {...x,claim:c,common:{agentInstanceId,hostBootId,fencingEpoch:'1',
        executionId:x.executionId,buildJobId:x.buildJobId,buildAttemptId:x.attemptId,
        generation:'1',workerId,workerBootId,leaseId:c.leaseId,leaseToken:c.leaseToken}};
    }
    async function authorized(x){
      const auth=await authorizeWorkspace(principal,{...x.common,requestId:'auth-'+x.attemptId,
        resourcePolicyId:'build-policy-v1',policyDigest:policy.toString('hex')},hostSettings);
      assert.equal(auth.decision,'AUTHORIZED');return auth;
    }
    const issued=(x,auth)=>issueHostLaunchGrant(principal,{...x.common,
      requestId:'issue-'+x.attemptId,workspaceAuthorizationId:auth.authorizationId},grantSettings);
    const stop=(x,overrides={})=>stopExecutionService({
      userId:ids.user,executionId:x.executionId,cancellationId:x.cancellationId,...overrides
    },client);
    const consume=()=>consumeParentCancellationEvents(client,{batchSize:100,maxBackoffSeconds:1});
    const reconcile=()=>reconcileParentLifecycles(client,{limit:100});
    async function consumeOK(){
      const r=await consume();assert.deepEqual(r.failed,[]);return r;
    }
    async function reconcileOK(){
      const r=await reconcile();assert.deepEqual(r.failed,[]);return r;
    }
    async function state(x){
      const [parent,job,attempt,artifact,reservations,evidence,grants,commands,authorizations,events,final]=await Promise.all([
        client.interactiveExecution.findUniqueOrThrow({where:{id:x.executionId}}),
        client.buildJob.findUniqueOrThrow({where:{id:x.buildJobId}}),
        client.buildAttempt.findUniqueOrThrow({where:{id:x.attemptId}}),
        client.executionArtifact.findUniqueOrThrow({where:{id:x.artifactId}}),
        client.executionReservation.findMany({where:{buildAttemptId:x.attemptId},orderBy:{id:'asc'}}),
        client.runtimeSettlementEvidence.findMany({where:{buildAttemptId:x.attemptId},orderBy:{id:'asc'}}),
        client.hostLaunchGrant.findMany({where:{buildAttemptId:x.attemptId},orderBy:{id:'asc'}}),
        client.hostAgentCommand.findMany({where:{buildAttemptId:x.attemptId},orderBy:{commandId:'asc'}}),
        client.hostWorkspaceAuthorization.findMany({where:{buildAttemptId:x.attemptId},orderBy:{id:'asc'}}),
        client.executionOutbox.findMany({where:{executionId:x.executionId},orderBy:{eventId:'asc'}}),
        client.executionFinalResult.findUnique({where:{executionId:x.executionId}}),
      ]);
      return {parent,job,attempt,artifact,reservations,evidence,grants,commands,authorizations,events,final};
    }
    const eventsOf=(s,type)=>s.events.filter(e=>e.eventType===type);
    function onlyEvent(s,type){
      const es=eventsOf(s,type);assert.equal(es.length,1,type);return es[0];
    }
    function closed(s,x,cause='USER_STOP'){
      assert.equal(s.parent.status,'STOPPING');assert.ok(s.parent.gateClosedAt);
      assert.equal(s.parent.closeCause,cause);assert.equal(s.parent.cancellationId,x.cancellationId);
      assert.equal(s.parent.cancelGeneration,1n);assert.equal(s.final,null);
      const event=onlyEvent(s,'PARENT_CANCELLATION_REQUESTED');
      assert.equal(event.eventId,'parent-cancel:'+x.executionId+':'+x.cancellationId);
      assert.equal(event.executionId,x.executionId);assert.equal(event.aggregateId,x.executionId);
      assert.equal(event.eventVersion,1);
      assert.deepEqual(event.payload,{cancellationId:x.cancellationId,closeCause:cause,cancelGeneration:'1'});
      return event;
    }
    function cancelledNoGrant(s,x,hadClaim){
      assert.equal(s.attempt.settlementStatus,'SETTLED');
      assert.equal(s.attempt.outcome,'CANCELLED');assert.ok(s.attempt.terminationVerifiedAt);
      assert.ok(s.attempt.completedAt);
      assert.equal(Boolean(s.attempt.fencedAt),hadClaim);
      assert.equal(s.job.status,'CANCELLED');assert.ok(s.job.completedAt);
      assert.equal(s.job.selectedArtifactId,null);assert.equal(s.artifact.lifecycle,'FAILED');
      assert.equal(s.artifact.quarantineCause,s.parent.closeCause);
      assert.equal(s.grants.length,0);assert.equal(s.commands.length,0);
      assert.equal(s.authorizations.length,0);
      assert.equal(s.reservations.length,hadClaim?1:0);
      assert.equal(s.evidence.length,1);
      const e=s.evidence[0];
      assert.equal(e.evidenceId,'parent-cancel-no-grant:'+x.attemptId+':g1');
      assert.equal(e.evidenceRef,'cancel:no-grant:'+x.attemptId+':g1');
      assert.equal(e.generation,1n);assert.equal(e.executionId,x.executionId);
      assert.equal(e.buildAttemptId,x.attemptId);assert.equal(e.runtimeIdentity,s.attempt.runtimeIdentity);
      assert.equal(e.settlement,'SETTLED');assert.equal(e.noLaunchVerified,!hadClaim);
      assert.equal(e.fencingVerified,hadClaim);assert.equal(e.terminationVerified,hadClaim);
      assert.equal(e.resourceCleanupVerified,true);
      if(hadClaim){
        const r=s.reservations[0];
        assert.equal(r.status,'RELEASED');assert.equal(r.generation,1n);
        assert.ok(r.releasedAt);assert.equal(r.evidenceRef,e.evidenceRef);
      }
      const build=onlyEvent(s,'BuildRequested');
      assert.ok(build.cancelledAt);assert.equal(build.deliveredAt,null);
      assert.equal(build.lastError,'PARENT_GATE_CLOSED');
      const cancel=onlyEvent(s,'PARENT_CANCELLATION_REQUESTED');
      assert.ok(cancel.acknowledgedAt);assert.ok(cancel.deliveredAt);
      assert.equal(cancel.leaseToken,null);assert.equal(cancel.leaseUntil,null);
    }
    async function expectFinal(x,terminal,settlement){
      await reconcileOK();
      const s=await state(x);
      assert.equal(s.parent.status,terminal);assert.ok(s.parent.completedAt);
      assert.ok(s.final);assert.equal(s.final.parentStatus,terminal);
      assert.equal(s.final.runtimeSettlement,settlement);
      assert.equal(s.final.buildStatus,s.job.status);
      assert.equal(s.final.officialState,null);assert.equal(s.final.officialVerdict,null);
      const event=onlyEvent(s,'PARENT_FINALIZED');
      assert.equal(event.payload.terminalStatus,terminal);
      assert.equal(event.payload.executionId,x.executionId);
      return s;
    }
    async function cancelClean(x,hadClaim=false){
      await stop(x);await consumeOK();
      cancelledNoGrant(await state(x),x,hadClaim);
      return expectFinal(x,'CANCELLED','SETTLED');
    }

    await t.test('STOP-01 owner scope rejects foreign user and leaves state untouched',async()=>{
      const x=await createFixture('foreign-owner');const before=await state(x);
      await assert.rejects(stop(x,{userId:ids.other}),
        e=>e.statusCode===404&&e.code==='EXECUTION_NOT_FOUND');
      assert.deepEqual(await state(x),before);
      await cancelClean(x);
    });
    await t.test('STOP-02 owner closes gate and persists cancellation intent atomically',async()=>{
      const x=await createFixture('owner-stop');
      const r=await stop(x);
      assert.equal(r.closed,true);assert.equal(r.replayed,false);assert.equal(r.status,'STOPPING');
      assert.equal(r.cancelGeneration,'1');assert.equal(r.closeCause,'USER_STOP');
      const s=await state(x);const event=closed(s,x);
      assert.equal(event.acknowledgedAt,null);assert.equal(s.job.status,'QUEUED');
      assert.equal(s.attempt.settlementStatus,'PENDING');
      await consumeOK();cancelledNoGrant(await state(x),x,false);
      await expectFinal(x,'CANCELLED','SETTLED');
    });
    await t.test('STOP-03 simultaneous same-ID Stop, replay, and conflicting ID',async()=>{
      const x=await createFixture('stop-replay');
      const results=await Promise.all([stop(x),stop(x)]);
      assert.equal(results.filter(r=>r.closed).length,1);
      assert.equal(results.filter(r=>r.replayed).length,1);
      const before=await state(x);closed(before,x);
      const replay=await stop(x);assert.equal(replay.replayed,true);
      assert.equal(replay.gateClosedAt,before.parent.gateClosedAt.toISOString());
      await assert.rejects(stop(x,{cancellationId:'other-'+randomUUID()}),
        e=>e.statusCode===409&&e.code==='EXECUTION_GATE_ALREADY_CLOSED');
      assert.deepEqual(await state(x),before);
      await consumeOK();await expectFinal(x,'CANCELLED','SETTLED');
      const done=await state(x);
      assert.equal((await stop(x)).replayed,true);
      assert.deepEqual(await state(x),done);
    });
    await t.test('STOP-04 queued unclaimed attempt blocks fresh claim and settles without reservation',async()=>{
      const metricBefore=await releasedMetric();
      const x=await createFixture('before-claim');await stop(x);
      const response=await claim(x,'before-claim');
      assert.equal(response.disposition,'GATE_CLOSED');assert.equal(response.safeErrorCode,'PARENT_GATE_CLOSED');
      assert.equal(response.leaseToken,'');
      await consumeOK();
      const s=await state(x);cancelledNoGrant(s,x,false);
      assert.equal(s.attempt.launchGrantedAt,null);assert.equal(s.attempt.leaseUntil,null);
      await expectFinal(x,'CANCELLED','SETTLED');
      assert.equal(await releasedMetric(),metricBefore,'pre-claim cancellation does not claim a capacity release');
    });
    await t.test('STOP-05 claimed no-grant attempt settles and releases exact reservation',async()=>{
      const metricBefore=await releasedMetric();
      const x=await claimed('claimed-no-grant');
      const before=await state(x);assert.equal(before.reservations[0].status,'CLAIMED');
      assert.ok(before.attempt.launchGrantedAt);
      await stop(x);await consumeOK();
      let s=await state(x);cancelledNoGrant(s,x,true);
      assert.equal(s.reservations[0].id,before.reservations[0].id);
      await expectFinal(x,'CANCELLED','SETTLED');
      s=await state(x);
      const replay=await claim(x,'claimed-no-grant-replay');
      assert.equal(replay.disposition,'GATE_CLOSED');assert.equal(replay.leaseToken,'');
      assert.deepEqual(await state(x),s);
      assert.equal(await releasedMetric()-metricBefore,1,'claimed cancellation records one committed parent_cancel release');
    });
    for(const wasConsumed of [false,true]){
      await t.test(wasConsumed?'STOP-06B consumed grant retains resources and creates CANCEL_BUILD once':
        'STOP-06A issued grant retains resources and creates CANCEL_BUILD once',async()=>{
        const x=await claimed(wasConsumed?'consumed-grant':'issued-grant');
        const auth=await authorized(x);const grant=await issued(x,auth);
        if(wasConsumed)await consumeHostLaunchGrant(principal,grant.grantId,{
          requestId:'consume-'+x.attemptId,agentInstanceId,hostBootId,fencingEpoch:'1',
          workspaceAuthorizationId:auth.authorizationId,executionId:x.executionId,
          buildJobId:x.buildJobId,buildAttemptId:x.attemptId,generation:'1',
          workspaceId:auth.workspaceId,permitDigestHex:grant.permit.digestHex},grantSettings);
        const initial=await state(x);
        assert.equal(initial.grants[0].status,wasConsumed?'CONSUMED':'ISSUED');
        await stop(x);
        let s=await state(x);closed(s,x);
        // closeParentGate itself creates the command in the same transaction.
        assert.equal(s.grants[0].status,'CANCEL_REQUESTED');
        assert.equal(s.commands.length,1);
        const command=s.commands[0];
        assert.equal(command.grantId,grant.grantId);assert.equal(command.generation,1n);
        assert.equal(command.commandType,'CANCEL_BUILD');assert.equal(command.status,'AVAILABLE');
        assert.equal(command.cancellationReason,'USER_STOP');
        assert.equal(command.cancellationId,x.cancellationId+':'+grant.grantId);
        await consumeOK();await reconcileOK();
        s=await state(x);
        assert.equal(s.parent.status,'STOPPING');assert.equal(s.final,null);
        assert.equal(s.grants[0].status,'CANCEL_REQUESTED');
        assert.deepEqual(s.commands,[command]);assert.equal(s.reservations[0].status,'CLAIMED');
        assert.equal(s.attempt.settlementStatus,'PENDING');assert.equal(s.evidence.length,0);
        assert.ok(onlyEvent(s,'PARENT_CANCELLATION_REQUESTED').acknowledgedAt);
        await stop(x);await consumeOK();await reconcileOK();
        assert.deepEqual(await state(x),s);
        // No fabricated host settlement: physical cancellation is a separate live scenario.
      });
    }
    await t.test('STOP-07 authorization without grant fails closed and retains reservation',async()=>{
      const metricBefore=await releasedMetric();
      const x=await claimed('authorized-no-grant');await authorized(x);
      await stop(x);const r=await consumeOK();assert.equal(r.unresolved,1);
      const s=await state(x);
      assert.equal(s.attempt.settlementStatus,'UNRESOLVED');assert.ok(s.attempt.fencedAt);
      assert.equal(s.reservations[0].status,'CLAIMED');assert.equal(s.reservations[0].releasedAt,null);
      assert.equal(s.authorizations.length,1);assert.equal(s.authorizations[0].decision,'AUTHORIZED');
      assert.equal(s.grants.length,0);assert.equal(s.commands.length,0);assert.equal(s.evidence.length,0);
      assert.ok(onlyEvent(s,'PARENT_CANCELLATION_REQUESTED').acknowledgedAt);
      await reconcileOK();
      const observed=await state(x);
      assert.equal(observed.job.status,'RUNNING');
      assert.equal(observed.parent.status,'STOPPING');assert.equal(observed.final,null);
      assert.equal(observed.reservations[0].status,'CLAIMED');
      assert.equal(await releasedMetric(),metricBefore,'unresolved cancellation does not record release');
    });
    await t.test('STOP-08 simultaneous Stop and mTLS Claim serialize without leaking a slot',async()=>{
      const metricBefore=await releasedMetric();
      const x=await createFixture('stop-claim-race');
      const [s,c]=await Promise.all([stop(x),claim(x,'stop-claim-race')]);
      assert.equal(s.closed,true);
      assert.ok(['CLAIMED','GATE_CLOSED'].includes(c.disposition),JSON.stringify(c));
      const hadClaim=c.disposition==='CLAIMED';
      await consumeOK();cancelledNoGrant(await state(x),x,hadClaim);
      await expectFinal(x,'CANCELLED','SETTLED');
      const again=await claim(x,'after-race');assert.equal(again.disposition,'GATE_CLOSED');
      assert.equal(again.leaseToken,'');
      assert.equal(await releasedMetric()-metricBefore,hadClaim?1:0,'release metric follows the committed claim winner');
      t.diagnostic('STOP_CLAIM_RACE_WINNER='+ (hadClaim?'CLAIM':'STOP'));
    });
    await t.test('STOP-09 two consumers and duplicate cancellation event release exactly once',async()=>{
      const metricBefore=await releasedMetric();
      const x=await claimed('consumer-replay');await stop(x);
      const results=await Promise.all([consume(),consume()]);
      for(const r of results)assert.deepEqual(r.failed,[]);
      assert.equal(results.reduce((n,r)=>n+r.acknowledged,0),1);
      assert.equal(results.reduce((n,r)=>n+r.reservationsReleased,0),1);
      assert.equal(results.reduce((n,r)=>n+r.settledNoGrant,0),1);
      let s=await state(x);cancelledNoGrant(s,x,true);
      const original=onlyEvent(s,'PARENT_CANCELLATION_REQUESTED');
      // Test-only duplicate delivery with a distinct transport event ID; original stays ACKed.
      const duplicate=await client.executionOutbox.create({data:{
        eventId:'test-duplicate:'+randomUUID(),eventType:original.eventType,eventVersion:1,
        executionId:x.executionId,aggregateId:x.executionId,payload:original.payload,
      }});
      const r=await consumeOK();
      assert.equal(r.acknowledged,1);assert.equal(r.reservationsReleased,0);assert.equal(r.settledNoGrant,0);
      const after=await state(x);
      for(const key of ['parent','job','attempt','artifact','reservations','evidence','grants','commands','authorizations','final']){
        assert.deepEqual(after[key],s[key],key);
      }
      assert.ok(after.events.find(e=>e.id===duplicate.id).acknowledgedAt);
      assert.equal(eventsOf(after,'PARENT_CANCELLATION_REQUESTED').length,2);
      await expectFinal(x,'CANCELLED','SETTLED');
      assert.equal(await releasedMetric()-metricBefore,1,'concurrent consumer and duplicate event record one committed release');
    });
    await t.test('STOP-10 parent finalization waits for real cancellation settlement, then commits once',async()=>{
      const x=await claimed('finalize-once');await stop(x);
      await reconcileOK();
      let s=await state(x);assert.equal(s.parent.status,'STOPPING');assert.equal(s.final,null);
      assert.equal(s.reservations[0].status,'CLAIMED');
      await consumeOK();s=await expectFinal(x,'CANCELLED','SETTLED');
      assert.equal(s.parent.interactiveDisposition,'CANCELLED');
      assert.ok(s.final.runtimeSettlementAt);
      await consumeOK();await reconcileOK();
      assert.deepEqual(await state(x),s);
    });
    await t.test('STOP-11 recovery-exhausted logical work fixture finalizes INTERRUPTED, retains unresolved reservation',async()=>{
      const x=await claimed('exhausted-work');await authorized(x);await stop(x);await consumeOK();
      const pending=await state(x);
      assert.equal(pending.attempt.settlementStatus,'UNRESOLVED');
      assert.equal(pending.reservations[0].status,'CLAIMED');
      // Test-only logical closure fixture, NOT a production recovery operation.
      // No settlement evidence is invented and the reservation remains CLAIMED.
      await client.$transaction(async tx=>{
        await tx.buildJob.update({where:{id:x.buildJobId},data:{
          status:'FAILED',failureKind:'SYSTEM_ERROR',failureCode:'TEST_RECOVERY_EXHAUSTED',completedAt:new Date()}});
        await tx.executionArtifact.update({where:{id:x.artifactId},data:{
          lifecycle:'FAILED',quarantineCause:'TEST_RECOVERY_EXHAUSTED'}});
      });
      const s=await expectFinal(x,'INTERRUPTED','UNRESOLVED');
      assert.equal(s.final.runtimeSettlementAt,null);
      assert.equal(s.reservations[0].status,'CLAIMED');assert.equal(s.reservations[0].releasedAt,null);
      assert.equal(s.evidence.length,0);assert.equal(s.grants.length,0);
    });
    await t.test('STOP-12A injected cancellation outbox insertion failure rolls back parent gate',async()=>{
      const x=await createFixture('outbox-rollback');const before=await state(x);
      await pool.query(`CREATE FUNCTION day2_stop_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW."executionId"='${x.executionId}'::uuid AND NEW."eventType"='PARENT_CANCELLATION_REQUESTED'
        THEN RAISE EXCEPTION 'DAY2_STOP_FORCED_OUTBOX_FAILURE'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER day2_stop_fail_outbox BEFORE INSERT ON execution_outbox
      FOR EACH ROW EXECUTE FUNCTION day2_stop_fail_outbox();`);
      try{
        await assert.rejects(stop(x),/DAY2_STOP_FORCED_OUTBOX_FAILURE/);
        assert.deepEqual(await state(x),before);
      }finally{
        await pool.query('DROP TRIGGER day2_stop_fail_outbox ON execution_outbox; DROP FUNCTION day2_stop_fail_outbox();');
      }
      await cancelClean(x);
    });
    await t.test('STOP-12B injected release failure rolls back consumer business transaction and retries',async()=>{
      const x=await claimed('release-rollback');await stop(x);const before=await state(x);
      await pool.query(`CREATE FUNCTION day2_stop_fail_release() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW."buildAttemptId"='${x.attemptId}'::uuid AND NEW.status='RELEASED'
        THEN RAISE EXCEPTION 'DAY2_STOP_FORCED_RELEASE_FAILURE'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER day2_stop_fail_release BEFORE UPDATE ON execution_reservations
      FOR EACH ROW EXECUTE FUNCTION day2_stop_fail_release();`);
      try{
        const r=await consume();
        assert.equal(r.failed.length,1);assert.equal(r.failed[0].eventId,onlyEvent(before,'PARENT_CANCELLATION_REQUESTED').eventId);
        assert.equal(r.acknowledged,0);assert.equal(r.reservationsReleased,0);
        const s=await state(x);
        for(const key of ['parent','job','attempt','artifact','reservations','evidence','grants','commands','authorizations','final']){
          assert.deepEqual(s[key],before[key],key);
        }
        assert.deepEqual(onlyEvent(s,'BuildRequested'),onlyEvent(before,'BuildRequested'));
        const event=onlyEvent(s,'PARENT_CANCELLATION_REQUESTED');
        assert.equal(event.acknowledgedAt,null);assert.equal(event.leaseToken,null);
        assert.equal(event.attempts,1);assert.ok(event.lastError);
      }finally{
        await pool.query('DROP TRIGGER day2_stop_fail_release ON execution_reservations; DROP FUNCTION day2_stop_fail_release();');
      }
      // Real retry backoff in disposable database, no manual mutation of outbox.
      await delay(1250);await consumeOK();
      const s=await state(x);cancelledNoGrant(s,x,true);
      assert.equal(onlyEvent(s,'PARENT_CANCELLATION_REQUESTED').attempts,2);
      await expectFinal(x,'CANCELLED','SETTLED');
    });
    // Host command delivery and actual physical settlement, HTTP routing/auth middleware,
    // actual autonomous loop, and unresolved recovery liveness are intentionally out of scope.
  } finally {
    stream?.cancel();grpcClient?.close();grpcServer?.forceShutdown();
    if(certDir)await rm(certDir,{recursive:true,force:true});
    await defaultDb?.$disconnect().catch(()=>{});
    await defaultPool?.end().catch(()=>{});
    await client?.$disconnect().catch(()=>{});
    await pool?.end().catch(()=>{});
    if(containerId){
      const actual=docker('inspect','--format','{{.Id}}|{{.Name}}|{{.Image}}|{{index .Config.Labels "judge.acceptance"}}|{{index .Config.Labels "judge.acceptance.run"}}',containerId).trim();
      assert.equal(actual,[containerId,'/'+name,image,marker,runId].join('|'),'refuse cleanup of any other container');
      docker('rm','-f',containerId);
    }
  }
});
