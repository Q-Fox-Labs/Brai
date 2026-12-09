// ABOUTME: Проверяет исправленные границы COMMIT/Activity completion и управляющих событий.
// ABOUTME: Использует disposable PostgreSQL/Temporal; Telegram и рабочие сервисы не вызываются.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {Client,Connection} from '@temporalio/client';
import {Worker,NativeConnection,Runtime,DefaultLogger} from '@temporalio/worker';
import {createStore} from '../../dist/storage.js';
import {migrate} from '../../dist/migrate.js';
import {channelRequest} from '../../dist/channel-contract.js';
import {channelResult} from '../channel-fixture.mjs';
import {contactInput} from '../../dist/contact-contract.js';
import {contactResult} from '../contact-fixture.mjs';
import {fileURLToPath} from 'node:url';
import {createActivities} from '../../dist/activities.js';
import {ingest} from '../../dist/domain.js';
import {consumeOne} from '../../dist/nats.js';
import {inputHash,provenance} from '../../dist/contracts.js';
import {integrationConfig} from './fixtures.mjs';
const cfg=integrationConfig(),options={skip:!cfg,timeout:45000};
const owner=cfg?new Pool({connectionString:cfg.ownerUrl}):null,app=cfg?new Pool({connectionString:cfg.databaseUrl}):null;
const store=app?createStore(app):null;
const source='recovery',binding={ownerId:'fixture',types:['message.outgoing','event.recorded','operation.result','processing.resume'],recipients:['constructor'],read:true,resume:true},sources={[source]:binding},delivery={source,stream:'RECOVERY',sequence:1};
const configs=Object.fromEntries(['channel','contact','inbox','hermes','understand','memory','deliver'].map(k=>[k,{subject:'brai.fixture.'+k,resultSource:source}]));
const event=(type,data)=>({version:1,eventId:randomUUID(),source,type,occurredAt:new Date().toISOString(),correlationId:randomUUID(),causationId:null,data});
const identity=(p,operationId)=>({ownerId:p.ownerId,operationId,provenance:provenance(p)});
const inboxReceipt=p=>({...identity(p,p.id+'/inbox'),messageId:p.id});
const admission=(p,id)=>({...identity(p,id),accepted:true,receiptRef:'accepted/'+id});
const delivered=(p,id)=>({...identity(p,id),receiptRef:'sent/'+id,telegram:{botId:'123',chatId:'456',threadId:null,messageIds:['1']}});
const basePorts={async history(){},async prepareFiles(){return [];},async prepareContact(p){return contactInput(p);},async startWorkflow(){},async signalWorkflow(){},async publish(){},async call(kind,p,id,extra={}){return kind==='channel'?channelResult(channelRequest(p,extra.replyContext??null),extra.replyContext??null):kind==='inbox'?inboxReceipt(p):kind==='contact'?contactResult(p.contactRequest):admission(p,id);}};
async function packet({media=false}={}){
 const data={materialId:randomUUID(),revision:1,conversationId:'test',replyToMessageId:null,author:{kind:'human',id:'456'},sourceRef:{botId:'123',chatId:'456',threadId:null},text:'synthetic',attachments:[]};
 const original=event('message.incoming',data);
 if(media) {
  original.data.attachments=[{artifactId:randomUUID(),filename:'voice.ogg',mimeType:'audio/ogg'}];
  return store.register(original,binding,inputHash(original));
 }
 const parent=await store.register(original,binding,inputHash(original));
 await store.update(parent.id,v=>{v.context=channelResult(channelRequest(parent));v.inboxRef=inboxReceipt(parent);});
 const e={...event('message.outgoing',{...data,materialId:randomUUID(),replyToMessageId:parent.id,author:{kind:'agent',id:'test'}}),causationId:parent.id};
 return store.register(e,binding,inputHash(e));
}
async function wait(fn,ms=15000){const end=Date.now()+ms;while(Date.now()<end){const v=await fn();if(v)return v;await new Promise(r=>setTimeout(r,25));}throw Error('RECOVERY_TIMEOUT');}
test.before(async()=>{if(cfg){await migrate(owner,cfg.role);Runtime.install({logger:new DefaultLogger('WARN')});}});
test.after(async()=>{if(cfg)await Promise.all([app.end(),owner.end()]);});
test('allowed constructor receives publish confirmation before ingress ACK',options,async()=>{
 let published=0,ack=0,nak=0;const e=event('event.recorded',{recipient:'constructor',payload:{}});
 const msg={subject:'brai.intake.v1.ingress.'+source,data:Buffer.from(JSON.stringify(e)),info:{stream:'RECOVERY',streamSequence:1,timestampNanos:Date.now()*1000000},working(){},ack(){assert.equal(published,1);ack++;},nak(){nak++;}};
 await consumeOne(msg,store,{...basePorts,async publish(){published++;}},{sources});
 assert.deepEqual({published,ack,nak},{published:1,ack:1,nak:0});
 assert.equal((await store.find(source,e.eventId)).state,'forwarded');
});
test('control identity is atomic, immutable and shared with ordinary event IDs',options,async()=>{
 const p=await packet(),a=createActivities(store,basePorts,configs);
 await a.prepare(p.id);
 const id=await a.startJob(p.id,'deliver');
 const e=event('operation.result',{packetId:p.id,operationId:id,outcome:'unknown',result:{}});
 await Promise.all(Array.from({length:8},()=>ingest(store,basePorts,sources,e,delivery)));
 assert.equal((await store.get(p.id)).jobs[id].resultVersion,1);
 assert.equal(Number((await app.query('SELECT count(*) AS n FROM intake.intake_control_events WHERE source=$1 AND event_id=$2',[source,e.eventId])).rows[0].n),1);
 await assert.rejects(ingest(store,basePorts,sources,{...e,data:{...e.data,outcome:'succeeded',result:delivered(p,id)}},delivery),{code:'EVENT_ID_CONFLICT'});
 await ingest(store,basePorts,sources,{...e,eventId:randomUUID(),data:{...e.data,outcome:'succeeded',result:delivered(p,id)}},delivery);
 await assert.rejects(ingest(store,basePorts,sources,{...event('event.recorded',{recipient:'constructor',payload:{}}),eventId:e.eventId},delivery),{code:'EVENT_ID_CONFLICT'});
 await assert.rejects(ingest(store,basePorts,sources,{...e,eventId:p.eventId},delivery),{code:'EVENT_ID_CONFLICT'});
 await store.update(p.id,v=>{v.state='needs_attention';});
 const resume=event('processing.resume',{packetId:p.id,expectedResumeVersion:0});
 await ingest(store,basePorts,sources,resume,delivery);
 await assert.rejects(ingest(store,basePorts,sources,{...resume,data:{...resume.data,expectedResumeVersion:1}},delivery),{code:'EVENT_ID_CONFLICT'});
 assert.equal((await store.get(p.id)).resumeVersion,1);
 await assert.rejects(app.query('UPDATE intake.intake_control_events SET input_hash=$1 WHERE source=$2 AND event_id=$3',['bad',source,e.eventId]),{code:'42501'});
});
test('invalid successful results never commit control acceptance or completion',options,async()=>{
 const p=await packet(),a=createActivities(store,basePorts,configs);
 await a.prepare(p.id);await a.saveInbox(p.id);
 const deliver=await a.startJob(p.id,'deliver'),understand=await a.startJob(p.id,'understand'),memory=await a.startJob(p.id,'memory');
 const e=event('operation.result',{packetId:p.id,operationId:understand,outcome:'succeeded',result:{}});
 await assert.rejects(ingest(store,basePorts,sources,e,delivery),{code:'INVALID_JOB_RESULT'});
 assert.equal((await app.query('SELECT 1 FROM intake.intake_control_events WHERE source=$1 AND event_id=$2',[source,e.eventId])).rowCount,0);
 assert.equal((await store.get(p.id)).jobs[understand].state,'pending');
 await store.update(p.id,v=>{for(const j of Object.values(v.jobs)){j.state='succeeded';j.result={};}});
 await assert.rejects(a.complete(p.id),{message:'INCOMPLETE_PROCESS'});
 await store.update(p.id,v=>{v.jobs[deliver].result=delivered(p,deliver);v.jobs[understand].result={resultRef:'understanding/v1',provenance:provenance(p)};v.jobs[memory].result={resultRef:'memory/v1',provenance:provenance(p),understandingRef:'understanding/v1'};});
 await a.complete(p.id);assert.equal((await store.get(p.id)).state,'completed');
});
async function workflowFixture(overrides,work,{media=false,workflowType='intakeMessageV2'}={}){
 const connection=await Connection.connect({address:cfg.temporalAddress});
 let native,worker,running,p,client;
 try{
  try{await connection.workflowService.registerNamespace({namespace:'intake_test',workflowExecutionRetentionPeriod:{seconds:86400}});}catch(e){if(e.code!==6)throw e;}
  client=new Client({connection,namespace:'intake_test'});native=await NativeConnection.connect({address:cfg.temporalAddress});p=await packet({media});
  const queue=[],ports={...basePorts,async signalWorkflow(q){await client.workflow.getHandle(q.workflowId).signal('changed');},async call(kind,q,id,extra){
   if(!['hermes','understand','memory','deliver'].includes(kind))return basePorts.call(kind,q,id,extra);
   queue.push({kind,id});return admission(q,id);
  }};
  const send=async(job,outcome)=>{
   await wait(async()=>!!(await store.get(p.id)).jobs[job.id]?.receipt);
   const result=job.kind==='deliver'?delivered(p,job.id):job.kind==='hermes'?
    {...identity(p,job.id),receiptRef:'native/quiet',outputs:[],noReply:{reason:'no_reply'}}:
    {resultRef:job.kind+'/v1',provenance:provenance(p),...(job.kind==='memory'?{understandingRef:'understand/v1'}:media?{agentReady:true,version:outcome==='ready'?1:2}:{})};
   await ingest(store,ports,sources,event('operation.result',{packetId:p.id,operationId:job.id,outcome,result}),delivery);
  };
  const resume=version=>ingest(store,ports,sources,event('processing.resume',{packetId:p.id,expectedResumeVersion:version}),delivery);
  const activities=createActivities(store,ports,configs),f={p,activities,queue,send,resume,client,job:(kind,attempt)=>wait(()=>queue.find(j=>j.kind===kind&&(attempt===undefined||j.id.endsWith('/'+attempt))))};
  const taskQueue='intake-recovery-'+randomUUID();
  worker=await Worker.create({connection:native,namespace:'intake_test',taskQueue,workflowsPath:new URL('../../dist/workflows.js',import.meta.url).pathname,activities:{...activities,...overrides(f)},maxConcurrentActivityTaskExecutions:4,maxConcurrentWorkflowTaskExecutions:8,maxCachedWorkflows:32,shutdownGraceTime:'1 second'});
  running=worker.run();await client.workflow.start(workflowType,{workflowId:p.workflowId,taskQueue,args:[p.id]});await work(f);
 }finally{
  if(p&&client)try{const h=client.workflow.getHandle(p.workflowId);if((await h.describe()).status.name==='RUNNING')await h.terminate('recovery test cleanup');}catch{}
  if(worker){worker.shutdown();await running.catch(()=>{});}
  if(native)await native.close();await connection.close();
 }
}
test('Temporal retry after retryJob COMMIT uses exactly the next business attempt',options,async()=>{
 let calls=0;
 await workflowFixture(f=>({async retryJob(...args){await f.activities.retryJob(...args);if(++calls===1)throw Error('INJECTED_COMPLETION_LOST_AFTER_COMMIT');}}),async f=>{
  await f.send(await f.job('deliver',0),'failed');await f.send(await f.job('understand',0),'succeeded');await f.send(await f.job('memory',0),'succeeded');
  await wait(async()=>(await store.get(f.p.id)).state==='needs_attention');await f.resume(0);
  const retry=await f.job('deliver',1);assert.equal(calls,2);
  await f.send(retry,'succeeded');await f.client.workflow.getHandle(f.p.workflowId).result();
  const p=await store.get(f.p.id);assert.equal(p.state,'completed');assert.equal(p.attempts.deliver,1);
  assert.deepEqual(Object.values(p.jobs).filter(j=>j.kind==='deliver').map(j=>j.attempt).sort(),[0,1]);
 });
});
test('resume accepted after attention COMMIT survives lost Activity completion',options,async()=>{
 let calls=0;
 await workflowFixture(f=>({async attention(...args){const version=await f.activities.attention(...args);if(++calls===1){await f.resume(0);throw Error('INJECTED_ATTENTION_COMPLETION_LOST_AFTER_COMMIT');}return version;}}),async f=>{
  await f.send(await f.job('deliver',0),'failed');await f.send(await f.job('understand',0),'succeeded');await f.send(await f.job('memory',0),'succeeded');
  const retry=await f.job('deliver',1);assert.equal(calls,2);await f.send(retry,'succeeded');
  await f.client.workflow.getHandle(f.p.workflowId).result();
  const p=await store.get(f.p.id);assert.equal(p.state,'completed');assert.equal(p.resumeVersion,1);assert.deepEqual(p.attention,{});
 });
});

test('media waits for durable readiness, Hermes starts before final understanding, and memory waits',options,async()=>{
 await workflowFixture(()=>({}),async f=>{
  const understand=await f.job('understand',0);
  assert.equal(f.queue.some(j=>j.kind==='hermes'||j.kind==='memory'),false);
  await f.send(understand,'ready');
  const hermes=await f.job('hermes',0);
  assert.equal(f.queue.some(j=>j.kind==='memory'),false);
  await f.send(hermes,'succeeded');
  await f.send(understand,'succeeded');
  await f.send(await f.job('memory',0),'succeeded');
  await f.client.workflow.getHandle(f.p.workflowId).result();
  const p=await store.get(f.p.id);
  assert.equal(p.state,'completed');
  assert.equal(p.agentInput.resultRef,'understand/v1');
  assert.equal(p.agentInput.version,1);
 },{media:true});
});

test('intakeMessageV1 keeps its native activity sequence and replays its history',options,async()=>{
 await workflowFixture(()=>({}),async f=>{
  await f.send(await f.job('hermes',0),'succeeded');
  await f.send(await f.job('understand',0),'succeeded');
  await f.send(await f.job('memory',0),'succeeded');
  const handle=f.client.workflow.getHandle(f.p.workflowId);
  await handle.result();
  const history=await handle.fetchHistory();
  const actions=history.events.flatMap(e=>e.activityTaskScheduledEventAttributes?.activityType?.name??[]);
  assert.deepEqual(actions.slice(0,5),['audit','prepare','saveInbox','startJob','startJob']);
  assert.equal(actions.some(name=>['agentInputReady','needsAgentRepresentation'].includes(name)),false);
  await Worker.runReplayHistory({workflowsPath:fileURLToPath(new URL('../../dist/workflows.js',import.meta.url))},history,f.p.workflowId);
 },{media:true,workflowType:'intakeMessageV1'});
});
