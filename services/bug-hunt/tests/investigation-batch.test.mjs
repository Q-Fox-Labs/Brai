// ABOUTME: Проверяет границы снимка очереди и параллельное выполнение расследований.
// ABOUTME: Использует поддельные MCP и модель, без обращения к DEV и провайдеру.
import test from "node:test";
import assert from "node:assert/strict";
import {diagnosticWindows,expectedReportRejection,runBatch,snapshotQueue} from "../dist/investigation-batch.js";

const fixed={verdict:"fixed",description:"Known issue",scope:{commit_sha:"test"},evidence:[]};
const facts={component:"hermes",facts:[]};

test("snapshot reads each page with the same cutoff and preserves an event window",async()=>{
 const at=new Date("2026-11-18T18:00:00.999Z");
 const early="2026-11-16T00:00:00.000Z";
 const card=(id,component="hermes")=>({id,component_id:component,revision:1,owner_id:"owner",installation_id:"installation",registered_at:"2026-11-17T01:02:03.001Z",review_state:"new"});
 const read=[];
 const call=async (tool,input)=>{
  if (tool==="list") {
   read.push(input.filters.registered_to);
   return input.cursor?{items:[card("b","nats"),card("c")],next_cursor:null}:{items:[card("a")],next_cursor:"second"};
  }
  const id=input.case_id;
  return {case:card(id),report:{observation:{component_id:"hermes",client_occurred_at:early}},
   investigation:{state:id==="c"?"outcome_unknown":"pending",applicability:"none"}};
 };
 const snapshot=await snapshotQueue(call,at);
 assert.deepEqual(read,[at.toISOString(),at.toISOString()]);
 assert.equal(snapshot.examined,3);
 assert.equal(snapshot.outcome_unknown,1);
 assert.deepEqual(snapshot.candidates.map(card=>card.id),["a","b"]);
 assert.deepEqual(diagnosticWindows(snapshot),[
  {id:"a",component:"hermes",since:"2026-11-16T00:00:00Z",until:"2026-11-17T01:02:03Z"},
  {id:"b",component:"nats",since:"2026-11-16T00:00:00Z",until:"2026-11-17T01:02:03Z"},
 ]);
});

test("batch bounds model overlap, handles exact repeats and leaves unknown outcomes alone",async()=>{
 const candidates=[
  {id:"a",signature:"same"},{id:"repeat",signature:"same"},{id:"b"},{id:"c"},
  {id:"unsupported",component:"nats"},{id:"read-failed",component:"agent"},{id:"unknown",component:"unknown"},{id:"changed"},
 ].map(card=>({revision:1,component:"hermes",...card}));
 const snapshot={as_of:"now",examined:candidates.length+1,candidates,outcome_unknown:1};
 const known=new Set();
 const completed=[];
 const started=[];
 let providerChecks=0;
 let bothStarted;
 const paired=new Promise(resolve=>{bothStarted=resolve;});
 const call=async (operation,args)=>{
  const id=args.case_id;
  if (operation==="get") return {case:{id,revision:id==="changed"?2:1,review_state:"new",owner_id:"owner"},
   report:{observation:id==="unknown"?{}:{title:"Safe description"}},
   investigation:{state:"pending",applicability:known.has(id)?"exact":"none",result:known.has(id)?fixed:undefined}};
  if (operation==="investigation_claim") {
   return {state:"running",replayed:false,investigation_id:id,case_revision:1,projection:id==="unknown"?null:"safe technical details"};
  }
  if(operation==="investigation_fail" && args.investigation_id==="unknown")return {state:"failed"};
  if (operation==="investigation_complete") {
   completed.push([args.investigation_id,args.result]);
   return {state:"completed"};
  }
  throw Error("unexpected "+operation);
 };
 const sources={diagnostics:{a:facts,b:facts,c:facts},components_without_reader:["nats","unknown"],failed_components:["agent"]};
 const outcome=await runBatch(call,snapshot,sources,2,async()=>{providerChecks++;return null;},async (job,diagnostic,onDispatch)=>{
  onDispatch();
  const id=job.investigation_id;
  started.push(id);
  if (started.length===2) bothStarted();
  await paired;
  if (id==="a") {
   known.add("repeat");
   return "completed";
  }
  if (id==="b") throw Error("unknown model outcome");
  if (id==="unsupported" || id==="read-failed") {
   assert.equal(diagnostic.unavailable,id==="unsupported"?"no_reader":"read_failed");
   assert.ok(!("facts" in diagnostic));
   return "completed";
  }
  return "failed";
 });
 assert.deepEqual(started.slice().sort(),["a","b","c","read-failed","unsupported"]);
 assert.deepEqual(completed.map(([id])=>id).sort(),["repeat"]);
 assert.ok(providerChecks>1);
 assert.deepEqual(outcome,{as_of:"now",examined:9,candidates:8,reused:1,completed:3,completed_without_diagnostics:2,failed:2,skipped:1,unresolved:2,blocked:0,model_started:5,model_peak:2,blocked_code:null});
});


test("a shared authorization block leaves model work unclaimed and reports the cause once",async()=>{
 const caseFor=id=>({id,revision:1,review_state:"new",owner_id:"owner"});
 const entries=["a","b","known"];
 const snapshot={as_of:"now",examined:entries.length,candidates:entries.map(id=>({id,revision:1,component:"hermes",known:id==="known"}))};
 const claims=[];
 let providerChecks=0;
 const call=async (operation,args)=>{
  const id=args.case_id;
  if (operation==="get") return {case:caseFor(id),report:{observation:{title:"Safe description"}},
   investigation:{state:"pending",applicability:id==="known"?"exact":"none",result:id==="known"?fixed:undefined}};
  if (operation==="investigation_claim") {
   claims.push(id);
   return {state:"running",replayed:false,investigation_id:id,case_revision:1};
  }
  assert.equal(operation,"investigation_complete");
  assert.deepEqual(args.result,fixed);
  return {state:"completed"};
 };
 const outcome=await runBatch(call,snapshot,{diagnostics:{},components_without_reader:[],failed_components:[]},2,
  async()=>{providerChecks++;return "OWNER_OUTCOME_UNKNOWN";},
  async()=>assert.fail("no model should run"));
 assert.equal(providerChecks,1);
 assert.deepEqual(claims,["known"]);
 assert.equal(outcome.blocked,2);
 assert.equal(outcome.blocked_code,"OWNER_OUTCOME_UNKNOWN");
 assert.equal(outcome.unresolved,0);
 assert.equal(outcome.reused,1);
});


test("loss of authorization mid-batch blocks the next claim",async()=>{
 const claims=[];
 const candidates=["first","later"].map(id=>({id,revision:1,component:"hermes"}));
 const call=async(operation,args)=>{
  if(operation==="get")return {case:{id:args.case_id,revision:1,review_state:"new",owner_id:"owner"},
   hints:{has_projection:true},investigation:{state:"pending",applicability:"none"}};
  assert.equal(operation,"investigation_claim");
  claims.push(args.case_id);
  return {state:"running",replayed:false,investigation_id:args.case_id,case_revision:1,projection:"safe"};
 };
 let checks=0;
 const outcome=await runBatch(call,{as_of:"now",examined:2,candidates},
  {diagnostics:{},components_without_reader:[],failed_components:[]},1,
  async()=>++checks===1 ? null : "OWNER_OUTCOME_UNKNOWN",async()=>"completed");
 assert.deepEqual(claims,["first"]);
 assert.equal(outcome.blocked,1);
 assert.equal(outcome.blocked_code,"OWNER_OUTCOME_UNKNOWN");
 assert.equal(outcome.completed,1);
});

test("a correlated versioned contract rejection is decided locally without a model dispatch",async()=>{
 const sha="a".repeat(40), at="2026-12-09T01:00:00Z";
 const observation={component_id:"bug-hunt",title:"Repeated registration",operation:"report",expected:"receipt",observed:"IDEMPOTENCY_CONFLICT"};
 const reference="c".repeat(64);
 const candidate={id:"card",component:"bug-hunt",contract_ref:reference,error_code:"IDEMPOTENCY_CONFLICT",correlation_id:"69ebce11-6571-43a4-b9b8-47014eac68ac",revision:1,since:at,until:at};
 assert.equal(diagnosticWindows({candidates:[candidate]})[0].contract_ref,reference);
 const event={count:1,commit_sha:sha,contract_ref:reference};
 const fact={unit:"brai-dev-bug-hunt",event_matches:{report_changed_payload_rejected:event}};
 const diagnostics={component:"bug-hunt",since:at,until:at,observed_at:at,current_scope:{commit_sha:sha},facts:[fact]};
 let completed;
 const call=async(op,input)=>{
  if(op==="get")return {case:{owner_id:"fixture-owner",revision:1,review_state:"new"},hints:{contract_ref:reference,has_projection:true},investigation:{state:"pending",applicability:"none"}};
  if(op==="investigation_claim")return {state:"running",case_revision:1,investigation_id:"job",projection:{}};
  if(op==="investigation_complete"){completed=input.result;return {state:"completed"};}
  assert.fail(op);
 };
 const counts=await runBatch(call,{candidates:[candidate]}, {diagnostics:{card:diagnostics},components_without_reader:[],failed_components:[]},1,
  ()=>assert.fail("no provider needed"),()=>assert.fail("no model needed"));
 assert.equal(counts.model_started,0);
 assert.equal(completed.verdict,"expected_behavior");
 assert.deepEqual(completed.scope,{commit_sha:sha});
 assert.equal(completed.evidence.length,1);
 assert.equal(expectedReportRejection(diagnostics,"d".repeat(64)),null);
 assert.equal(expectedReportRejection(diagnostics,reference,"f".repeat(40)),null);
 for(const changed of [{...diagnostics,current_scope:{commit_sha:"b".repeat(40)}},{...diagnostics,facts:[]},
  {...diagnostics,facts:[{...fact,unit:"brai-dev-web"}]},{...diagnostics,component:"web"}]) {
  assert.equal(expectedReportRejection(changed,reference),null);
 }
});

test("a historical open card waits for new operation evidence without another model call", async()=>{
 const at="2026-12-09T10:00:00Z", commit="a".repeat(40);
 const id="26cb1355-e745-48e3-931b-86b2d96f5951";
 const hints={has_projection:true,signature:null,client_occurred_at:null,error_code:"DATABASE_UNAVAILABLE",correlation_id:id};
 const card={id,revision:1,component_id:"dialogues",review_state:"new",registered_at:at};
 const finding={id:"previous",state:"processed",applicability:"investigated",result:{verdict:"insufficient_evidence",evidence:[]}};
 const claims=[];
 const call=async(op,input)=>{
  if(op==="list")return {items:[card],next_cursor:null};
  if(op==="get")return {case:card,hints,investigation:finding};
  assert.equal(op,"investigation_claim");
  claims.push(input);
  return {state:"running",case_revision:1,investigation_id:"new",projection:{text:"fixture"}};
 };
 const plan=await snapshotQueue(call,new Date("2026-12-10"),[id]);
 assert.equal(plan.candidates.length,1);
 const [window]=diagnosticWindows(plan);
 assert.equal(window.since,"1970-01-01T00:00:00Z");
 assert.equal(window.until,at);
 const facts={...window,current_scope:{commit_sha:commit},observed_at:at,facts:[]};
 const batch={diagnostics:{[id]:facts},components_without_reader:[],failed_components:[]};
 let checks=0;
 const run=()=>runBatch(call,plan,batch,1,async()=>{checks++;return null},async()=>"completed","batch");
 assert.equal((await run()).skipped,1);
 assert.equal(checks,0);
 const fact={event_matches:{"error_code+correlation_id+commit_sha":{count:1,commit_sha:commit}}};
 facts.facts.push(fact);
 assert.equal((await run()).completed,1);
 assert.equal(claims[0].previous_investigation_id,"previous");
 finding.result.evidence.push({source:"ansible:read_brai_bug_hunt_diagnostics",observed_at:at,fact:JSON.stringify({fact})});
 assert.equal((await run()).skipped,1);
 assert.equal(checks,1);
 facts.facts.push({...fact,unit:"other-fixture-unit"});
 assert.equal((await run()).completed,1);
 hints.reported_commit="b".repeat(40);
 assert.equal((await run()).skipped,1);
 facts.facts.push({unit:"verified-old-unit",event_matches:{"error_code+correlation_id+previous_commit":{count:1,commit_sha:hints.reported_commit}}});
 assert.equal((await run()).completed,1);
 finding.result.evidence.push({source:"ansible:read_brai_bug_hunt_diagnostics",observed_at:at,
  fact:JSON.stringify({fact:{unit:"verified-old-unit",event_matches:{"error_code+correlation_id+commit_sha":{count:1,commit_sha:hints.reported_commit}}}})});
 assert.equal((await run()).skipped,1);
 delete hints.correlation_id;
 assert.equal((await snapshotQueue(call,new Date(at))).candidates.length,0);
});

test("один запуск на связанные события с проверкой владельца, точного окна и версии каждой записи",async()=>{
 const sha="3".repeat(40),at="2026-12-16T00:00:00Z",component="dialogues";
 const installed={environment:"DEV",components:{dialogues:sha}};
 const candidates=["a","b","other","stale","shift","wrong","unmatched"].map((id,i)=>({
  id,component,revision:1,signature:id,since:at,until:at,error_code:"HTTP_503",
  correlation_id:"00000000-1111-2222-3333-44444444444"+i}));
 const snapshot={as_of:at,examined:candidates.length,candidates,review_sets:[{representative:"a",members:candidates}]};
 const diagnostics=Object.fromEntries(candidates.map(c=>[c.id,{component,since:c.id==="shift"?"other":at,until:at,
  observed_at:at,current_scope:{commit_sha:c.id==="stale"?"f".repeat(40):sha},
  facts:c.id==="unmatched"?[]:[{unit:"brai-dev-dialogues",event_matches:{"error_code+correlation_id+commit_sha":{commit_sha:sha,count:1}}}]}]));
 const call=async(op,{case_id:id})=>{
  const c=candidates.find(row=>row.id===id);
  if(op==="get")return {case:{id,component_id:component,revision:1,review_state:"new"},investigation:{state:"pending"},
   hints:{has_projection:true,correlation_id:c.correlation_id,error_code:c.error_code,
    review:{target:id==="wrong"?"RELEASE":"unspecified",owner_scope:id==="other"?"b":"a"}}};
  assert.equal(op,"investigation_claim");
  return {state:"running",case_id:id,case_revision:1,component,projection:{title:id},investigation_id:id};
 };
 const batches=[];
 const done=await runBatch(call,snapshot,{diagnostics,failed_components:[],components_without_reader:[]},
  1,async()=>null,()=>assert.fail(),"batch",installed,async(events,dispatch)=>{
   dispatch();batches.push(events.map(e=>e.job.case_id));
   return events.map(e=>e.job.case_id==="b"?"failed":"completed");
  });
 assert.deepEqual(batches,[["a","b"],["other"]]);
 const mixed=await runBatch(call,snapshot,{diagnostics,failed_components:[],components_without_reader:[]},
  1,()=>assert.fail(),()=>assert.fail(),"batch",{...installed,environment:"RELEASE"},()=>assert.fail());
 assert.equal(mixed.model_started,0);
 assert.equal(done.model_started,2);
 assert.equal(done.completed,2);
 assert.equal(done.failed,1);
 assert.equal(done.skipped,4);
});

test('подтверждённый контур события не теряется на следующем проходе',async()=>{
 const id="case",sha="1".repeat(40);
 const card={id,review_state:"new",revision:1,component_id:"dialogues"};
 const finding={id:"checked",state:"processed",applicability:"investigated",result:{
  verdict:"confirmed",scope:{commit_sha:sha},
  evidence:[{source:"bug-hunt:current-journal-event",fact:JSON.stringify({environment:"DEV",commit_sha:sha})},
   {source:"ansible:read_brai_bug_hunt_diagnostics",fact:"journal"}]}};
 const review={target:"unspecified",owner_scope:"scope",binding:"sig",related:[]};
 const call=async op=>op==="list"?{items:[card]}:{case:card,hints:{review},investigation:finding};
 const pass=commit=>snapshotQueue(call,new Date(),undefined,{environment:"DEV",components:{dialogues:commit}});
 assert.equal((await pass(sha)).review_sets.length,0);
 assert.equal((await pass("2".repeat(40))).review_sets.length,1);
 review.installed_at=new Date().toISOString();
 assert.equal((await pass(sha)).review_sets.length,1);
 Object.assign(finding,{state:"failed",applicability:"none",result:undefined});
 const retry=await pass(sha);
 assert.equal(retry.review_sets.length,1);
 assert.equal(retry.candidates.length,0);
});

test("fingerprint changes reopen external failures independently of the host",async()=>{
 const card={id:"tool",review_state:"new",revision:1,component_id:"unknown"};
 const review={target:"unspecified",owner_scope:"scope",binding:"sig",related:[]};
 const scope={deployment_revision:"DEV@tool:fixture:"+"a".repeat(64),component_version:"fixture/1"};
 const investigation={id:"checked",state:"processed",applicability:"investigated",result:{verdict:"confirmed",scope,
  evidence:[{source:"bug-hunt:current-functional-check",fact:JSON.stringify({environment:"DEV"})},{source:"fixture",fact:"trace"}]}};
 const call=async op=>op==="list"?{items:[card]}:{case:card,hints:{review},investigation};
 const pass=sha256=>snapshotQueue(call,new Date(),undefined,{environment:"DEV",components:{unknown:"b".repeat(40)},
  tools:{fixture:{sha256,version:scope.component_version}}});
 assert.equal((await pass("a".repeat(64))).review_sets.length,0);
 assert.equal((await pass("c".repeat(64))).review_sets.length,1);
 assert.equal((await snapshotQueue(call,new Date(),undefined,{environment:"DEV",components:{}})).review_sets.length,1);
});
