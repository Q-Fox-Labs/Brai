// ABOUTME: Проверяет общий план разбора, источники и границы применимости.
// ABOUTME: Проверка плана не создаёт вывод по похожему сообщению.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {exactSignature,observedTargetHint} from '../dist/projection.js';
import {currentReviewSets,reportTarget} from '../dist/current-review.js';

const item=(id,extra={})=>({id,revision:1,owner_scope:'one',binding:'binding-'+id,component:'dialogues',target:'DEV',
 source:'codex',group_id:null,related:[],excluded:false,suspected_type:null,suspected_impact:null,...extra});
test('one comparison for an accepted group and its direct candidates, with individual origins',()=>{
 const a=item('a',{group_id:'g',related:['c'],suspected_impact:'high'});
 const b=item('b',{group_id:'g',source:'hermes'}),c=item('c');
 const [set]=currentReviewSets([c,b,a]);
 assert.equal(set.representative,'a');
 assert.deepEqual(set.members.map(m=>[m.id,m.source]),[['a','codex'],['b','hermes'],['c','codex']]);
});
test('candidate graph does not join a chain into one problem or cross owner, target or component',()=>{
 const rows=[item('a',{related:['b','foreign','prod','other','excluded']}),item('b',{related:['c']}),
 item('c',{related:['d']}),item('d'),item('foreign',{owner_scope:'two'}),item('prod',{target:'PROD'}),
 item('other',{component:'hermes'}),item('excluded',{excluded:true})];
 const result=currentReviewSets(rows);
 assert.equal(result.flatMap(set=>set.members).length,8);
 assert.ok(result.every(set=>set.members.length<=3));
 for(const id of ['prod','foreign','other','excluded'])assert.equal(result.find(set=>set.members.some(m=>m.id===id)).members.length,1);
 assert.deepEqual(currentReviewSets([...rows].reverse()),result);
});
test('an observed location stays with its report and cannot select a version or reuse a conclusion',()=>{
 const base={title:'В локальной сборке не доставлен ответ',operation:'Сообщение второго аккаунта',component_id:'hermes',
  observed:'На RELEASE хранится копия журнала. Второй ответ остался в очереди.',expected:'Доставка',commit_sha:'a'.repeat(40)};
 const production={...base,title:'В RELEASE не доставлен ответ'};
 const reported={...base,title:'Обработанный вход остался без ответа',observed:'На RELEASE два входа приняты. Ответ остался pending.'};
 assert.equal(observedTargetHint(reported),'RELEASE');
 assert.equal(reportTarget(reported),'unspecified');
 assert.equal(observedTargetHint({...reported,observed:'На RELEASE вход принят. На DEV результат иной.'}),undefined);
 assert.equal(observedTargetHint({...reported,observed:'Файл существует в RELEASE.'}),undefined);
 assert.equal(observedTargetHint(production),undefined);
 assert.equal(observedTargetHint({...base,observed:'На RELEASE нужно сверить результат'}),'RELEASE');
 assert.equal(reportTarget(base),'unspecified');
 assert.notEqual(exactSignature('installation','owner',base)?.canonical,exactSignature('installation','owner',production)?.canonical);
 const [set]=currentReviewSets([item('a',{target:'unspecified',observed_target_hint:observedTargetHint(reported)}),
  item('b',{target:'unspecified',related:['a']})],{environment:'RELEASE',components:{dialogues:'a'.repeat(40)}});
 assert.equal(set.target,'unspecified');
 assert.equal(set.current_commit,undefined);
 assert.deepEqual(set.members.map(m=>[m.id,m.observed_target_hint]),[['a','RELEASE'],['b',undefined]]);
});
test('the reporter does not determine the reported deployment',()=>{
 assert.equal(reportTarget({title:'Ошибка',operation:'Проверка текущего RELEASE'}),'RELEASE');
 assert.equal(reportTarget({title:'DEV после RELEASE',operation:'Сравнение'}),'mixed');
 assert.equal(reportTarget({title:'Ошибка',operation:'sqlite'}),'unspecified');
 assert.equal(reportTarget({deployment_revision:'PROD@build.12',title:'Сравнение DEV и RELEASE',operation:'smoke'}),'PROD');
 assert.equal(reportTarget({deployment_revision:'DEV@',operation:'sqlite'}),'unspecified');
 assert.equal(reportTarget({deployment_revision:'legacy-release-42',operation:'sqlite'}),'unspecified');
});

import {applyCurrentCheck,currentCheckSource} from '../dist/apply-current-check.js';
const cid='0fb2a7ea-bcab-443f-9f57-df57652839f4';
const second='e0a1aa5d-c771-4c13-81ed-2479a03436d4';
const version='1'.repeat(40);
const manifest={environment:'DEV',components:{dialogues:version}};
const covered=id=>({id,revision:1,binding:'a'.repeat(64)});
const proof=()=>({component:'dialogues',environment:'DEV',commit_sha:version,check_id:'417faca4-329e-4656-8833-aba6fd34de60',
 covered:[covered(cid),covered(second)],result:{scope:{commit_sha:version},verdict:'fixed',description:'Проверен сценарий',
 evidence:[{source:'functional-check:test',observed_at:'2026-12-09T10:00:00Z',fact:'Обе страницы прошли проверку.'}]}});
function worker(replacement={}){
 const saved=new Map(),writes=[];
 const call=async(op,input)=>{
  if(op==='get')return {case:{id:input.case_id,revision:1,component_id:'dialogues',review_state:'new'},
   hints:{review:{owner_scope:'scope',target:'DEV',binding:'a'.repeat(64),...(input.case_id===second?replacement:{})}},
   investigation:{result:saved.get(input.case_id)}};
  if(op==='investigation_claim'){writes.push(input);return {state:'running',case_id:input.case_id,case_revision:1,investigation_id:input.case_id};}
  if(op==='investigation_complete'){
   saved.set(input.investigation_id,input.result);return {state:'completed',case_id:input.investigation_id};
  }
  assert.fail(op);
 };
 return {call,saved,writes};
}
test('one reviewed proof covers named members only and repeated publication is idempotent',async()=>{
 const w=worker();const check=proof();
 assert.deepEqual(await applyCurrentCheck(w.call,check,manifest),{completed:2,reused:0,unavailable:0});
 assert.equal(w.saved.get(cid).evidence.at(-1).source,currentCheckSource);
 assert.deepEqual(await applyCurrentCheck(w.call,check,manifest),{completed:0,reused:2,unavailable:0});
 assert.equal(w.writes.length,2);assert.equal(w.writes[0].expected_case_revision,1);
});
test('foreign, moved and stale observations are rejected before writing any member',async()=>{
 for(const change of [{owner_scope:'another'},{target:'PROD'},{target:'mixed'},{binding:'f'.repeat(64)}]){
  const w=worker(change);await assert.rejects(applyCurrentCheck(w.call,proof(),manifest),/SCOPE_CHANGED/);assert.equal(w.writes.length,0);
 }
 const w=worker();await assert.rejects(applyCurrentCheck(w.call,proof(),{...manifest,components:{}}),/INVALID/);
 const check=proof();check.result.evidence=[];await assert.rejects(applyCurrentCheck(w.call,check,manifest),/INVALID/);
 assert.equal(w.writes.length,0);
});

test('legacy reports that explicitly name distinct contours cannot share an exact result',()=>{
 const shape={component_id:'agent',commit_sha:'b'.repeat(40),operation:'save',expected:'saved',observed:'failed'};
 assert.notEqual(exactSignature('install','owner',{...shape,title:'DEV save'}).hash,exactSignature('install','owner',{...shape,title:'PROD save'}).hash);
});
test('version is attached only when the workset and accepted component share an environment',()=>{
 const result=currentReviewSets([item('a'),item('b',{target:'PROD'})],manifest);
 assert.equal(result.find(set=>set.target==='DEV').current_commit,version);
 assert.equal(result.find(set=>set.target==='PROD').current_commit,undefined);
});
test('selecting one report does not claim or complete other members of an approved check',async()=>{
 const w=worker();
 assert.deepEqual(await applyCurrentCheck(w.call,proof(),manifest,new Set([second])),{completed:1,reused:0,unavailable:0});
 assert.deepEqual([...w.saved.keys()],[second]);
});
test('an interrupted claim reconciled as failed receives a fresh stable request',async()=>{
 const w=worker();let failedId,active;
 const call=async(op,input)=>{
  if(op==='get' && failedId){
   const row=await w.call(op,input);return {...row,investigation:{state:'failed',id:failedId}};
  }
  if(op==='investigation_claim'){
   if(!active)active=input.request_id;
   else assert.notEqual(input.request_id,active);
  }
  if(op==='investigation_complete' && !failedId){
   failedId=input.investigation_id;throw Error('simulated process stopped');
  }
  return w.call(op,input);
 };
 await assert.rejects(applyCurrentCheck(call,proof(),manifest,new Set([cid])),/simulated/);
 assert.equal((await applyCurrentCheck(call,proof(),manifest,new Set([cid]))).completed,1);
});

import {operationFamily} from '../dist/current-review.js';
test('group the same failing MCP route before analysis even in independent singleton groups',()=>{
 const base={title:'MCP',component_id:'dialogues',operation:'dialogues_exchange snapshot',observed:'forbidden',error_code:'HTTP_403'};
 const family=operationFamily(base);
 assert.ok(family);
 assert.equal(operationFamily({...base,error_code:'HTTP 403',operation:'dialogues_exchange finish'}),family);
 const rows=[item('a',{family,group_id:'g1'}),item('b',{family,group_id:'g2',suspected_impact:'critical'}),
  item('c',{family:operationFamily({...base,error_code:'HTTP_503'})}),item('d',{family,excluded:true,group_id:'g2'}),
  item('e',{family,owner_scope:'other'}),item('f',{family,target:'RELEASE'}),item('g',{family,component:'hermes'})];
 const sets=currentReviewSets(rows);
 assert.deepEqual(sets,currentReviewSets(rows.reverse()));
 assert.equal(sets.length,6);
 assert.deepEqual(sets[0].members.map(m=>m.id),['b','a']);
 assert.equal(sets[0].members[0].family,undefined);
});

test("external tool proof binds version and digest without a Brai commit",async()=>{
 const check=proof(),w=worker();
 check.tool="fixture";delete check.commit_sha;
 const tool={sha256:"b".repeat(64),version:"fixture/1.0"};
 const installation={...manifest,tools:{fixture:tool}};
 check.result.scope={deployment_revision:"DEV@tool:fixture:"+tool.sha256,component_version:tool.version};
 await assert.rejects(applyCurrentCheck(w.call,check,manifest),/INVALID/);
 await assert.rejects(applyCurrentCheck(w.call,{...check,commit_sha:version},installation),/INVALID/);
 await assert.rejects(applyCurrentCheck(w.call,check,{...installation,tools:{fixture:{...tool,version:"different"}}}),/INVALID/);
 assert.equal(w.writes.length,0);
 assert.equal((await applyCurrentCheck(w.call,check,installation)).completed,2);
 assert.equal(w.writes[0].current_check.tool_revision,check.result.scope.deployment_revision);
 assert.equal(w.writes[0].current_check.commit_sha,undefined);
});

test("mixed environments need a separate operation binding to actual evidence",async()=>{
 const w=worker({target:"mixed"}),check=proof();
 const binding={environment:"DEV",operation_hash:"8".repeat(64),binding:covered(second).binding,case_id:second,source:"missing"};
 const record={source:"operator:verified-target",observed_at:check.result.evidence[0].observed_at,fact:JSON.stringify(binding)};
 check.result.evidence.push(record);
 await assert.rejects(applyCurrentCheck(w.call,check,manifest),/SCOPE_CHANGED/);
 assert.equal(w.writes.length,0);
 record.fact=JSON.stringify({...binding,source:check.result.evidence[0].source});
 await assert.rejects(applyCurrentCheck(w.call,check,manifest),/SCOPE_CHANGED/);
 check.result.evidence[0].fact=JSON.stringify({...binding,fact:"fixture"});
 await assert.rejects(applyCurrentCheck(worker({target:"unspecified",observed_target_hint:"PROD"}).call,check,manifest),/SCOPE_CHANGED/);
 const one={...check,covered:[covered(second)]};
 const ambiguous=worker({target:"unspecified",observed_target_hint:"PROD"});
 assert.equal((await applyCurrentCheck(ambiguous.call,one,manifest)).completed,1);
 assert.match(ambiguous.writes[0].current_check.target_binding,/^[a-f0-9]{64}$/);
 await assert.rejects(applyCurrentCheck(worker({target:"mixed",deployment_target:"PROD"}).call,one,manifest),/SCOPE_CHANGED/);
 await assert.rejects(applyCurrentCheck(worker({target:"PROD"}).call,one,manifest),/SCOPE_CHANGED/);
 await assert.rejects(applyCurrentCheck(worker({target:"mixed"}).call,
  {...one,result:{...one.result,evidence:[...one.result.evidence,one.result.evidence[0]]}},manifest),/SCOPE_CHANGED/);
 assert.equal((await applyCurrentCheck(w.call,check,manifest)).completed,2);
});

test('a proposed match or old group cannot combine incompatible scenarios or unrelated operations',()=>{
 const base={operation:'prepare platform',expected:'ready'};
 const family=operationFamily(base);
 assert.ok(family);
 const rows=[item('p',{family,group_id:'prior',related:['other','tool']}),
  item('p2',{family:operationFamily({...base,operation:' prepare   platform  '})}),
  item('other',{family:operationFamily({...base,operation:'profile check'}),group_id:'prior'}),
  item('tool',{family,scenario:'operator'}),item('sqlite',{family,scenario:'open',related:['tool']})];
 const sets=currentReviewSets(rows);
 assert.deepEqual(sets.map(s=>s.members.map(m=>m.id)).sort(),[['other'],['p','p2'],['sqlite'],['tool']]);
 assert.deepEqual(sets,currentReviewSets(rows.reverse()));
});

test('a case without a location cannot join two conflicting location hints',()=>{
 const base={target:'unspecified',family:'route'};
 const rows=[item('a',{...base,related:['c','b']}),item('b',{...base,observed_target_hint:'DEV'}),
  item('c',{...base,observed_target_hint:'PROD'})];
 const sets=currentReviewSets(rows);
 assert.deepEqual(sets.map(s=>s.members.map(m=>m.id)),[['a','b'],['c']]);
 rows[0].related.reverse();
 assert.deepEqual(sets,currentReviewSets(rows.reverse()));
});

import {lookupComponent} from '../dist/current-review.js';
import {reviewLocation} from '../dist/projection.js';
test('named APIs group unknown reporters without assigning them an installed version',()=>{
 for(const [component,operation,observed,other] of [
  ['bb','bb thread background-tasks stop','list running, HTTP 404','running background_task_not_running'],
  ['dialogues','dialogues_exchange','HTTP 503','MCP HTTP 503'],
  ['transcription','transcription_request_submit','outcome_unknown not_ready actualModel=null','outcome_unknown not_ready INVALID_ARGUMENT']
 ]){
  const make=(id,component_id,observed,extra={})=>{
   const o={component_id,operation,title:'failure',observed};
   const family=operationFamily(o);
   return item(id,{component:component_id,family,lookup_component:lookupComponent(o,family),...extra});
  };
  const noComponent={title:'failure',operation,observed};
  assert.equal(lookupComponent(noComponent,operationFamily(noComponent)),component);
  const sets=currentReviewSets([make('a',component,observed),make('b','unknown',other),
   make('c','unknown',other,{excluded:true}),make('d','unknown',other,{scenario:'unrelated'}),
   make('e','unknown',other,{owner_scope:'other'}),make('f','other',other)],{environment:'DEV',components:{[component]:version}});
  assert.equal(sets.length,5);
  const set=sets.find(g=>g.members.length===2);
  assert.equal(set.component,component);
  assert.equal(set.current_commit,undefined);
  assert.deepEqual(set.members.map(m=>[m.id,m.reported_component]),[['a',undefined],['b','unknown']]);
 }
});
test('environment in the details restricts evidence without attributing a version',()=>{
 const o={title:'Ошибка',operation:'brai-dev release',observed:'Принятый RELEASE остановил подготовку'};
 assert.equal(reportTarget(o),'unspecified');
 assert.equal(reviewLocation(o),'RELEASE');
 assert.equal(reportTarget({...o,title:'DEV'}),'mixed');
 assert.equal(reportTarget({...o,steps:'Повтор на PROD'}),'mixed');
 assert.equal(reportTarget({...o,deployment_revision:'DEV@a'}),'mixed');
 assert.equal(reportTarget({title:'Выпуск PROD',operation:'Проверка PROD',deployment_revision:'DEV@old'}),'mixed');
 assert.equal(reportTarget({...o,title:'DEV',observed:'Ошибка',expected:'Получить ответ на PROD'}),'mixed');
 assert.equal(reviewLocation({...o,observed:'Нет ответа'}),undefined);
});

test('a receipt cannot name another deployment while keeping the same component SHA',async()=>{
 for(const deployment_revision of ['RELEASE@'+version,'PROD@'+version,'DEV@'+'e'.repeat(40),'DEV@tool:other:'+'a'.repeat(64)]){
  const check=proof(),w=worker();
  check.result.scope.deployment_revision=deployment_revision;
  await assert.rejects(applyCurrentCheck(w.call,check,manifest),/CURRENT_CHECK_INVALID/);
  assert.equal(w.writes.length,0);
 }
});

test('контекст установки учитывает регистр и не смешивает команду release с контуром',()=>{
 assert.equal(reportTarget({title:'Модель',operation:'Распознавание в Release'}),'RELEASE');
 assert.equal(reportTarget({title:'DEV',operation:'Ошибка на prod'}),'mixed');
 assert.equal(reportTarget({operation:'brai-dev release'}),'unspecified');
 assert.equal(reviewLocation({observed:'В контуре Release произошла ошибка'}),'RELEASE');
});

test('общая проверка привязывает неизвестный компонент только по проверенному маршруту и точной заявке',async()=>{
 const {snapshotQueue}=await import('../dist/investigation-batch.js');
 const check=proof();
 check.result.scope.deployment_revision='DEV@'+version;
 check.covered[1].reported_component='unknown';
 function make(extra){
  const w=worker({related:[],lookup_component:'dialogues',...extra});
  const call=async(op,args)=>{
   if(op==='list')return {items:[{id:second,component_id:'unknown',revision:1,review_state:'new'}]};
   const row=await w.call(op,args);
   if(op==='get'&&args.case_id===second){
    row.case.component_id='unknown';
    if(w.saved.has(second))Object.assign(row.investigation,{state:'processed',applicability:'investigated',id:second});
   }
   return row;
  };
  return {...w,call};
 }
 for(const extra of [{lookup_component:'hermes'},{lookup_component:undefined},{excluded:true},{target:'RELEASE'},{scenario:'other'}]){
  const w=make(extra);
  await assert.rejects(applyCurrentCheck(w.call,check,manifest),/SCOPE_CHANGED/);
  assert.equal(w.writes.length,0);
 }
 const w=make();
 assert.equal((await applyCurrentCheck(w.call,check,manifest)).completed,2);
 assert.equal(w.saved.get(cid),w.saved.get(second));
 const plan=async components=>(await snapshotQueue(w.call,new Date(),undefined,{...manifest,components})).review_sets;
 assert.deepEqual(await plan(manifest.components),[]);
 for(const change of [{dialogues:'b'.repeat(40)},{}]){
  const sets=await plan(change);
  assert.equal(sets.length,1);
  assert.equal(sets[0].members[0].id,second);
 }
});

test('поиск квитанции по редакции и прежнему расследованию работает независимо от журнала и порядка файлов',async()=>{
 const {reviewEvidence}=await import('../dist/apply-current-check.js');
 const a=proof(), b=proof();
 b.check_id='417faca4-329e-4656-8833-aba6fd34de61';
 b.covered=b.covered.slice(1);
 b.result.verdict='confirmed';
 const plan=[{members:a.covered}];
 for(const list of [[a,b],[b,a]]){
  const {selected,disputed}=reviewEvidence(plan,manifest,list);
  assert.deepEqual([...selected.get(a)],[cid]);
  assert.deepEqual([...disputed],[second]);
 }
 for(const extra of [{revision:2},{binding:'c'.repeat(64)},{previous_investigation_id:cid},{installed_at:'2026-12-10T00:00:00Z'}]){
  assert.equal(reviewEvidence([{members:[{...covered(cid),...extra}]}],manifest,[a]).selected.size,0);
 }
});

test('не разрешать спорную заявку другим путём на том же проходе и не терять её в полном плане',async()=>{
 const {remainingEvidence}=await import('../dist/apply-current-check.js');
 const sets=[{representative:second,members:[covered(second),covered(cid)]}];
 const filtered=remainingEvidence(sets,sets[0].members,new Set([second]));
 assert.equal(filtered.sets[0].representative,cid);
 assert.deepEqual(filtered.sets[0].members,[covered(cid)]);
 assert.deepEqual(filtered.candidates,[covered(cid)]);
 assert.equal(sets[0].members.length,2);
});

test('выбор квитанции по ID не разрешает обход разногласий',async()=>{
 const {approvedCurrentCheck}=await import('../dist/apply-current-check.js');
 const a=proof(),b=proof();
 b.check_id=second;
 b.result.verdict='confirmed';
 b.covered=[covered(second)];
 for(const id of [a.check_id,b.check_id])
  assert.throws(()=>approvedCurrentCheck(id,manifest,[a,b],[{members:a.covered}]),/CURRENT_CHECK_CONFLICT/);
 b.covered[0].revision++;
 assert.equal(approvedCurrentCheck(a.check_id,manifest,[b,a],[{members:a.covered}]).approved,a);
});

test('при сравнении в заголовке отдельно проверяется место выполнения операции',()=>{
 assert.equal(reportTarget({title:'Ошибка в dev',operation:'dialogues_exchange на RELEASE',deployment_revision:'DEV@build',observed:'HTTP 503'}),'mixed');
});

test('связь с предыдущим расследованием после обрыва восстанавливает только исходная квитанция',async()=>{
 const {snapshotQueue}=await import('../dist/investigation-batch.js');
 const {checkDigest,reviewEvidence}=await import('../dist/apply-current-check.js');
 const check=proof();
 check.covered[0].previous_investigation_id=second;
 const retry_check={check_id:check.check_id,proof_hash:checkDigest(check)};
 const card={id:cid,component_id:'dialogues',revision:1,review_state:'new'};
 const call=async op=>op==='list'?{items:[card]}:{case:card,hints:{review:item(cid,{binding:covered(cid).binding})},
  investigation:{state:'failed',id:cid,check_only:true,retry_check,applicability:'none'}};
 const snapshot=()=>snapshotQueue(call,new Date(),undefined,manifest,[check]);
 const plan=await snapshot();
 assert.equal(plan.review_sets[0].members[0].previous_investigation_id,second);
 assert.equal(reviewEvidence(plan.review_sets,manifest,[check]).selected.size,1);
 const {approvedCurrentCheck}=await import('../dist/apply-current-check.js');
 const old=proof();
 old.covered=[covered(cid)];
 old.check_id=second;
 const conflict={...check,check_id:cid,result:{...check.result,verdict:'confirmed'}};
 assert.throws(()=>approvedCurrentCheck(second,manifest,[check,old,conflict],plan.review_sets),/CURRENT_CHECK_CONFLICT/);
 const {ids}=approvedCurrentCheck(second,manifest,[check,old],plan.review_sets);
 assert.equal(ids.size,0);
 const w=worker();
 assert.equal((await applyCurrentCheck(w.call,old,manifest,ids)).completed,0);
 assert.equal(w.writes.length,0);
 retry_check.previous_investigation_id=second;
 const replaced=await snapshotQueue(call,new Date(),undefined,manifest,[old]);
 assert.equal(replaced.review_sets[0].members[0].previous_investigation_id,second);
 assert.equal(reviewEvidence(replaced.review_sets,manifest,[old]).selected.size,0);
 delete retry_check.previous_investigation_id;
 check.result.description='другая квитанция';
 assert.equal(reviewEvidence((await snapshot()).review_sets,manifest,[check]).selected.size,0);
});

test('проверка BB сохраняет исходный компонент и устаревает при смене программы независимо от Brai',async()=>{
 const {snapshotQueue}=await import('../dist/investigation-batch.js');
 const bb={version:'fixture',sha256:'b'.repeat(64)};
 const installed={environment:'DEV',components:{},tools:{bb}};
 const check=proof();
 check.component='bb';check.tool='bb';delete check.commit_sha;
 check.covered[1].reported_component='unknown';
 check.result.scope={component_version:bb.version,deployment_revision:'DEV@tool:bb:'+bb.sha256};
 const w=worker({lookup_component:'bb',related:[]});
 const call=async(op,args)=>{
  const id=args.case_id,component_id=id===second?'unknown':'bb';
  if(op==='list')return {items:[{id:second,component_id:'unknown',revision:1,review_state:'new'}]};
  const r=await w.call(op,args);
  if(op==='get'){
   r.case.component_id=component_id;
   if(w.saved.has(id))Object.assign(r.investigation,{state:'processed',id,applicability:'investigated'});
  }
  return r;
 };
 const foreign={...check,tool:'other',result:{...check.result,scope:{component_version:bb.version,deployment_revision:'DEV@tool:other:'+bb.sha256}}};
 await assert.rejects(applyCurrentCheck(call,foreign,{...installed,tools:{other:bb}}),/INVALID/);
 assert.equal(w.writes.length,0);
 assert.equal((await applyCurrentCheck(call,check,installed)).completed,2);
 const plan=async tools=>(await snapshotQueue(call,new Date(),undefined,{...installed,tools})).review_sets;
 assert.deepEqual(await plan({bb}),[]);
 for(const tools of [{},{bb:{...bb,version:'next'}},{bb:{...bb,sha256:'c'.repeat(64)}}]){
  assert.equal((await plan(tools))[0].members[0].id,second);
 }
});

test('трасса BB требует отказ между двумя чтениями одной задачи на текущей версии для каждого входа',async()=>{
 const {replayTaskTrace,taskRef,taskFamily}=await import('../dist/task-replay.js');
 const data=proof();
 data.component='bb';data.tool='bb';delete data.commit_sha;
 data.result={scope:{component_version:'BB fixture',deployment_revision:'DEV@tool:bb:'+'e'.repeat(64)}};
 const path=['running','background_task_not_running','running'].map((state,i)=>({
  state,task:taskRef('same task'),at:'2026-11-01T01:30:00Z',seq:i?9:8,position:i===2?1:0
 }));
 data.trace={operation:taskFamily,active_since:'2026-11-01T00:00:00Z',
  witnesses:data.covered.map(({id})=>({id,report:taskRef(id),reported_at:'2026-11-01T02:30:00Z',tasks:[path]}))};
 const out=replayTaskTrace(data);
 assert.equal(out.result.verdict,'confirmed');
 assert.match(out.result.evidence[0].fact,/Задач — 1/);
 assert.equal(out.covered[0].report_ref,taskRef(cid));
 assert.equal(out.covered[0].last_event_at,'2026-11-01T01:30:00.000Z');
 assert.ok(!JSON.stringify(out.result).includes(taskRef(cid)));
 for(const mutate of [
  x=>x.result.verdict='fixed',
  x=>x.trace.active_since='2026-11-01T02:00:00Z',
  x=>x.trace.witnesses.pop(),
  x=>x.trace.witnesses[0].report=taskRef(second),
  x=>x.trace.witnesses[0].reported_at='2026-11-01T00:10:00Z',
  x=>x.trace.witnesses[0].tasks[0][2].position=0,
  x=>x.trace.witnesses[0].tasks[0][2].state='stopped',
  x=>x.trace.witnesses[0].tasks[0][1].task=taskRef('other'),
  x=>x.trace.witnesses[0].tasks[0][1].state='404',
  x=>x.trace.witnesses[0].tasks[0][0].seq=10,
 ]){
  const invalid=structuredClone(data);mutate(invalid);
  assert.throws(()=>replayTaskTrace(invalid),/INVALID_OPERATION_TRACE/);
 }
});

test('technical stages share a search despite different background descriptions, not a decision',()=>{
 const row=(id,component_id,operation,observed,error_code,extra={})=>{
  const o={component_id,operation,observed,error_code,title:'Проверка',expected:'Успех'};
  const family=operationFamily(o);
  return item(id,{component:component_id,family,lookup_component:lookupComponent(o,family),...extra});
 };
 const code='RELEASE_NATIVE_TELEGRAM_NOT_CONNECTED';
 const rows=[
  row('a','unknown','Запустить verify.yml после изменения списка','Node runtime вернул INPUT_OWNERSHIP','INPUT_OWNERSHIP'),
  row('b','admin','Read-only verify.yml с областью nodejs','Require successful accepted runtime owner verification INPUT_OWNERSHIP','INPUT_OWNERSHIP'),
  row('c','unknown','Выполнить verify.yml','Проверка файлов INPUT_OWNERSHIP','INPUT_OWNERSHIP'),
  row('d','hermes','Проверить Telegram RELEASE','При возврате '+code,code),
  row('e','hermes','Выбрать пакет RELEASE под удержанием Telegram',code+' во время возврата',code),
  row('f','hermes','Подготовить Telegram RELEASE','При старте '+code,code),
  row('g','unknown','Открыть desktop-сессию в окне BB','CLI не вернул вывода более минуты'),
  row('h','bb-browser-automation','Открыть вкладку backend desktop','BB вернул HTTP 504','HTTP_504'),
  row('i','unknown','Открыть desktop-сессию','BB CLI не вернул вывода более минуты',null,{owner_scope:'other'}),
  row('j','unknown','Выполнить verify.yml','Node runtime вернул INPUT_OWNERSHIP','INPUT_OWNERSHIP',{target:'PROD'})
 ];
 const sets=currentReviewSets(rows);
 assert.deepEqual(sets.map(s=>s.members.map(m=>m.id).sort().join('')).sort(),['ab','c','de','f','gh','i','j']);
 assert.ok(sets.every(s=>s.members.every(m=>!m.scenario)));
 assert.equal(sets.find(s=>s.representative==='a').members[0].reported_component,'unknown');
});
