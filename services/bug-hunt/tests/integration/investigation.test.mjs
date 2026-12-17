// ABOUTME: Проверяет настоящую запись расследования и повторное чтение из восстановленной БД.
// ABOUTME: Работает только с выделенным локальным PostgreSQL и синтетическими данными.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash,createHmac} from 'node:crypto';
import {Pool} from 'pg';
import {migrate} from '../../dist/migrate.js';
import {createStore} from '../../dist/storage.js';
import {canonical,RequestContentConflict} from '../../dist/contracts.js';
import {validateOperator} from '../../dist/operator.js';
import {runBatch,snapshotQueue} from '../../dist/investigation-batch.js';
import {telegramRevision,delayedSnapshot} from '../../dist/telegram-input-probe.js';
import {applyCurrentCheck,reviewEvidence} from '../../dist/apply-current-check.js';
import {platformRevision} from '../../dist/hermes-platform-probe.js';
import {requestWitnessSource} from '../../dist/investigation-contract.js';

const fixture = process.env.BUG_HUNT_DIAGNOSTIC_PG_PORT;
const source = process.env.BUG_HUNT_DIAGNOSTIC_RESTORE !== '1';
const installationId = 'diagnostic-fixture';
const principal = {ownerId:'one',actorId:'codex:fixture-one',source:'codex',reviewer:false};
const other = {...principal,ownerId:'two',actorId:'codex:fixture-two'};
const noEvidence = async()=>{};
const service = {ownerId:'',actorId:'service:bug-hunt-investigator',source:'codex',reviewer:false,installationInvestigator:true};

test('diagnostic result, exact reuse, isolation, replay and restore', {skip:!fixture}, async()=>{
 assert.match(fixture,/^[0-9]+$/);
 const port = Number(fixture);
 assert.ok(port > 0 && port < 65536);
 const database = source ? 'brai_bug_hunt_test' : 'brai_bug_hunt_restore';
 const owner = new Pool({host:'127.0.0.1',port,database,user:'bug_hunt_owner',password:'fixture-owner'});
 const app = new Pool({host:'127.0.0.1',port,database,user:'bug_hunt_app',password:'fixture-app'});
 const options = {installationId,cursorKey:'fixture-cursor-key-at-least-32-bytes',maxReports:100,reportsPerMinute:100};
 const store = createStore(app,options);
 const input = {request_id:'ac886e81-cc92-4ad0-b3e5-9eeda5bf72d2',observation:{title:'Fixture worker unavailable',component_id:'hermes',commit_sha:'a'.repeat(40),operation:'read',expected:'ready',observed:'failed'}};
 try {
  if (!source) {
   const receipt = await store.report(principal,input,()=>assert.fail('Replay must return the preserved receipt'));
   const card = await store.getWithInvestigation(principal,{case_id:receipt.case_id});
   assert.equal(card.investigation.state,'processed');
   assert.equal(card.investigation.result.verdict,'confirmed');
   assert.deepEqual(card.report.observation,input.observation);
   const task=await store.readRemediation(principal,receipt.case_id);
   assert.equal(task.state,"installed");
   assert.equal((await store.readRemediation(principal,receipt.case_id,true)).priority,"high");
   assert.equal(task.installation.change_ref,"fixture-change");
   assert.deepEqual(task.evidence,card.investigation.result.evidence);
   return;
  }
  await migrate(owner,'bug_hunt_owner','bug_hunt_app');
  await migrate(owner,'bug_hunt_owner','bug_hunt_app');
  const empty=await store.operatorSummary({...other,source:'web',reviewer:true});
  assert.equal(empty.observations,0);assert.equal(empty.mean_seconds,null);assert.equal(empty.metered,0);
  const cycle={request_id:randomUUID(),planned:2,groups:1,completed:0,remaining:2,failed:0,location:0,component:0,scenario:2,ambiguous:0,probes:0};
  await assert.rejects(store.recordInvestigationCycle(principal,cycle),{code:'FORBIDDEN'});
  assert.equal((await store.recordInvestigationCycle(service,cycle)).recorded,true);
  assert.equal((await store.recordInvestigationCycle(service,cycle)).replayed,true);
  assert.equal((await store.operatorSummary({...other,source:'web',reviewer:true})).cycle.remaining,2);
  const receipt = await store.report(principal,input,noEvidence);
  await assert.rejects(store.report(principal,{...input,observation:{...input.observation,title:'Changed fixture'}},noEvidence),RequestContentConflict);
  const active=await store.list(principal,{stage:'active'},false);
  assert.equal(active.total,1);
  assert.equal(active.items[0].progress,'pending');
  assert.equal((await store.list(other,{stage:'all'},false)).total,0);
  assert.equal((await store.list({...other,reviewer:true},{stage:'all'},true)).total,1);
  const claim = {request_id:randomUUID(), case_id:receipt.case_id};
  await assert.rejects(store.claimInvestigation(other,claim),{code:'NOT_FOUND'});
  const [job,replay] = await Promise.all([store.claimInvestigation(principal,claim),store.claimInvestigation(principal,claim)]);
  assert.equal(job.investigation_id,replay.investigation_id);
  assert.notEqual(job.replayed,replay.replayed);
  assert.equal((await store.claimInvestigation(principal,{...claim,request_id:randomUUID()})).state,'no_work');
  const result = {verdict:'confirmed',description:'The worker was in failed state.',scope:{commit_sha:input.observation.commit_sha},
   evidence:[{source:'ansible:systemd',observed_at:'2026-11-18T00:00:00Z',fact:'ActiveState=failed'}],advice:{kind:'stop',text:'Wait for service recovery.'}};
  const finish = {request_id:randomUUID(), investigation_id:job.investigation_id,total_tokens:500, result};
  await assert.rejects(store.finishInvestigation(other,'complete',finish),{code:'NOT_FOUND'});
  await assert.rejects(store.finishInvestigation(principal,'fail',finish),{code:'INVALID_ARGUMENT'});
  assert.equal((await store.finishInvestigation(principal,'complete',finish)).state,'completed');
  assert.equal((await store.finishInvestigation(principal,'complete',finish)).replayed,true);
  assert.equal((await store.list(principal,{stage:'active'},false)).total,0);
  const reviewed=await store.list(principal,{stage:'confirmed'},false);
  assert.equal(reviewed.items[0].progress,'confirmed');
  assert.equal(reviewed.items[0].review_state,'new');
  const pass=randomUUID();
  const page={request_id:randomUUID(),cycle_id:pass,recheck:[job.investigation_id]};
  await assert.rejects(store.recordInvestigationCycle(principal,page),{code:'FORBIDDEN'});
  await store.recordInvestigationCycle(service,page);
  assert.equal((await store.list(principal,{stage:'recheck'},false)).total,0);
  const currentPlanId=randomUUID();
  const lastCycle=(await store.operatorSummary({...other,source:'web',reviewer:true})).cycle;
  await store.recordInvestigationCycle(service,{...page,request_id:randomUUID(),cycle_id:currentPlanId});
  await store.recordInvestigationCycle(service,{request_id:currentPlanId,plan_only:true});
  assert.equal((await store.list(principal,{stage:'recheck'},false)).total,1);
  assert.deepEqual((await store.operatorSummary({...other,source:'web',reviewer:true})).cycle,lastCycle);
  await store.recordInvestigationCycle(service,{request_id:randomUUID(),plan_only:true});
  assert.equal((await store.list(principal,{stage:'recheck'},false)).total,0);
  await store.recordInvestigationCycle(service,{...cycle,request_id:pass});
  assert.equal((await store.list(principal,{stage:'recheck'},false)).total,1);
  assert.equal((await store.list(principal,{stage:'confirmed'},false)).total,0);
  await store.recordInvestigationCycle(service,{...cycle,request_id:randomUUID()});
  assert.equal((await store.list(principal,{stage:'recheck'},false)).total,0);
  assert.equal((await store.list(principal,{},false)).items[0].progress,undefined);
  assert.equal((await store.getWithInvestigation(principal,{case_id:receipt.case_id})).investigation.state,'processed');
  assert.deepEqual((await store.getWithInvestigation(principal,{case_id:receipt.case_id})).investigation.result,result);
  const prepare={action:"prepare",priority:"high",request_id:randomUUID(),case_id:receipt.case_id,investigation_id:job.investigation_id};
  validateOperator(prepare,["prepare"]);
  const {priority:unusedPriority,...legacyPrepare}=prepare;
  validateOperator(legacyPrepare,["prepare"]);
  assert.throws(()=>validateOperator({...prepare,priority:"critical"},["prepare"]),{code:"INVALID_ARGUMENT"});
  validateOperator({action:"task-read",case_id:receipt.case_id,include_priority:true},["task-read"]);
  const reviewer={...other,source:"web",reviewer:true};
  await assert.rejects(store.operatorSummary(principal),{code:"FORBIDDEN"});
  const summary=await store.operatorSummary(reviewer);
  assert.equal(summary.observations,1);
  assert.equal(summary.completed_attempts,1);
  assert.equal(summary.total_tokens,null);
  assert.equal(summary.compared,0);
  await assert.rejects(store.remediation(principal,prepare),{code:"FORBIDDEN"});
  const [firstTask,secondTask]=await Promise.all([store.remediation(reviewer,prepare),
    store.remediation(reviewer,{...prepare,request_id:randomUUID()})]);
  assert.equal(firstTask.task_id,secondTask.task_id);
  assert.equal((await store.remediation(reviewer,prepare)).replayed,true);
  await assert.rejects(store.remediation(reviewer,{...prepare,request_id:randomUUID(),investigation_id:randomUUID()}),{code:"REVISION_CONFLICT"});
  const task=await store.readRemediation(principal,receipt.case_id);
  assert.deepEqual(task.evidence,result.evidence);
  assert.equal(Object.hasOwn(task,"priority"),false);
  assert.equal((await store.readRemediation(principal,receipt.case_id,true)).priority,"high");
  await assert.rejects(store.remediation(reviewer,{...prepare,priority:"low"}),{code:"IDEMPOTENCY_CONFLICT"});
  await assert.rejects(store.remediation(reviewer,{...prepare,priority:"low",request_id:randomUUID()}),{code:"REVISION_CONFLICT"});
  assert.equal(task.investigation_id,job.investigation_id);
  await assert.rejects(store.readRemediation(other,receipt.case_id),{code:"NOT_FOUND"});
  const secondInput = {...input,request_id:randomUUID()};
  const second = await store.report(principal,secondInput,noEvidence);
  const known = await store.investigationForReport(principal,second.case_id,secondInput);
  assert.equal(known.applicability,'exact');
  assert.equal(known.state,'pending');
  assert.equal(known.case_id,receipt.case_id);
  await store.remediation(reviewer,{...legacyPrepare,request_id:randomUUID(),case_id:second.case_id,investigation_id:known.id});
  const legacy=await store.readRemediation(principal,second.case_id,true);
  assert.equal(legacy.state,"prepared");
  assert.equal(Object.hasOwn(legacy,"priority"),false);
  const installed={action:"installed",request_id:randomUUID(),case_id:receipt.case_id,task_id:task.task_id,
   change_ref:"fixture-change",installed_version:"fixture-release",verification:"Read now returns ready on the installed fixture."};
  await assert.rejects(store.remediation(reviewer,{...installed,task_id:randomUUID()}),{code:"REVISION_CONFLICT"});
  const recheckCycle=randomUUID();
  await store.recordInvestigationCycle(service,{...page,request_id:randomUUID(),cycle_id:recheckCycle});
  await store.recordInvestigationCycle(service,{...cycle,request_id:recheckCycle});
  assert.equal(await store.readRemediation(principal,receipt.case_id),null);
  assert.equal(await store.readRemediation(principal,second.case_id),null);
  await assert.rejects(store.remediation(reviewer,{...prepare,request_id:randomUUID()}),{code:"REVISION_CONFLICT"});
  await assert.rejects(store.remediation(reviewer,{...installed,request_id:randomUUID()}),{code:"REVISION_CONFLICT"});
  await store.recordInvestigationCycle(service,{...cycle,request_id:randomUUID()});
  assert.equal((await store.readRemediation(principal,receipt.case_id)).task_id,task.task_id);
  await store.remediation(reviewer,installed);
  assert.equal((await store.remediation(reviewer,installed)).replayed,true);
  assert.equal((await store.readRemediation(principal,receipt.case_id)).installation.installed_version,"fixture-release");
  assert.ok((await store.readInvestigationCard(service,{case_id:receipt.case_id})).hints.review.installed_at);
  assert.equal((await store.list(principal,{stage:"recheck"},false)).items[0].id,receipt.case_id);
  assert.equal((await store.list(other,{stage:"recheck"},false)).total,0);
  assert.notEqual((await store.investigationForReport(principal,second.case_id,secondInput)).applicability,'exact');
  await assert.rejects(store.remediation(reviewer,{...installed,verification:"different"}),{code:"IDEMPOTENCY_CONFLICT"});
  assert.equal('investigation' in await store.get(principal,{case_id:receipt.case_id}),false);
  const changedInput = {request_id:randomUUID(),observation:{...input.observation,commit_sha:'b'.repeat(40)}};
  const changed = await store.report(principal,changedInput,noEvidence);
  assert.equal((await store.investigationForReport(principal,changed.case_id,changedInput)).applicability,'none');
  const foreign = await store.report(other,{...input,request_id:randomUUID()},noEvidence);
  assert.equal((await store.investigationForReport(other,foreign.case_id,input)).applicability,'none');
  await assert.rejects(store.listInvestigationQueue(principal,{}),{code:'FORBIDDEN'});
  await assert.rejects(store.readInvestigationCard(other,{case_id:foreign.case_id}),{code:'FORBIDDEN'});
  const serviceQueue=await store.listInvestigationQueue(service,{limit:50});
  assert.ok(serviceQueue.items.some(row=>row.id===foreign.case_id));
  assert.ok(serviceQueue.items.some(row=>row.id===receipt.case_id));
  assert.ok(serviceQueue.items.every(row=>!('owner_id' in row) && !('title' in row)));
  const foreignDetail=await store.readInvestigationCard(service,{case_id:foreign.case_id});
  assert.equal(foreignDetail.hints.has_projection,true);
  assert.equal('report' in foreignDetail,false);
  const sharedJob=await store.claimInvestigation(service,{request_id:randomUUID(),case_id:foreign.case_id});
  assert.equal(sharedJob.state,'running');
  const sharedFinish={...finish,request_id:randomUUID(),investigation_id:sharedJob.investigation_id};
  await assert.rejects(store.finishInvestigation(other,'complete',sharedFinish),{code:'NOT_FOUND'});
  await store.markInvestigationDispatch(service,{request_id:randomUUID(),investigation_id:sharedJob.investigation_id});
  assert.equal((await store.finishInvestigation(service,'complete',sharedFinish)).state,'completed');
  const metered=await store.operatorSummary(reviewer);
  assert.equal(metered.dispatched,1);assert.equal(metered.metered,1);assert.equal(metered.total_tokens,'500');
  assert.equal((await store.getWithInvestigation(other,{case_id:foreign.case_id})).investigation.state,'processed');
  await assert.rejects(store.getWithInvestigation(principal,{case_id:foreign.case_id}),{code:'NOT_FOUND'});
  const orphan=await store.report(other,{...input,request_id:randomUUID()},noEvidence);
  assert.equal((await store.readInvestigationCard(service,{case_id:orphan.case_id})).investigation.applicability,'exact');
  const interrupted=await store.claimInvestigation(service,{request_id:randomUUID(),case_id:orphan.case_id,batch_id:randomUUID()});
  const once=await store.report(other,{...input,request_id:randomUUID()},noEvidence);
  const submitted=await store.claimInvestigation(service,{request_id:randomUUID(),case_id:once.case_id,batch_id:randomUUID()});
  assert.equal((await store.markInvestigationDispatch(service,{request_id:randomUUID(),investigation_id:submitted.investigation_id})).state,'dispatching');
  const recovery={request_id:randomUUID()};
  await assert.rejects(store.recoverInvestigationBatch(principal,recovery),{code:'FORBIDDEN'});
  const abandoned=await store.recoverInvestigationBatch(service,recovery);
  assert.equal(abandoned.recovered,1);
  assert.equal(abandoned.outcome_unknown,1);
  assert.equal((await store.getWithInvestigation(other,{case_id:once.case_id})).investigation.state,'outcome_unknown');
  assert.equal((await store.claimInvestigation(service,{request_id:randomUUID(),case_id:once.case_id})).state,'no_work');
  assert.equal((await store.recoverInvestigationBatch(service,recovery)).replayed,true);
  assert.equal((await store.recoverInvestigationBatch(service,{request_id:randomUUID()})).recovered,0);
  assert.equal((await store.getWithInvestigation(other,{case_id:orphan.case_id})).investigation.state,'failed');
  await assert.rejects(store.finishInvestigation(service,'complete',{...finish,request_id:randomUUID(),investigation_id:interrupted.investigation_id}),
   {code:'REVISION_CONFLICT'});
  const reattempt=await store.claimInvestigation(service,{request_id:randomUUID(),case_id:orphan.case_id,batch_id:randomUUID()});
  assert.notEqual(reattempt.investigation_id,interrupted.investigation_id);
  assert.equal((await store.getWithInvestigation(other,{case_id:foreign.case_id})).investigation.state,'processed');


  const correlation=input.request_id;
  const eventObservation={...input.observation,component_id:"bug-hunt",operation:"report",run_id:correlation,error_code:"IDEMPOTENCY_CONFLICT"};
  let observedWitness;
  await assert.rejects(store.report(principal,{...input,observation:{...input.observation,title:"Changed again"}},noEvidence),
   error=>{observedWitness=error.reference;return error instanceof RequestContentConflict;});
  for(const [p,op,match] of [[principal,"report",true],[other,"report",false],[principal,"review",false],
   [{...principal,actorId:"codex:second"},"report",false]]){
   const card=await store.report(p,{request_id:randomUUID(),observation:{...eventObservation,operation:op}},noEvidence);
   const details=await store.readInvestigationCard(service,{case_id:card.case_id});
   assert.equal(details.hints.contract_ref===observedWitness,match);
   if(match){
    const job=await store.claimInvestigation(service,{request_id:randomUUID(),case_id:card.case_id});
    const witness={...result,verdict:"expected_behavior",evidence:[{...result.evidence[0],source:requestWitnessSource}]};
    await store.finishInvestigation(service,"complete",{request_id:randomUUID(),investigation_id:job.investigation_id,result:witness});
    const repeated={request_id:randomUUID(),observation:{...eventObservation,run_id:randomUUID()}};
    const next=await store.report(principal,repeated,noEvidence);
    assert.notEqual((await store.investigationForReport(principal,next.case_id,repeated)).applicability,"exact");
   }
  }

  for (const [index, change] of [
   {scope:{commit_sha:'f'.repeat(40)}},

  ].entries()) {
   const observation={...input.observation,operation:'scoped advice '+index};
   const record=await store.report(principal,{request_id:randomUUID(),observation},noEvidence);
   const attempt=await store.claimInvestigation(principal,{request_id:randomUUID(),case_id:record.case_id});
   const scoped={...result,...change};
   await store.finishInvestigation(principal,'complete',{request_id:randomUUID(),investigation_id:attempt.investigation_id,result:scoped});
   const card=await store.getWithInvestigation(principal,{case_id:record.case_id});
   assert.equal(card.investigation.result.advice,undefined);
   assert.deepEqual(card.investigation.result.evidence,scoped.evidence);
   await assert.rejects(store.remediation(reviewer,{...prepare,request_id:randomUUID(),case_id:record.case_id,investigation_id:attempt.investigation_id}),{code:'REVISION_CONFLICT'});
   const replay=await store.investigationForReport(principal,record.case_id,{observation});
   assert.deepEqual(replay,card.investigation);
  }

  // Один функциональный тест проверяет обе явно выбранные карточки на новом составе.
  const reviewCovered=[];
  for(const title of ["DEV shared first","DEV shared second"]){
   const original=await store.report(principal,{request_id:randomUUID(),observation:{...input.observation,title,operation:"shared-current-contract"}},noEvidence);
   const old=await store.claimInvestigation(service,{case_id:original.case_id,request_id:randomUUID(),batch_id:randomUUID()});
   await store.finishInvestigation(service,"complete",{request_id:randomUUID(),investigation_id:old.investigation_id,result});
   const current=await store.readInvestigationCard(service,{case_id:original.case_id});
   reviewCovered.push({id:original.case_id,revision:current.case.revision,binding:current.hints.review.binding,previous_investigation_id:old.investigation_id});
  }
  const currentCommit="c".repeat(40);
  const shared={check_id:randomUUID(),environment:"DEV",component:"hermes",commit_sha:currentCommit,covered:reviewCovered,
   result:{...result,scope:{commit_sha:currentCommit},description:"Verified current shared functional contract"}};
  const invokeCurrent=(operation,args)=>operation==="get"?store.readInvestigationCard(service,{case_id:args.case_id}):
   operation==="investigation_claim"?store.claimInvestigation(service,args):store.finishInvestigation(service,"complete",args);
  const currentInstallation={environment:"DEV",components:{hermes:currentCommit}};
  // У старой проверки мог быть SHA, но не было удостоверения установки и сценария.
  const historical=await store.report(principal,{request_id:randomUUID(),observation:{...input.observation,
   title:"DEV legacy environment",operation:"legacy-run-environment"}},noEvidence);
  const unsealed=await store.claimInvestigation(service,{case_id:historical.case_id,request_id:randomUUID(),batch_id:randomUUID()});
  await store.finishInvestigation(service,"complete",{request_id:randomUUID(),investigation_id:unsealed.investigation_id,result});
  const oldEnvironmentCard=await store.readInvestigationCard(service,{case_id:historical.case_id});
  const sameVersion={...shared,check_id:randomUUID(),commit_sha:result.scope.commit_sha,
   result:{...result,scope:{...result.scope,deployment_revision:"DEV@"+result.scope.commit_sha}},
   covered:[{id:historical.case_id,revision:oldEnvironmentCard.case.revision,binding:oldEnvironmentCard.hints.review.binding,previous_investigation_id:unsealed.investigation_id}]};
  const sameInstall={environment:"DEV",components:{hermes:result.scope.commit_sha}};
  const invokeSame=(op,args)=>op==="list"?Promise.resolve({items:[oldEnvironmentCard.case]}):invokeCurrent(op,args);
  const planSame=async check=>(await snapshotQueue(invokeSame,new Date(),undefined,sameInstall,[check])).review_sets;
  const unrelated={...sameVersion,covered:[{...sameVersion.covered[0],binding:"0".repeat(64)}]};
  assert.equal((await planSame(unrelated)).length,0);
  const approvedPlan=await planSame(sameVersion);
  assert.deepEqual(approvedPlan.flatMap(set=>set.members.map(m=>m.id)),[historical.case_id]);
  const scheduled=new Set(approvedPlan.flatMap(set=>set.members.map(m=>m.id)));
  assert.equal((await applyCurrentCheck(invokeCurrent,sameVersion,sameInstall,scheduled)).completed,1);
  assert.equal((await planSame(sameVersion)).length,0);
  const rechecked=await store.readInvestigationCard(service,{case_id:historical.case_id});
  assert.notEqual(rechecked.investigation.id,unsealed.investigation_id);
  const repeatedProbe={...sameVersion,check_id:randomUUID(),covered:[{...sameVersion.covered[0],previous_investigation_id:rechecked.investigation.id}],
   result:{...sameVersion.result,evidence:[{...result.evidence[0],fact:"New attempt under identical conditions"}]}};
  assert.equal((await planSame(repeatedProbe)).length,0);
  assert.equal((await applyCurrentCheck(invokeCurrent,repeatedProbe,sameInstall)).unavailable,1);

  assert.equal((await applyCurrentCheck(invokeCurrent,shared,currentInstallation)).completed,2);
  assert.equal((await applyCurrentCheck(invokeCurrent,shared,currentInstallation)).reused,2);
  await assert.rejects(store.operatorProblems(principal,{action:'problems'}),{code:'FORBIDDEN'});
  const problems=await store.operatorProblems(reviewer,{action:'problems',limit:100});
  const problem=problems.items.find(item=>item.id===shared.check_id);
  assert.ok(problem);
  assert.equal(problem.member_count,2);
  const firstMember=await store.operatorProblems(reviewer,{action:'problem-cases',problem_id:problem.id,limit:1});
  const secondMember=await store.operatorProblems(reviewer,{action:'problem-cases',problem_id:problem.id,limit:1,cursor:firstMember.next_cursor});
  assert.deepEqual(new Set([...firstMember.items,...secondMember.items].map(row=>row.id)),new Set(reviewCovered.map(row=>row.id)));
  assert.ok(firstMember.items[0].report_id && firstMember.items[0].investigation_id);
  assert.equal(secondMember.next_cursor,null);
  const linkedFinding=await store.readProblemFinding(reviewer,{problem_id:problem.id,investigation_id:firstMember.items[0].investigation_id});
  assert.equal(linkedFinding.case_id,firstMember.items[0].id);
  assert.equal(linkedFinding.result.verdict,'confirmed');
  await assert.rejects(store.readProblemFinding(reviewer,{problem_id:randomUUID(),investigation_id:linkedFinding.id}),{code:'NOT_FOUND'});
  await assert.rejects(store.operatorProblems(reviewer,{action:'problems',cursor:firstMember.next_cursor}),{code:'INVALID_ARGUMENT'});
  const functionalBatch=randomUUID();
  const links=[];
  for(const op of ['catalog reader A','catalog reader B']){
   const obs=await store.report(principal,{request_id:randomUUID(),observation:{...input.observation,operation:op}},noEvidence);
   const job=await store.claimInvestigation(service,{request_id:randomUUID(),case_id:obs.case_id,batch_id:functionalBatch});
   const functionalResult={...result,evidence:[{...result.evidence[0],source:'functional-check:catalog-fixture'}]};
   await store.finishInvestigation(service,'complete',{request_id:randomUUID(),investigation_id:job.investigation_id,result:functionalResult});
   links.push({case_id:obs.case_id,investigation_id:job.investigation_id});
  }
  const linkInput={request_id:randomUUID(),representative:links[0].case_id,investigation_ids:links.map(row=>row.investigation_id),explanation:'Two reports of the same functional check.'};
  assert.equal((await store.operatorProblems(reviewer,{action:'problem-cases',problem_id:links[0].case_id})).items.length,1);
  await assert.rejects(store.linkInvestigations(principal,linkInput),{code:'FORBIDDEN'});
  const linkedProblem=await store.linkInvestigations(service,linkInput);
  assert.equal(linkedProblem.members,2);
  assert.equal((await store.operatorProblems(reviewer,{action:'problem-cases',problem_id:linkedProblem.problem_id})).items[0].problem_title,linkInput.explanation);
  assert.equal((await store.linkInvestigations(service,linkInput)).replayed,true);
  assert.equal((await store.operatorProblems(reviewer,{action:'problem-cases',problem_id:linkedProblem.problem_id})).items.length,2);
  const groupTask=await store.problemTask(reviewer,{problem_id:linkedProblem.problem_id});
  assert.equal(groupTask.installation,null);
  const installGroup={action:"problem-installed",problem_id:groupTask.problem_id,task_id:groupTask.task_id,
   request_id:randomUUID(),change_ref:"group fix",installed_version:"fixture-v2",verification:"Both original checks passed."};
  validateOperator(installGroup,["problem-installed"]);
  await assert.rejects(store.recordProblemInstallation(principal,installGroup),{code:"FORBIDDEN"});
  await assert.rejects(store.recordProblemInstallation(reviewer,{...installGroup,task_id:randomUUID()}),{code:"REVISION_CONFLICT"});
  await store.recordProblemInstallation(reviewer,installGroup);
  assert.equal((await store.recordProblemInstallation(reviewer,installGroup)).replayed,true);
  assert.equal((await store.problemTask(reviewer,{problem_id:groupTask.problem_id})).installation.installed_version,"fixture-v2");
  const rechecking=await store.list(reviewer,{stage:"recheck",limit:50},true);
  for(const member of (await store.operatorProblems(reviewer,{action:"problem-cases",problem_id:groupTask.problem_id})).items){
   assert.ok(rechecking.items.some(row=>row.id===member.id&&row.progress==="recheck"));
   assert.ok((await store.readInvestigationCard(service,{case_id:member.id})).hints.review.installed_at);
  }
  assert.ok(!(await store.operatorProblems(reviewer,{action:"problems",limit:100})).items.some(row=>row.id===groupTask.problem_id));
  assert.equal((await store.operatorProblems(reviewer,{action:"problem-cases",problem_id:groupTask.problem_id})).items.length,2);
  const addLaterFinding=async(operation,fact,source='functional-check:catalog-fixture')=>{
   const obs=await store.report(principal,{request_id:randomUUID(),observation:{...input.observation,operation}},noEvidence);
   const job=await store.claimInvestigation(service,{request_id:randomUUID(),case_id:obs.case_id,batch_id:randomUUID()});
   const evidence={...result.evidence[0],source,fact};
   await store.finishInvestigation(service,'complete',{request_id:randomUUID(),investigation_id:job.investigation_id,result:{...result,evidence:[evidence]}});
   return {id:job.investigation_id,caseId:obs.case_id};
  };
  const unnamed=[];
  for(const op of ['one unspecified probe','another unspecified probe']){
   unnamed.push(await addLaterFinding(op,'Failure','functional-check:   '));
  }
  await assert.rejects(store.linkInvestigations(service,{...linkInput,request_id:randomUUID(),representative:unnamed[0].caseId,
   investigation_ids:unnamed.map(item=>item.id)}),{code:'REVISION_CONFLICT'});
  const specificMismatch=await addLaterFinding('same check, different observed result','Different error in that probe');
  await assert.rejects(store.linkInvestigations(service,{...linkInput,request_id:randomUUID(),
   investigation_ids:[...linkInput.investigation_ids,specificMismatch.id]}),{code:'REVISION_CONFLICT'});
  const later=await addLaterFinding('same test run recorded later',result.evidence[0].fact);
  const extended=await store.linkInvestigations(service,{...linkInput,request_id:randomUUID(),
   investigation_ids:[...linkInput.investigation_ids,later.id]});
  assert.equal(extended.problem_id,linkedProblem.problem_id);
  assert.equal(extended.members,3);
  assert.notEqual((await store.problemTask(reviewer,{problem_id:extended.problem_id})).task_id,groupTask.task_id);
  assert.ok((await store.operatorProblems(reviewer,{action:"problems",limit:100})).items.some(row=>row.id===groupTask.problem_id));
  await store.review(reviewer,{request_id:randomUUID(),case_id:links[0].case_id,expected_revision:1,review_state:'triaged',explanation:'New revision for an independent finding'});
  assert.equal((await store.claimInvestigation(service,{request_id:randomUUID(),case_id:links[0].case_id,batch_id:randomUUID()})).state,"no_work");
  for(const [state,revision] of [["archived",2],["new",3]])await store.review(reviewer,{
   request_id:randomUUID(),case_id:links[0].case_id,expected_revision:revision,review_state:state,explanation:"Reopen for independent investigation"});
  const changedJob=await store.claimInvestigation(service,{request_id:randomUUID(),case_id:links[0].case_id,batch_id:randomUUID()});
  await store.finishInvestigation(service,'complete',{request_id:randomUUID(),investigation_id:changedJob.investigation_id,result});
  const oldProblem=await store.operatorProblems(reviewer,{action:'problem-cases',problem_id:linkedProblem.problem_id});
  assert.equal(oldProblem.items.length,2);
  assert.ok(oldProblem.items.some(row=>row.id===links[1].case_id));
  assert.ok(oldProblem.items.some(row=>row.investigation_id===later.id));
  const newProblem=await store.operatorProblems(reviewer,{action:'problem-cases',problem_id:links[0].case_id});
  assert.deepEqual(newProblem.items.map(row=>row.investigation_id),[changedJob.investigation_id]);
  const reviewedTasks=[];
  for(const member of reviewCovered){
   const current=await store.readInvestigationCard(service,{case_id:member.id});
   assert.equal(current.investigation.result.scope.commit_sha,currentCommit);
   reviewedTasks.push(await store.remediation(reviewer,{action:"prepare",request_id:randomUUID(),case_id:member.id,investigation_id:current.investigation.id}));
  }
  assert.equal(reviewedTasks[0].task_id,reviewedTasks[1].task_id);
  await store.remediation(reviewer,{action:"installed",request_id:randomUUID(),case_id:reviewCovered[1].id,task_id:reviewedTasks[0].task_id,
   installed_version:currentCommit,change_ref:"fixture commit",verification:"fixture deployed"});
  assert.equal((await store.readRemediation(reviewer,reviewCovered[0].id)).state,"installed");
  for(const member of reviewCovered)assert.ok((await store.readInvestigationCard(service,{case_id:member.id})).hints.review.installed_at);
  await assert.rejects(applyCurrentCheck(invokeCurrent,shared,currentInstallation),/CURRENT_CHECK_PRECEDES_INSTALLATION/);
  const retryCase=reviewCovered[0].id;
  const last=(await store.readInvestigationCard(service,{case_id:retryCase})).investigation.id;
  const interruptedCheck=await store.claimInvestigation(service,{case_id:retryCase,request_id:randomUUID(),batch_id:randomUUID(),
   previous_investigation_id:last,current_check:{representative:retryCase,proof_hash:"b".repeat(64),commit_sha:currentCommit}});
  assert.equal(interruptedCheck.state,"running");
  await store.finishInvestigation(service,'fail',{request_id:randomUUID(),investigation_id:interruptedCheck.investigation_id});
  assert.ok((await store.readInvestigationCard(service,{case_id:retryCase})).hints.review.installed_at);
  await assert.rejects(applyCurrentCheck(invokeCurrent,shared,currentInstallation,new Set([retryCase])),/CURRENT_CHECK_PRECEDES_INSTALLATION/);
  const newVersion="d".repeat(40);
  const recurrent={...shared,check_id:randomUUID(),commit_sha:newVersion,result:{...shared.result,scope:{commit_sha:newVersion},evidence:shared.result.evidence.map(e=>({...e,observed_at:new Date().toISOString()}))},covered:[]};
  for(const member of reviewCovered){
   const card=await store.readInvestigationCard(service,{case_id:member.id});
   recurrent.covered.push({...member,previous_investigation_id:card.investigation.id});
  }
  assert.equal((await applyCurrentCheck(invokeCurrent,recurrent,{environment:"DEV",components:{hermes:newVersion}})).completed,2);
  const again=await store.readInvestigationCard(service,{case_id:reviewCovered[0].id});
  assert.equal(again.hints.review.installed_at,undefined);
  const newTask=await store.remediation(reviewer,{action:"prepare",request_id:randomUUID(),case_id:reviewCovered[0].id,investigation_id:again.investigation.id});
  assert.notEqual(newTask.task_id,reviewedTasks[0].task_id);assert.equal(newTask.state,"prepared");

  // Старый открытый вывод получает доказательство без участия автора обращения.
  const openInput={request_id:randomUUID(),observation:{...input.observation,operation:"DEV open-followup-fixture"}};
  const open=await store.report(principal,openInput,noEvidence);
  const claimOpen=extra=>store.claimInvestigation(service,{case_id:open.case_id,request_id:randomUUID(),batch_id:randomUUID(),...extra});
  const firstOpen=await claimOpen({});
  const insufficient={verdict:"insufficient_evidence",scope:{},description:"No event",evidence:[]};
  const rejected=await store.finishInvestigation(service,"complete",{request_id:randomUUID(),investigation_id:firstOpen.investigation_id,result:insufficient});
  assert.equal(rejected.state,"failed");
  assert.equal((await store.readInvestigationCard(service,{case_id:open.case_id})).investigation.state,"failed");
  // Восстанавливаем формат сохранённого старой версией вывода только в одноразовой базе.
  const legacyOpen=async job=>owner.query(`INSERT INTO verification_mutation
   (installation_id,owner_id,actor_id,operation,request_id,input_hash,result)
   SELECT installation_id,owner_id,actor_id,'diagnostic-result',request_id,input_hash,
     jsonb_build_object('state','completed','result',$2::jsonb,'at',clock_timestamp())
   FROM verification_mutation WHERE operation='diagnostic-job' AND request_id=$1`,
   [job.investigation_id,JSON.stringify(insufficient)]);
  const initialLegacy=await claimOpen({});
  await legacyOpen(initialLegacy);
  assert.equal((await claimOpen({})).state,"no_work");
  assert.equal((await claimOpen({previous_investigation_id:randomUUID()})).state,"no_work");
  const repeatClaim={previous_investigation_id:initialLegacy.investigation_id};
  const concurrently=await Promise.all([claimOpen(repeatClaim),claimOpen(repeatClaim)]);
  assert.equal(concurrently.filter(j=>j.state==="running").length,1);
  const secondOpen=concurrently.find(j=>j.state==="running");
  await legacyOpen(secondOpen);
  assert.equal((await claimOpen(repeatClaim)).state,"no_work");
  const proven=await store.report(principal,{...openInput,request_id:randomUUID()},noEvidence);
  const proofJob=await store.claimInvestigation(service,{case_id:proven.case_id,request_id:randomUUID()});
  await store.finishInvestigation(service,"complete",{request_id:randomUUID(),investigation_id:proofJob.investigation_id,result});
  const resolved=await store.investigationForReport(principal,open.case_id,openInput);
  assert.equal(resolved.applicability,"exact");
  assert.equal(resolved.id,proofJob.investigation_id);
  const prior=(await store.readInvestigationCard(service,{case_id:open.case_id})).investigation;
  assert.equal(prior.prior_provisional_id,secondOpen.investigation_id);
  assert.equal(prior.applicability,'exact');
  const invokeBatch=(op,args)=>op==='list'?Promise.resolve({items:[{id:open.case_id,revision:1,review_state:'new',component_id:'hermes',registered_at:new Date().toISOString()}],next_cursor:null}):invokeCurrent(op,args);
  const exactInstallation={environment:"DEV",components:{hermes:input.observation.commit_sha}};
  const plan=await snapshotQueue(invokeBatch,new Date(),undefined,exactInstallation);
  const repeatedBatch=await runBatch(invokeBatch,plan,{failed_components:[],components_without_reader:[],diagnostics:{}},1,
   ()=>assert.fail(),()=>assert.fail(),randomUUID(),exactInstallation);
  assert.equal(repeatedBatch.reused,1);
  assert.equal((await snapshotQueue(invokeBatch,new Date(),undefined,exactInstallation)).review_sets.length,0);
  const members=await store.operatorProblems(reviewer,{action:"problem-cases",problem_id:proven.case_id});
  assert.deepEqual(new Set(members.items.map(item=>item.id)),new Set([open.case_id,proven.case_id]));

  const legacyInput={request_id:randomUUID(),observation:{...input.observation,operation:"historical provider failure"}};
  const legacyCard=await store.report(principal,legacyInput,noEvidence);
  const legacyClaim=()=>store.claimInvestigation(service,{request_id:randomUUID(),case_id:legacyCard.case_id,batch_id:randomUUID()});
  const legacyJob=await legacyClaim();
  await store.finishInvestigation(service,"complete",{request_id:randomUUID(),investigation_id:legacyJob.investigation_id,
   result:{...insufficient,description:"Запрос был отправлен, но итог модели не прошёл проверку. Для вывода нужны результаты проверки операции или пригодный ответ модели."}});
  assert.equal((await store.readInvestigationCard(service,{case_id:legacyCard.case_id})).investigation.state,"failed");
  assert.equal((await legacyClaim()).state,"running");

  const versioned={...input.observation,component_version:'a\r\nb'};
  const original=await store.report(principal,{request_id:randomUUID(),observation:versioned},noEvidence);
  const attempt=await store.claimInvestigation(principal,{request_id:randomUUID(),case_id:original.case_id});
  await store.finishInvestigation(principal,'complete',{request_id:randomUUID(),investigation_id:attempt.investigation_id,
   result:{...result,scope:{...result.scope,component_version:versioned.component_version}}});
  const normalizedInput={request_id:randomUUID(),observation:{...versioned,component_version:'a\nb'}};
  const normalized=await store.report(principal,normalizedInput,noEvidence);
  assert.notEqual((await store.investigationForReport(principal,normalized.case_id,normalizedInput)).applicability,'exact');
  const normalizedAttempt=await store.claimInvestigation(principal,{request_id:randomUUID(),case_id:normalized.case_id});
  await store.finishInvestigation(principal,'complete',{request_id:randomUUID(),investigation_id:normalizedAttempt.investigation_id,
   result:{...result,scope:{...result.scope,component_version:normalizedInput.observation.component_version}}});
  const viewedCase=normalized.case_id;
  const stateBefore=await store.getWithInvestigation(principal,{case_id:viewedCase});
  await store.review(reviewer,{request_id:randomUUID(),case_id:viewedCase,expected_revision:1,review_state:'triaged',explanation:'Seen'});
  const readBack=await store.getWithInvestigation(principal,{case_id:viewedCase});
  assert.equal(readBack.case.revision,2);
  assert.equal(readBack.investigation.id,stateBefore.investigation.id);
  assert.equal(readBack.investigation.result.verdict,'confirmed');
  assert.equal((await store.claimInvestigation(service,{case_id:viewedCase,request_id:randomUUID()})).state,'no_work');
  const repeatVersioned={request_id:randomUUID(),observation:versioned};
  const repeated=await store.report(principal,repeatVersioned,noEvidence);
  const exact=await store.investigationForReport(principal,repeated.case_id,repeatVersioned);
  assert.equal(exact.applicability,'exact');
  assert.equal(exact.case_id,original.case_id);
  await store.review({...principal,reviewer:true},{request_id:randomUUID(),case_id:repeated.case_id,expected_revision:1,review_state:'archived',explanation:'Fixture finished'});

  const competing = await store.claimInvestigation(principal,{request_id:randomUUID(),case_id:changed.case_id});
  await store.review({...other,reviewer:true},{request_id:randomUUID(),case_id:changed.case_id,expected_revision:1,review_state:'archived',explanation:'Manual decision'});
  await assert.rejects(store.finishInvestigation(principal,'complete',{...finish,request_id:randomUUID(),investigation_id:competing.investigation_id}),{code:'REVISION_CONFLICT'});
  const automatic = () => store.claimInvestigation(principal,{request_id:randomUUID(),component:'hermes'});
  const claims = await Promise.all([automatic(),automatic()]);
  assert.deepEqual(claims.map(job=>job.state).sort(),['no_work','running']);
  const failedWork = claims.find(job=>job.state==='running');
  assert.equal(failedWork.case_id,second.case_id);
  assert.equal((await automatic()).state,'no_work');
  const fresh = await store.report(principal,{...input,request_id:randomUUID()},noEvidence);
  await store.finishInvestigation(principal,'fail',{request_id:randomUUID(),investigation_id:failedWork.investigation_id});
  assert.equal((await automatic()).case_id,fresh.case_id);
  const retry = await automatic();
  assert.equal(retry.case_id,second.case_id);
  assert.notEqual(retry.investigation_id,failedWork.investigation_id);
  const observationFor=(actor,name,replaces)=>store.report(actor,{request_id:randomUUID(),observation:{...input.observation,
   operation:name,...(replaces?{supersedes_report_id:replaces.report_id}:{})}},noEvidence);
  const before=await observationFor(principal,'original observation');
  const after=await observationFor(principal,'corrected observation',{report_id:before.report_id.toUpperCase()});
  const ambiguous=await observationFor(principal,'two distinct corrections');
  await observationFor(principal,'first correction',ambiguous);await observationFor(principal,'second correction',ambiguous);
  const foreignOriginal=await observationFor(principal,'different source actor');
  await observationFor({...principal,actorId:'codex:second-actor'},'unrelated correction',foreignOriginal);
  const corrections={request_id:randomUUID(),case_ids:[before.case_id,ambiguous.case_id,foreignOriginal.case_id]};
  await assert.rejects(store.settleSourceCorrections(principal,corrections),{code:'FORBIDDEN'});
  assert.equal((await store.settleSourceCorrections(service,corrections)).completed,1);
  assert.equal((await store.settleSourceCorrections(service,corrections)).replayed,true);
  assert.equal((await store.settleSourceCorrections(service,{...corrections,request_id:randomUUID()})).completed,0);
  const updated=await store.getWithInvestigation(principal,{case_id:before.case_id});
  assert.equal(updated.investigation.result.verdict,'superseded');
  assert.equal(updated.investigation.result.evidence[0].source,'bug-hunt:successor:'+after.case_id);
  assert.equal((await store.readInvestigationCard(service,{case_id:before.case_id})).hints.has_correction,true);
  await store.review({...principal,reviewer:true},{request_id:randomUUID(),case_id:after.case_id,expected_revision:1,review_state:'archived',explanation:'Withdraw fixture correction'});
  assert.equal((await store.getWithInvestigation(principal,{case_id:before.case_id})).investigation.state,'failed');
  const late=await observationFor(principal,'late second correction source');
  await observationFor(principal,'first accepted correction',late);
  const completeLate=()=>store.settleSourceCorrections(service,{request_id:randomUUID(),case_ids:[late.case_id]});
  assert.equal((await completeLate()).completed,1);
  await observationFor(principal,'independent later correction',late);
  assert.equal((await store.getWithInvestigation(principal,{case_id:late.case_id})).investigation.state,'failed');
  assert.equal((await completeLate()).completed,0);
  const markers=[];
  for(const label of ['group-one','group-two']){
   const confirmed=await observationFor(principal,label);
   const claim=await store.claimInvestigation(service,{request_id:randomUUID(),case_id:confirmed.case_id});
   await store.finishInvestigation(service,'complete',{request_id:randomUUID(),investigation_id:claim.investigation_id,result});
   markers.push(confirmed.case_id);
  }
  const groupedOld=await observationFor(principal,'withdrawn source in first group');
  const groupedNew=await observationFor(principal,'successor in second group',groupedOld);
  const groups=[randomUUID(),randomUUID()];
  for(const [i,member] of [groupedOld,groupedNew].entries()){
   await owner.query('INSERT INTO observation_group(id,installation_id,owner_id) VALUES($1,$2,$3)',[groups[i],installationId,principal.ownerId]);
   for(const id of [markers[i],member.case_id])await owner.query("INSERT INTO group_membership(installation_id,owner_id,case_id,group_id,method) VALUES($1,$2,$3,$4,'manual')",[installationId,principal.ownerId,id,groups[i]]);
  }
  assert.equal((await store.settleSourceCorrections(service,{request_id:randomUUID(),case_ids:[groupedOld.case_id]})).completed,1);
  const membersOf=async group=>(await store.operatorProblems(reviewer,{action:'problem-cases',problem_id:group})).items.map(c=>c.id);
  assert.deepEqual((await membersOf(groups[0])).sort(),[markers[0],groupedOld.case_id].sort());
  assert.deepEqual((await membersOf(groups[1])).sort(),[markers[1],groupedNew.case_id].sort());
  const nextCheck=await store.claimInvestigation(service,{request_id:randomUUID(),case_id:groupedNew.case_id});
  await store.finishInvestigation(service,'complete',{request_id:randomUUID(),investigation_id:nextCheck.investigation_id,result});
  assert.deepEqual((await membersOf(groups[1])).sort(),[markers[1],groupedNew.case_id,groupedOld.case_id].sort());
  assert.deepEqual((await membersOf(groups[0])).sort(),[markers[0],groupedOld.case_id].sort());
  const retired=await observationFor(principal,'removed fixture component');
  const retirementJob=await store.claimInvestigation(service,{request_id:randomUUID(),batch_id:randomUUID(),case_id:retired.case_id});
  const retirement={verdict:'obsolete',description:'The fixture component was withdrawn.',scope:{commit_sha:'b'.repeat(40),deployment_revision:'DEV@'+'b'.repeat(40)},
   evidence:['operator:installed-component-inventory','git:retirement:'+'b'.repeat(40)].map(source=>({source,fact:'The fixture operation was removed.',observed_at:'2026-11-18T00:00:00Z'}))};
  retirement.evidence[0].fact=JSON.stringify({case_id:retired.case_id,revision:1,installation_id:installationId,component:'hermes',environment:'DEV',
   source_sha:'b'.repeat(40),removal_sha:'b'.repeat(40),component_installed:false,operation_hash:createHash('sha256').update(JSON.stringify('removed fixture component')).digest('hex')});
  const completeRetirement=result=>store.finishInvestigation(service,'complete',{request_id:randomUUID(),investigation_id:retirementJob.investigation_id,result});
  await assert.rejects(completeRetirement({...retirement,verdict:'superseded'}),{code:'INVALID_ARGUMENT'});
  await assert.rejects(completeRetirement({...retirement,evidence:retirement.evidence.slice(0,1)}),{code:'INVALID_ARGUMENT'});
  await assert.rejects(completeRetirement({...retirement,evidence:[{...retirement.evidence[0],fact:retirement.evidence[0].fact.replace(retired.case_id,randomUUID())},retirement.evidence[1]]}),{code:'INVALID_ARGUMENT'});
  await assert.rejects(completeRetirement(retirement),{code:'INVALID_ARGUMENT'});
  const sealSource='operator:retirement-attestation:v1';
  const seal=createHmac('sha256',options.cursorKey).update(canonical([sealSource,installationId,retired.case_id,1,retirement])).digest('hex');
  retirement.evidence.push({source:sealSource,fact:seal,observed_at:retirement.evidence[0].observed_at});
  await assert.rejects(completeRetirement({...retirement,description:'Altered statement'}),{code:'INVALID_ARGUMENT'});
  assert.equal((await completeRetirement(retirement)).state,'completed');
  const deferred=await store.readInvestigationCard(service,{case_id:once.case_id});
  assert.equal(deferred.investigation.id,submitted.investigation_id);
  const checkedAfterUnknown=await store.claimInvestigation(service,{case_id:once.case_id,request_id:randomUUID(),batch_id:randomUUID(),
   expected_case_revision:deferred.case.revision,current_check:{representative:once.case_id,proof_hash:"b".repeat(64),commit_sha:currentCommit}});
  assert.equal(checkedAfterUnknown.state,"running");
  await assert.rejects(store.markInvestigationDispatch(service,{request_id:randomUUID(),
   investigation_id:checkedAfterUnknown.investigation_id}),{code:"REVISION_CONFLICT"});
  await store.finishInvestigation(service,"fail",{request_id:randomUUID(),investigation_id:checkedAfterUnknown.investigation_id});
  assert.equal((await store.readInvestigationCard(service,{case_id:once.case_id})).investigation.check_only,true);
  assert.equal((await store.claimInvestigation(service,{request_id:randomUUID(),case_id:once.case_id})).state,"no_work");
  const mixedReport={...input.observation,title:"DEV и RELEASE",operation:"check merged bundle"};
  const mixedCase=await store.report(principal,{request_id:randomUUID(),observation:mixedReport},noEvidence);
  const mixedId=mixedCase.case_id;
  const mixedRead=()=>store.readInvestigationCard(service,{case_id:mixedId});
  const previousBinding=(await mixedRead()).hints.review.binding;
  const provenance={case_id:mixedId,environment:"DEV",operation_hash:createHash("sha256").update(canonical(mixedReport.operation)).digest("hex")};
  const observed_at=new Date().toISOString();
  const mixedProof={...shared,check_id:randomUUID(),covered:[{id:mixedId,revision:1,binding:previousBinding}],
   result:{...shared.result,evidence:[
    {source:"fixture",observed_at,fact:JSON.stringify({...provenance,fact:"measured"})},
    {source:"operator:verified-target",observed_at,fact:JSON.stringify({...provenance,binding:previousBinding,source:"fixture"})}]}};
  assert.equal((await applyCurrentCheck(invokeCurrent,mixedProof,currentInstallation)).completed,1);
  await store.review(reviewer,{request_id:randomUUID(),case_id:mixedId,expected_revision:1,review_state:"triaged",explanation:"Seen"});
  const viewedMixed=await mixedRead();
  assert.equal(viewedMixed.hints.review.previous_binding,previousBinding);
  assert.notEqual(viewedMixed.hints.review.binding,previousBinding);
  const plannedMixed=async version=>snapshotQueue(async op=>op==="list"?{items:[viewedMixed.case]}:viewedMixed,new Date(),undefined,
   {environment:"DEV",components:{hermes:version}});
  assert.equal((await plannedMixed(currentCommit)).review_sets.length,0);
  assert.equal((await plannedMixed("9".repeat(40))).review_sets.length,1);
  await assert.rejects(applyCurrentCheck(invokeCurrent,mixedProof,currentInstallation),/SCOPE_CHANGED/);
  // Установка в побочном условии не подменяет источник проверяемой операции.
  const indirect={...input.observation,operation:"local repositories check",observed:"Stopped before RELEASE"};
  const {case_id:indirectId}=await store.report(principal,{request_id:randomUUID(),observation:indirect},noEvidence);
  const indirectRead=()=>store.readInvestigationCard(service,{case_id:indirectId});
  const indirectCard=await indirectRead();
  assert.equal(indirectCard.hints.review.observed_target_hint,"RELEASE");
  const attested=(base,operation=indirect.operation)=>{
   const binding=base.hints.review.binding;
   const ref={case_id:indirectId,environment:"DEV",operation_hash:createHash("sha256").update(canonical(operation)).digest("hex")};
   return {...shared,check_id:randomUUID(),covered:[{id:indirectId,binding,revision:base.case.revision,
      ...(base.investigation.id?{previous_investigation_id:base.investigation.id}:{})}],
    result:{...shared.result,scope:{commit_sha:currentCommit,deployment_revision:"DEV@"+currentCommit},
     evidence:[{source:"fixture",observed_at,fact:JSON.stringify({...ref,fact:"measured local checkout"})},
      {source:"operator:verified-target",observed_at,fact:JSON.stringify({...ref,binding,source:"fixture"})}]}};
  };
  const direct=attested(indirectCard);
  const conflict=attested(indirectCard);
  conflict.result.scope.deployment_revision="RELEASE@"+currentCommit;
  await assert.rejects(applyCurrentCheck(invokeCurrent,conflict,currentInstallation),/CURRENT_CHECK_INVALID/);
  await assert.rejects(applyCurrentCheck(invokeCurrent,{...direct,result:shared.result},currentInstallation),/SCOPE_CHANGED/);
  // Ошибочный хеш операции отбрасывает сервер, даже если клиент выполнил предварительную сверку.
  await assert.rejects(applyCurrentCheck(invokeCurrent,attested(indirectCard,"other operation"),currentInstallation),{code:"INVALID_ARGUMENT"});
  assert.equal((await indirectRead()).investigation.state,indirectCard.investigation.state);
  assert.equal((await applyCurrentCheck(invokeCurrent,direct,currentInstallation)).completed,1);
  const boundCard=await indirectRead();
  assert.equal((await applyCurrentCheck(invokeCurrent,attested(boundCard),currentInstallation)).completed,0);
  await store.review(reviewer,{request_id:randomUUID(),case_id:indirectId,expected_revision:1,review_state:"triaged",explanation:"Seen"});
  const reviewedIndirect=await indirectRead();
  const indirectPlan=version=>snapshotQueue(async op=>op==="list"?{items:[reviewedIndirect.case]}:reviewedIndirect,
   new Date(),undefined,{environment:"DEV",components:{hermes:version}});
  assert.equal((await indirectPlan(currentCommit)).review_sets.length,0);
  assert.equal((await indirectPlan("9".repeat(40))).review_sets.length,1);
  // Проверяем внешний клиент отдельно от версии установки, в которую записано наблюдение.
  const ext=await observationFor(principal,"external fixture client");
  const toolCard=await store.readInvestigationCard(service,{case_id:ext.case_id});
  const publishTool=(digit,previous_investigation_id,release=digit)=>{
   const sha256=digit.repeat(64),version="fixture/"+release;
   const scope={component_version:version,deployment_revision:"DEV@tool:fixture:"+sha256};
   return applyCurrentCheck(invokeCurrent,{check_id:randomUUID(),component:"hermes",environment:"DEV",tool:"fixture",
    covered:[{id:ext.case_id,revision:1,binding:toolCard.hints.review.binding,...(previous_investigation_id?{previous_investigation_id}:{})}],
    result:{...result,scope}},{environment:"DEV",components:{},tools:{fixture:{version,sha256}}});
  };
  assert.equal((await publishTool("1")).completed,1);
  const externalFinding=(await store.readInvestigationCard(service,{case_id:ext.case_id})).investigation;
  assert.equal(externalFinding.result.scope.commit_sha,undefined);
  assert.equal((await publishTool("1",externalFinding.id)).unavailable,1);
  assert.equal((await publishTool("1",externalFinding.id,"2")).completed,1);
  const newer=(await store.readInvestigationCard(service,{case_id:ext.case_id})).investigation;
  assert.equal((await publishTool("2",newer.id)).completed,1);
  const telegramCase=await observationFor(principal,"Telegram input snapshot");
  const telegramDetail=()=>store.readInvestigationCard(service,{case_id:telegramCase.case_id});
  const telegramCard=await telegramDetail();
  const telegramInstall={...currentInstallation,payloads:{hermes:"/opt/brai-components/dev/hermes/"+"a".repeat(64)}};
  const telegramProof=previous=>({...shared,check_id:randomUUID(),
   covered:[{id:telegramCase.case_id,revision:1,binding:telegramCard.hints.review.binding,...(previous?{previous_investigation_id:previous}:{})}],
   result:{...result,verdict:"fixed",evidence:[{...result.evidence[0],source:delayedSnapshot}],
    scope:{commit_sha:currentCommit,deployment_revision:telegramRevision(telegramInstall)}}});
  const telegramPlan=async()=>{
   const card=await telegramDetail();
   return (await snapshotQueue(async op=>op==="list"?{items:[card.case]}:card,new Date(),undefined,telegramInstall)).review_sets;
  };
  const firstReceipt=telegramProof();
  assert.equal((await applyCurrentCheck(invokeCurrent,firstReceipt,telegramInstall)).completed,1);
  const firstInput=(await telegramDetail()).investigation.id;
  assert.equal((await telegramPlan()).length,0);
  assert.equal((await applyCurrentCheck(invokeCurrent,telegramProof(firstInput),telegramInstall)).unavailable,1);
  telegramInstall.payloads.hermes="/opt/brai-components/dev/hermes/"+"b".repeat(64);
  assert.equal((await telegramPlan()).length,1);
  await assert.rejects(applyCurrentCheck(invokeCurrent,firstReceipt,telegramInstall),/CURRENT_CHECK_INVALID/);
  assert.equal((await applyCurrentCheck(invokeCurrent,telegramProof(firstInput),telegramInstall)).completed,1);
  assert.equal((await telegramPlan()).length,0);
  // Одинаковый SHA не означает, что осталась та же сборка SDK.
  const sdkCase=await observationFor(principal,"SDK generation");
  const sdkDetail=()=>store.readInvestigationCard(service,{case_id:sdkCase.case_id});
  const sdkCard=await sdkDetail();
  const sdkInstall={...currentInstallation,native_admission:{commit:currentCommit,receipt:"a".repeat(64),
   generation:"b".repeat(64),observed_at:"2026-01-01T00:00:00Z",platform:{
    key:"e".repeat(64),patch:"f".repeat(64),receipt:"3".repeat(64),engine:"2".repeat(40)}}};
  const verifySdk=previous_investigation_id=>applyCurrentCheck(invokeCurrent,{check_id:randomUUID(),
   component:"hermes",environment:"DEV",commit_sha:currentCommit,
   covered:[{id:sdkCase.case_id,revision:1,binding:sdkCard.hints.review.binding,...(previous_investigation_id?{previous_investigation_id}:{})}],
   result:{...result,verdict:"fixed",scope:{commit_sha:currentCommit,deployment_revision:platformRevision(sdkInstall)}}},sdkInstall);
  assert.equal((await verifySdk()).completed,1);
  const firstSdk=(await sdkDetail()).investigation;
  assert.equal((await verifySdk(firstSdk.id)).unavailable,1);
  sdkInstall.native_admission.generation="9".repeat(64);
  assert.equal((await verifySdk(firstSdk.id)).completed,1);
  const secondSdk=(await sdkDetail()).investigation;
  assert.notEqual(secondSdk.id,firstSdk.id);
  assert.equal(secondSdk.result.scope.deployment_revision,platformRevision(sdkInstall));
  assert.equal((await verifySdk(secondSdk.id)).unavailable,1);
  // В прежней версии ссылка Диалогов указывает на check_id. После объединения работоспособны обе ссылки.
  const dialogueCheck=async (operation,fact)=>{
   const item=await store.report(principal,{request_id:randomUUID(),observation:{...input.observation,
    title:"DEV Dialogues "+operation,component_id:"dialogues",operation}},noEvidence);
   const card=await store.readInvestigationCard(service,{case_id:item.case_id});
   const check={...shared,component:"dialogues",check_id:randomUUID(),
    result:{...shared.result,evidence:[{...result.evidence[0],source:"dialogues:mcp:readonly-unknown-outcome",fact}]},
    covered:[{id:item.case_id,revision:card.case.revision,binding:card.hints.review.binding}]};
   assert.equal((await applyCurrentCheck(invokeCurrent,check,{environment:"DEV",components:{dialogues:currentCommit}})).completed,1);
   return check.check_id;
  };
  const firstLink=await dialogueCheck("snapshot","Same observed read failure");
  assert.equal((await store.problemTask(reviewer,{problem_id:firstLink})).problem_id,firstLink);
  const otherLink=await dialogueCheck("history","Same observed read failure");
  const separate=await dialogueCheck("page","A different read failure");
  const readTask=await store.problemTask(reviewer,{problem_id:firstLink});
  assert.equal((await store.problemTask(reviewer,{problem_id:otherLink})).task_id,readTask.task_id);
  assert.notEqual((await store.problemTask(reviewer,{problem_id:separate})).task_id,readTask.task_id);
  for(const problem_id of [firstLink,otherLink]){
   const {items}=await store.operatorProblems(reviewer,{action:"problem-cases",problem_id});
   assert.equal(items.length,2);
   for(const item of items)assert.equal((await store.readProblemFinding(reviewer,
    {problem_id,investigation_id:item.investigation_id})).id,item.investigation_id);
  }
  // Старое подтверждение относилось к оператору, но имело SHA приложения.
  const oldJournal=await store.report(principal,{request_id:randomUUID(),observation:{title:"Local fixture",
   component_id:"agent",operation:"unit test",expected:"ok",observed:"mode error"}},noEvidence);
  const oldCard=await store.readInvestigationCard(service,{case_id:oldJournal.case_id});
  const journalProof={...shared,component:"agent",check_id:randomUUID(),
   result:{...shared.result,evidence:[{...result.evidence[0],source:"functional-check:dev:mixed-ordinary"}]},
   covered:[{id:oldCard.case.id,revision:oldCard.case.revision,binding:oldCard.hints.review.binding}]};
  assert.equal((await applyCurrentCheck(invokeCurrent,journalProof,{environment:"DEV",components:{agent:currentCommit}})).completed,1);
  const newJournal=await store.report(principal,{request_id:randomUUID(),observation:{component_id:'agent',title:'DEV smoke',
   operation:'python3 -B -m unittest test_mixed_ordinary',error_code:'UNPROTECTED_FILE',
   expected:'umask 0002: test_mixed_ordinary OK',observed:'umask 0002: compose.json UNPROTECTED_FILE'}},noEvidence);
  const journalIds=[oldJournal.case_id,newJournal.case_id];
  const listJournal=(op,args)=>op==="list"?store.listInvestigationQueue(service,args):invokeCurrent(op,args);
  const live={environment:'DEV',components:{agent:currentCommit},tools:{'brai-dev-mixed':{sha256:'d'.repeat(64),version:'fixture'}}};
  const planJournal=async()=> (await snapshotQueue(listJournal,new Date(),journalIds,live)).review_sets;
  const {executeFunctionalReviews}=await import('../../dist/functional-review.js');
  const journalPlan=await planJournal();
  assert.equal(journalPlan.flatMap(g=>g.members).length,2);
  const runJournal=await executeFunctionalReviews(listJournal,journalPlan,live,async()=>({
   verdict:'confirmed',fact:'UMASK of compose.json',description:'fixture permissions'}));
  assert.deepEqual(runJournal,{completed:2,executed:1,checked:1,failed:0});
  live.components.agent='e'.repeat(40);
  assert.deepEqual(await planJournal(),[]);
  const journalProblems=(await store.operatorProblems(reviewer,{action:'problems',limit:100})).items;
  const journalProblem=journalProblems.find(p=>p.title==='DEV smoke');
  assert.equal(journalProblem?.member_count,2);
  const reports=(await store.operatorProblems(reviewer,{action:'problem-cases',problem_id:journalProblem.id})).items;
  assert.deepEqual(new Set(reports.map(c=>c.id)),new Set(journalIds));
  assert.equal(new Set(reports.map(c=>c.investigation_id)).size,2);
  assert.ok((await store.problemTask(reviewer,{problem_id:journalProblem.id})).task_id);
  // Перепроверка той же причины обновляет поручение, сохраняя адрес одиночной проблемы.
  const single=await store.report(principal,{request_id:randomUUID(),observation:{...input.observation,
   title:"DEV continuity",operation:"repeat single check"}},noEvidence);
  const singleCheck=async (digit,source)=>{
   const detail=await invokeCurrent("get",{case_id:single.case_id});
   const commit_sha=digit.repeat(40),check_id=randomUUID();
   const check={...shared,check_id,commit_sha,result:{...shared.result,verdict:"confirmed",scope:{commit_sha},
    evidence:[{...result.evidence[0],source}]},covered:[{id:single.case_id,revision:1,binding:detail.hints.review.binding,
     ...(detail.investigation.id?{previous_investigation_id:detail.investigation.id}:{})}]};
   assert.equal((await applyCurrentCheck(invokeCurrent,check,{environment:"DEV",components:{hermes:commit_sha}})).completed,1);
   return check_id;
  };
  const firstAddress=await singleCheck("a","functional-check:single");
  const beforeTask=await store.problemTask(reviewer,{problem_id:firstAddress});
  const nextAddress=await singleCheck("b","functional-check:single");
  const afterTask=await store.problemTask(reviewer,{problem_id:firstAddress});
  assert.notEqual(beforeTask.task_id,afterTask.task_id);
  assert.equal((await store.problemTask(reviewer,{problem_id:nextAddress})).problem_id,firstAddress);
  const registeredSource="hermes:telegram:prepared-voice-join";
  const getSingle=async()=> (await store.operatorProblems(reviewer,{action:'problems',limit:100})).items.find(x=>x.title==="DEV continuity").id;
  await singleCheck("d",registeredSource);
  const builtinAddress=await getSingle();
  await singleCheck("e",registeredSource);
  assert.equal(await getSingle(),builtinAddress);
  assert.equal((await store.problemTask(reviewer,{problem_id:builtinAddress})).problem_id,builtinAddress);
  const changedAddress=await singleCheck("c","functional-check:different");
  assert.equal((await store.problemTask(reviewer,{problem_id:changedAddress})).problem_id,changedAddress);
  await assert.rejects(store.problemTask(reviewer,{problem_id:firstAddress}),{code:"NOT_FOUND"});

  // У части исходных сообщений нет компонента. Квитанция связывает конкретную операцию с версией.
  const routeInputs=[];
  for(const component_id of ['dialogues','unknown']){
   const observation={title:'MCP',operation:'dialogues_exchange input',component_id,observed:'HTTP 503',expected:'stored'};
   const row=await store.report(principal,{request_id:randomUUID(),observation},noEvidence);
   const {hints}=await invokeCurrent('get',{case_id:row.case_id});
   routeInputs.push({id:row.case_id,revision:1,binding:hints.review.binding,
    ...(component_id==='unknown'?{reported_component:component_id}:{})});
  }
  const routeCheck={...shared,component:'dialogues',check_id:randomUUID(),covered:routeInputs,
   result:{...shared.result,verdict:'fixed',scope:{commit_sha:currentCommit,deployment_revision:'DEV@'+currentCommit}}};
  const routeInstallation={environment:'DEV',components:{dialogues:currentCommit}};
  assert.equal((await applyCurrentCheck(invokeCurrent,routeCheck,routeInstallation)).completed,2);
  const linked=await invokeCurrent('get',{case_id:routeInputs[1].id});
  assert.equal(linked.case.component_id,'unknown');
  assert.equal(JSON.parse(linked.investigation.result.evidence.at(-1).fact).checked_component,'dialogues');
  assert.equal((await applyCurrentCheck(invokeCurrent,routeCheck,routeInstallation)).reused,2);

  const nextCommit='e'.repeat(40);
  const retryCheck={...routeCheck,check_id:randomUUID(),commit_sha:nextCommit,covered:[{
   ...routeInputs[1],previous_investigation_id:linked.investigation.id}],
   result:{...routeCheck.result,scope:{commit_sha:nextCommit,deployment_revision:'DEV@'+nextCommit}}};
  const installedNext={environment:'DEV',components:{dialogues:nextCommit}};
  const interrupt=async(op,args)=>{
   if(op!=='investigation_complete')return invokeCurrent(op,args);
   await store.finishInvestigation(service,'fail',{request_id:randomUUID(),investigation_id:args.investigation_id});
   throw Error('interruption');
  };
  await assert.rejects(applyCurrentCheck(interrupt,retryCheck,installedNext),/interruption/);
  const missing=await snapshotQueue(async(op,args)=>op==='list'?{items:[linked.case]}:invokeCurrent(op,args),
   new Date(),undefined,installedNext,[]);
  assert.equal(missing.review_sets[0].members[0].previous_investigation_id,linked.investigation.id);
  const retryPlan=await snapshotQueue(async(op,args)=>op==='list'?{items:[linked.case]}:invokeCurrent(op,args),
   new Date(),undefined,installedNext,[retryCheck]);
  assert.equal(reviewEvidence(retryPlan.review_sets,installedNext,[retryCheck]).selected.size,1);
  assert.equal((await applyCurrentCheck(invokeCurrent,retryCheck,installedNext)).completed,1);
  // Ключ report и версия программы сверяются независимо от названия группы.
  const {replayTaskTrace,taskRef,taskFamily}=await import('../../dist/task-replay.js');
  const bb={version:"BB fixture",sha256:'c'.repeat(64)};
  const bbInstallation={environment:"DEV",components:{},tools:{bb}};
  const bbTrace={check_id:randomUUID(),component:"bb",tool:"bb",environment:"DEV",covered:[],
   result:{scope:{component_version:bb.version,deployment_revision:'DEV@tool:bb:'+bb.sha256}},
   trace:{operation:taskFamily,active_since:'2026-11-01T00:00:00Z',witnesses:[]}};
  for(const component_id of ['bb','unknown']){
   const observation={title:'BB',operation:'bb thread background-tasks stop',component_id,
    observed:'HTTP 404, running',expected:'stopped'};
   const key=randomUUID();
   const {case_id:id}=await store.report(principal,{request_id:key,observation},noEvidence);
   const {hints}=await invokeCurrent('get',{case_id:id});
   assert.equal(hints.review.report_ref,taskRef(key));
   bbTrace.covered.push({id,revision:1,binding:hints.review.binding,...(component_id==='unknown'?{reported_component:component_id}:{})});
   const path=['running','background_task_not_running','running'].map((state,i)=>({state,at:'2026-11-02T00:00:0'+i+'Z',seq:i+1,task:taskRef(id)}));
   bbTrace.trace.witnesses.push({id,report:taskRef(key),reported_at:'2026-11-03T00:00:00Z',tasks:[path]});
  }
  const taskCheck=replayTaskTrace(bbTrace);
  const wrong=structuredClone(taskCheck);
  wrong.covered[1].report_ref=taskRef('unrelated');
  await assert.rejects(applyCurrentCheck(invokeCurrent,wrong,bbInstallation),/SCOPE_CHANGED/);
  // Повтор старого report в BB не сдвигает время исходной регистрации.
  const earlier=async(op,args)=>{
   if(op!=="get")assert.fail("must reject the entire set before claiming");
   const row=await invokeCurrent(op,args);
   if(args.case_id===taskCheck.covered[1].id)row.hints.review.registered_at='2026-11-02T00:00:01Z';
   return row;
  };
  await assert.rejects(applyCurrentCheck(earlier,taskCheck,bbInstallation),/SCOPE_CHANGED/);
  assert.equal((await applyCurrentCheck(invokeCurrent,taskCheck,bbInstallation)).completed,2);
  assert.equal((await applyCurrentCheck(invokeCurrent,taskCheck,bbInstallation)).reused,2);
  const taskIds=[];
  for(const m of taskCheck.covered){
   const card=await invokeCurrent('get',{case_id:m.id});
   assert.equal(card.investigation.result.verdict,'confirmed');
   taskIds.push((await store.remediation(reviewer,{action:'prepare',request_id:randomUUID(),case_id:m.id,
    investigation_id:card.investigation.id})).task_id);
  }
  assert.equal(taskIds[0],taskIds[1]);
 } finally {await Promise.all([owner.end(),app.end()]);}
});
