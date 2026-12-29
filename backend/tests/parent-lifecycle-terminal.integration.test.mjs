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


const image = 'sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1';
const ids = { user: randomUUID(), other: randomUUID() };
const sha = v => createHash('sha256').update(v).digest('hex');
const docker = (...args) => execFileSync('docker', ['--context', 'desktop-linux', ...args], {encoding:'utf8', timeout:60000});
const runId = process.env.ACCEPTANCE_RUN_ID;
const marker = 'day2-lifecycle-terminal';
test('Day 2 PostgreSQL Parent Lifecycle terminal acceptance', {skip: process.env.RUN_POSTGRES_INTEGRATION !== 'true', timeout:240000}, async t => {
  assert.match(runId ?? '', /^[a-f0-9]{32}$/);
  assert.equal(process.env.DOCKER_CONTEXT,'desktop-linux');
  for (const v of ['DOCKER_HOST','DOCKER_TLS_VERIFY','DOCKER_CERT_PATH','DOCKER_API_VERSION','DOCKER_CONFIG']) assert.equal(process.env[v],undefined);
  assert.equal(process.env.POSTGRES_TEST_IMAGE,image);
  assert.equal(docker('image','inspect',image,'--format','{{.Id}}').trim(),image);
  const name = 'judge-day2-lifecycle-terminal-' + runId;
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
    async function createFixture(label, timeoutSeconds=600, overrides={}) {
      const accepted=await acceptExecutionRequest({
        type:'PLAYGROUND',ownerId:ids.user,language:'cpp',
        idempotencyKey:'stop-'+label+'-'+randomUUID(),
        sourceCode:'int main(){return 0;}\n',
        ...overrides,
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



    async function awaitCancellationAcknowledgements(fixtures) {
      const executionIds = fixtures.map(x => x.executionId);
      const deadline = Date.now() + 5000;

      async function readEvents() {
        const result = await pool.query(`
          SELECT
            "executionId",
            "eventId",
            "acknowledgedAt",
            "availableAt",
            "leaseUntil",
            attempts,
            "lastError",
            clock_timestamp() AS "databaseNow",
            "availableAt" <= clock_timestamp() AS "available"
          FROM execution_outbox
          WHERE "executionId" = ANY($1::uuid[])
            AND "eventType" = 'PARENT_CANCELLATION_REQUESTED'
          ORDER BY "executionId"
        `, [executionIds]);

        return result.rows;
      }

      do {
        const outcome = await consume();

        console.log(
          'LC10_CANCELLATION_CONSUMER=' +
          JSON.stringify(outcome)
        );

        assert.deepEqual(outcome.failed, []);

        const events = await readEvents();

        console.log(
          'LC10_CANCELLATION_EVENTS=' +
          JSON.stringify(events)
        );

        assert.equal(events.length, executionIds.length);

        if (events.every(event => event.acknowledgedAt !== null)) {
          console.log('LC10_CANCELLATION_ACK_VERIFIED');
          return;
        }

        await delay(100);
      } while (Date.now() < deadline);

      assert.fail(
        'LC10_CANCELLATION_ACK_TIMEOUT: ' +
        JSON.stringify(await readEvents())
      );
    }


    const {settleAttemptFromEvidence} = await import(
      '../dist/src/persistence/execution-persistence.js'
    );

    const {reclaimExpiredBuildLeases} = await import(
      '../dist/src/services/build/build-dispatcher.service.js'
    );

    // Explicit synthetic upstream result fixture.
    // No compiler, storage service, or host runtime is launched.
    async function fixtureBuildOutcome(x, kind) {
      const before = await state(x);

      assert.equal(before.parent.status, 'BUILDING');
      assert.equal(before.attempt.launchGrantedAt, null);
      assert.equal(before.attempt.settlementStatus, 'PENDING');
      assert.equal(before.reservations.length, 0);
      assert.equal(before.grants.length, 0);
      assert.equal(before.authorizations.length, 0);

      const success = kind === 'SUCCEEDED';
      const now = new Date();

      await client.$transaction(async tx => {
        await tx.buildAttempt.update({
          where: {id: x.attemptId},
          data: {
            outcome: kind,
            completedAt: now
          }
        });

        await tx.executionArtifact.update({
          where: {id: x.artifactId},
          data: success ? {
            lifecycle: 'READY',
            sizeBytes: 1n,
            checksumSha256: Buffer.alloc(32, 0xab),
            readyAt: now,
            versionGuard: {increment: 1n}
          } : {
            lifecycle: 'FAILED',
            quarantineCause: 'COMPILE_ERROR',
            versionGuard: {increment: 1n}
          }
        });

        await tx.buildJob.update({
          where: {id: x.buildJobId},
          data: {
            status: success ? 'SUCCEEDED' : 'FAILED',
            selectedArtifactId: success ? x.artifactId : null,
            failureKind: success ? null : 'COMPILE_ERROR',
            failureCode: success ? null : 'COMPILE_ERROR',
            completedAt: now
          }
        });
      });
    }

    // Test-only no-launch evidence for an unclaimed fixture.
    // No termination or physical resource cleanup is simulated.
    async function settleUnlaunchedFixture(x) {
      const s = await state(x);

      assert.equal(s.attempt.launchGrantedAt, null);
      assert.equal(s.attempt.runtimeIdentity, null);
      assert.equal(s.reservations.length, 0);
      assert.equal(s.grants.length, 0);
      assert.equal(s.authorizations.length, 0);
      assert.equal(s.evidence.length, 0);

      const evidenceId = 'test-lifecycle-no-launch:' + x.attemptId;

      await client.$transaction(async tx => {
        await tx.runtimeSettlementEvidence.create({
          data: {
            evidenceId,
            evidenceRef: evidenceId,
            executionId: x.executionId,
            buildAttemptId: x.attemptId,
            generation: 1n,
            noLaunchVerified: true,
            resourceCleanupVerified: true,
            evidenceDigest: createHash('sha256')
              .update(evidenceId)
              .digest(),
            settlement: 'SETTLED'
          }
        });

        assert.equal(
          await settleAttemptFromEvidence(tx, {
            kind: 'BUILD',
            attemptId: x.attemptId,
            evidenceId
          }),
          true
        );
      });
    }

    await t.test('LC-01 READY build advances only to DISPATCHING', async () => {
      const x = await createFixture('lc01-success');

      await fixtureBuildOutcome(x, 'SUCCEEDED');
      await settleUnlaunchedFixture(x);

      const result = await reconcileOK();

      assert.equal(result.advancedToDispatching, 1);

      const s = await state(x);

      assert.equal(s.parent.status, 'DISPATCHING');
      assert.equal(s.parent.gateClosedAt, null);
      assert.equal(s.job.status, 'SUCCEEDED');
      assert.equal(s.job.selectedArtifactId, x.artifactId);
      assert.equal(s.artifact.lifecycle, 'READY');
      assert.equal(s.final, null);
      assert.equal(eventsOf(s, 'PARENT_FINALIZED').length, 0);

      await reconcileOK();
      assert.deepEqual(await state(x), s);

      console.log('LC01_DISPATCHING_ONLY_VERIFIED');
    });

    await t.test('LC-02 PLAYGROUND compile error waits for settlement', async () => {
      const x = await createFixture('lc02-compile-error');

      await fixtureBuildOutcome(x, 'COMPILE_ERROR');

      await reconcileOK();

      let s = await state(x);

      assert.equal(s.parent.status, 'FINALIZING');
      assert.equal(s.parent.gateClosedAt, null);
      assert.equal(s.attempt.settlementStatus, 'PENDING');
      assert.equal(s.final, null);

      console.log('LC02_UNSETTLED_FINALIZATION_BLOCKED');

      await settleUnlaunchedFixture(x);

      s = await expectFinal(x, 'COMPLETED', 'SETTLED');

      assert.equal(s.final.buildFailureKind, 'COMPILE_ERROR');
      assert.equal(s.parent.interactiveDisposition, 'NOT_STARTED');
      assert.equal(s.parent.closeCause, 'FINALIZATION');

      await reconcileOK();
      assert.deepEqual(await state(x), s);

      console.log('LC02_COMPILE_ERROR_COMPLETED_VERIFIED');
    });

    await t.test('LC-08/09 concurrent submission finalization commits official evaluation once', async () => {
      const problemId = randomUUID();

      await pool.query(`
        INSERT INTO problems (
          id,title,slug,description,difficulty,"timeLimit",
          "memoryLimit","isActive","checkerType"
        )
        VALUES (
          $1,'Lifecycle Fixture',$2,'Fixture','EASY',
          1000,256,true,'TOKENS'
        )
      `, [problemId, 'lc09-' + problemId]);

      await pool.query(`
        INSERT INTO testcases (
          id,"problemId","inputData","expectedOutput","isHidden","orderIndex"
        )
        VALUES ($1,$2,'1','1',false,0)
      `, [randomUUID(), problemId]);

      const x = await createFixture('lc09-submit-compile-error', 600, {
        type: 'PROBLEM_SUBMIT',
        problemId
      });

      await fixtureBuildOutcome(x, 'COMPILE_ERROR');

      await reconcileOK();

      assert.equal((await state(x)).parent.status, 'FINALIZING');

      assert.equal(
        await client.officialEvaluation.count({
          where: {executionId: x.executionId}
        }),
        0
      );

      await settleUnlaunchedFixture(x);

      const outcomes = await Promise.all([
        reconcile(),
        reconcile()
      ]);

      for (const r of outcomes) {
        assert.deepEqual(r.failed, []);
      }

      assert.equal(
        outcomes.reduce((sum, r) => sum + r.finalizedCompleted, 0),
        1
      );

      const s = await state(x);

      assert.equal(s.parent.status, 'COMPLETED');
      assert.equal(s.parent.interactiveDisposition, 'NOT_STARTED');
      assert.equal(s.parent.checkerDisposition, 'NOT_STARTED');
      assert.equal(s.final.runtimeSettlement, 'SETTLED');
      assert.equal(s.final.officialState, 'FINAL');
      assert.equal(s.final.officialVerdict, 'COMPILE_ERROR');
      assert.equal(s.final.submissionStatus, 'COMPILE_ERROR');

      const official = await client.officialEvaluation.findUniqueOrThrow({
        where: {executionId: x.executionId}
      });

      assert.equal(official.state, 'FINAL');
      assert.equal(official.verdict, 'COMPILE_ERROR');
      assert.equal(official.requiredCount, 1);
      assert.equal(official.adjudicatedCount, 0);
      assert.equal(s.final.officialEvaluationId, official.id);

      const projections = await client.submissionProjectionMarker.findMany({
        where: {officialEvaluationId: official.id}
      });

      assert.deepEqual(
        projections.map(p => p.projectionKind).sort(),
        ['BUSINESS_EFFECT', 'TASK_VIEW']
      );

      assert.equal(
        eventsOf(s, 'OFFICIAL_EVALUATION_COMMITTED').length, 1
      );

      assert.equal(eventsOf(s, 'PARENT_FINALIZED').length, 1);

      await reconcileOK();

      assert.deepEqual(await state(x), s);

      assert.equal(
        await client.officialEvaluation.count({
          where: {executionId: x.executionId}
        }),
        1
      );

      assert.equal(
        await client.submissionProjectionMarker.count({
          where: {officialEvaluationId: official.id}
        }),
        2
      );

      console.log('LC08_CONCURRENT_FINALIZATION_VERIFIED');
      console.log('LC09_OFFICIAL_EVALUATION_ONCE_VERIFIED');
    });

    await t.test('LC-04 elapsed deadline closes parent and finalizes EXPIRED', async () => {
      const x = await createFixture('lc04-deadline', 1);

      let elapsed = false;

      for (let i = 0; i < 100; i++) {
        const check = await pool.query(
          'SELECT "deadlineAt" <= clock_timestamp() AS elapsed ' +
          'FROM interactive_executions WHERE id=$1',
          [x.executionId]
        );

        if (check.rows[0]?.elapsed) {
          elapsed = true;
          break;
        }

        await delay(100);
      }

      assert.equal(elapsed, true);

      const first = await reconcileOK();

      assert.equal(first.closedForDeadlineOrFailure, 1);

      let s = await state(x);

      assert.equal(s.parent.status, 'STOPPING');
      assert.equal(s.parent.closeCause, 'PARENT_DEADLINE');
      assert.equal(s.final, null);

      assert.equal(
        onlyEvent(s, 'PARENT_CANCELLATION_REQUESTED').payload.closeCause,
        'PARENT_DEADLINE'
      );

      await awaitCancellationAcknowledgements([x]);

      cancelledNoGrant(await state(x), x, false);

      s = await expectFinal(x, 'EXPIRED', 'SETTLED');

      assert.equal(s.parent.closeCause, 'PARENT_DEADLINE');

      await reconcileOK();
      assert.deepEqual(await state(x), s);

      console.log('LC04_DEADLINE_EXPIRED_VERIFIED');
    });

    await t.test('LC-06 reclaim system failure finalizes SYSTEM_ERROR', async () => {
      const x = await claimed('lc06-system-failure');

      // Test-only lease expiry injection; the production reclaimer
      // must produce the actual evidence and release the reservation.
      const expired = await pool.query(
        `UPDATE build_attempts
         SET "leaseUntil"=clock_timestamp()-interval '1 second'
         WHERE id=$1`,
        [x.attemptId]
      );

      assert.equal(expired.rowCount, 1);

      const result = await reclaimExpiredBuildLeases(
        client, {limit: 100}
      );

      assert.deepEqual(result.failed, []);
      assert.equal(result.settledNoGrant, 1);
      assert.equal(result.reservationsReleased, 1);

      let s = await state(x);

      assert.equal(s.job.status, 'FAILED');
      assert.equal(s.job.failureKind, 'SYSTEM_ERROR');
      assert.equal(s.attempt.settlementStatus, 'SETTLED');
      assert.equal(s.reservations[0].status, 'RELEASED');
      assert.equal(s.evidence.length, 1);

      s = await expectFinal(x, 'SYSTEM_ERROR', 'SETTLED');

      assert.equal(s.parent.closeCause, 'SYSTEM_FAILURE');
      assert.equal(s.final.buildFailureKind, 'SYSTEM_ERROR');

      await awaitCancellationAcknowledgements([x]);

      const done = await state(x);

      await reconcileOK();
      assert.deepEqual(await state(x), done);

      console.log('LC06_SYSTEM_ERROR_FINALIZATION_VERIFIED');
    });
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
