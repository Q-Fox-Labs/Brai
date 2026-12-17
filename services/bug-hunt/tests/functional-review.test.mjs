// ABOUTME: Проверяет однократное выполнение группового сценария и контроль незавершённого разбора.
// ABOUTME: Заголовок, версия из плана и похожее сообщение не заменяют проверенное основание.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {functionalScenario,executeFunctionalReviews,cycleSummary,installedProbe} from '../dist/functional-review.js';
import {currentReviewSets} from '../dist/current-review.js';

const input={component_id:'hermes',title:'DEV Telegram',operation:'Отправить голосовое без подписи в Telegram',
 observed:'gateway/run_inbound.py:101 TypeError: sequence item 0: expected str instance, NoneType found',
 expected:'Текст распознанной речи передан агенту',error_code:'TypeError'};
const scenario=functionalScenario(input);
const installed={environment:'DEV',components:{hermes:'a'.repeat(40)}};
const member=(owner_scope,extra={})=>({id:randomUUID(),revision:1,component:'hermes',owner_scope,source:'codex',binding:'e'.repeat(64),
 scenario,target:'DEV',related:[],group_id:null,excluded:false,suspected_type:null,suspected_impact:null,...extra});
test('recognizes a specific functional claim, never the title alone',async()=>{
 assert.ok(scenario);
 for(const change of [{steps:'Расшифровка не готова, начинаем первое распознавание'},
  {diagnostic_text:'Без расшифровки'},{observed:'Другой сценарий '+input.observed},{operation:input.operation+' при отключённом распознавании'},
  {observed:'На RELEASE '+input.observed},{title:'RELEASE Telegram'},{observed:'HTTP 503'},{expected:'Другое'},{operation:'Фото'},{error_code:'OTHER'}])
  assert.equal(functionalScenario({...input,...change}),undefined);
 assert.equal(await installedProbe(scenario,{...installed,payloads:{hermes:'/tmp/foreign'}}),null);
});
test('one probe across groups, separate proofs per owner, only individually matched cases',async()=>{
 const prior=randomUUID();
 const rows=[member('x',{previous_investigation_id:prior}),member('x'),member('y'),member('x',{scenario:undefined})];
 const sets=currentReviewSets(rows,installed);
 sets.find(s=>s.members[0].id===rows[3].id).members[0].scenario=scenario;
 const jobs=new Map(),finished=[];
 let probes=0;
 const call=async(op,data)=>{
  if(op==='get'){
   const row=rows.find(c=>c.id===data.case_id);
   return {case:{id:row.id,revision:1,component_id:'hermes',review_state:'new'},investigation:row===rows[0]?{
    state:'processed',applicability:'exact',prior_provisional_id:prior,id:randomUUID(),
    result:{verdict:'confirmed',scope:{commit_sha:'c'.repeat(40)},evidence:[]}}:{state:'pending'},hints:{review:row}};
  }
  if(op==='investigation_claim'){
   if(data.case_id===rows[0].id)assert.equal(data.previous_investigation_id,prior);
   const id=randomUUID();
   jobs.set(id,data);
   return {state:'running',case_id:data.case_id,case_revision:1,investigation_id:id};
  }
  assert.equal(op,'investigation_complete');
  finished.push(jobs.get(data.investigation_id));
  return {state:'completed',case_id:finished.at(-1).case_id};
 };
 const actual=await executeFunctionalReviews(call,sets,installed,async()=>{
  probes++;
  return {verdict:'fixed',description:'Тест пройден',fact:'Значение соответствует контракту'};
 });
 assert.equal(probes,1);
 assert.deepEqual(actual,{executed:1,checked:2,completed:3,failed:0});
 assert.deepEqual(new Set(finished.map(j=>j.case_id)),new Set(rows.slice(0,3).map(c=>c.id)));
 assert.equal(new Set(finished.filter(j=>j.case_id!==rows[2].id).map(j=>j.batch_id)).size,1);
 assert.equal(new Set(finished.map(j=>j.batch_id)).size,2);
 const missing=await executeFunctionalReviews(call,sets,installed);
 assert.equal(missing.executed,0);
 assert.ok(missing.failed>0);
 const changed={...installed,components:{hermes:'b'.repeat(40)}};
 assert.equal((await executeFunctionalReviews(call,sets,changed,()=>assert.fail())).executed,0);
 assert.equal((await executeFunctionalReviews(call,sets,installed,async()=>{throw Error('probe unavailable')})).completed,0);
 assert.equal(finished.length,3);
});
test('a silent pass over an unresolved plan is not success',()=>{
 const rows=[member('x'),member('x',{component:'other'}),member('x',{target:'mixed'}),member('x',{target:'RELEASE'})];
 const sets=currentReviewSets(rows,installed);
 assert.deepEqual(cycleSummary(sets,sets,installed,0,0),{groups:4,planned:4,completed:0,failed:0,remaining:4,probes:0,
  component:1,scenario:1,location:1,ambiguous:1});
 assert.equal(cycleSummary(sets,[],installed,1,0).completed,4);
});

test('чтение Диалогов не смешивается с изменением данных и случайным совпадением в заголовке',async()=>{
 const observation={component_id:"dialogues",operation:"dialogues_exchange snapshot",title:"DEV Диалоги",
  observed:"Исход записи не подтверждён",expected:"Получить состояние хода"};
 assert.equal(functionalScenario(observation),"dialogues:mcp:readonly-unknown-outcome");
 for(const extra of [{observed:'HTTP 503'},{operation:'dialogues_exchange input, затем read'},{component_id:'other'},{title:'RELEASE'}])
  assert.equal(functionalScenario({...observation,...extra}),undefined);
 const {checkReadonlyFailure}=await import('../dist/functional-review.js');
 assert.equal(await checkReadonlyFailure(Buffer.alloc(1),Buffer.from('throw Error()')),null);
});

test('встроенный сценарий уточняет старое подтверждение один раз при том же SHA',async()=>{
 const {snapshotQueue}=await import('../dist/investigation-batch.js');
 const row=member('owner'), prior=randomUUID(), sha=installed.components.hermes;
 const card={id:row.id,revision:1,component_id:row.component,review_state:'new'};
 const investigation={id:prior,state:'processed',applicability:'investigated',result:{
  verdict:'confirmed',scope:{commit_sha:sha},evidence:[{source:'old',fact:'failure'}]}};
 const call=async(op,args)=>{
  if(op==='list')return {items:[card]};
  if(op==='get')return {case:card,hints:{review:row},investigation};
  if(op==='investigation_claim'){
   assert.equal(args.previous_investigation_id,prior);
   return {state:'running',case_id:card.id,case_revision:1,investigation_id:randomUUID()};
  }
  assert.equal(op,'investigation_complete');
  investigation.id=args.investigation_id;
  investigation.result=args.result;
  return {state:'completed',case_id:card.id};
 };
 const plan=async()=> (await snapshotQueue(call,new Date(),undefined,installed)).review_sets;
 const sets=await plan();
 assert.equal(sets.length,1);
 const outcome=await executeFunctionalReviews(call,sets,installed,async()=>({
  verdict:'confirmed',description:'Сбой повторился',fact:'Исключение на установленном коде'}));
 assert.equal(outcome.completed,1);
 assert.deepEqual(await plan(),[]);
});

import {reviewedScenario} from '../dist/functional-review.js';
import {checkAgentReadState} from '../dist/agent-read-probe.js';
import {mixedTool,mixedJournal} from '../dist/operator-probe.js';
const journal={component_id:'agent',title:'DEV smoke',operation:'python3 -B -m unittest test_mixed_ordinary',
 expected:'umask 0002: test_mixed_ordinary OK',observed:'umask 0002: compose.json UNPROTECTED_FILE',error_code:'UNPROTECTED_FILE'};
test('qualifies a specific operation or an approved older probe, never an arbitrary name',async()=>{
 assert.equal(functionalScenario(journal),mixedJournal);
 assert.equal(reviewedScenario('agent','functional-check:dev:mixed-ordinary'),mixedJournal);
 assert.equal(reviewedScenario('hermes','functional-check:dev:mixed-ordinary'),undefined);
 assert.equal(reviewedScenario('agent','other'),undefined);
 for(const change of [{title:'RELEASE'}, {steps:'alternate'}, {error_code:'FILE'}, {operation:journal.operation+' other'}])
  assert.equal(functionalScenario({...journal,...change}),undefined);
 const agent={title:'DEV',component_id:'agent',operation:'openReadState',error_code:'ERR_SQLITE_ERROR',
  observed:'BEGIN IMMEDIATE: database is locked',expected:'openReadState: OK'};
 assert.equal(functionalScenario(agent),reviewedScenario('agent','functional-check:dev:agent-read-state'));
 assert.ok(functionalScenario(agent));
 assert.equal(await checkAgentReadState(Buffer.from('throw Error()')),null);
 assert.equal(await installedProbe(functionalScenario(agent),{...installed,payloads:{agent:'/tmp/agent'}}),null);
 assert.equal(await installedProbe(mixedJournal,installed),null);
});

test('operator check retries after failure and tracks the tool independently from the reported component',async()=>{
 const {snapshotQueue}=await import('../dist/investigation-batch.js');
 const row=member('owner',{component:'agent',scenario:mixedJournal});
 const card={id:row.id,component_id:'agent',revision:1,review_state:'new',registered_at:new Date().toISOString()};
 const receipt={sha256:'f'.repeat(64),version:'tested'};
 const installation={environment:'DEV',components:{agent:'1'.repeat(40)},tools:{[mixedTool]:receipt}};
 let finding={state:'processed',applicability:'investigated',id:randomUUID(),result:{verdict:'confirmed',
  scope:{commit_sha:installation.components.agent},evidence:[{source:'functional-check:dev:mixed-ordinary'},{source:'bug-hunt:current-functional-check',fact:'{"environment":"DEV"}'}]}};
 let writes=0;
 const call=async(op,args)=>{
  if(op==='list')return {items:[card]};
  if(op==='get')return {case:card,hints:{review:row},investigation:finding};
  if(op==='investigation_claim'){
   writes++;
   assert.equal(args.previous_investigation_id,finding.id);
   assert.equal(args.current_check.commit_sha,undefined);
   assert.equal(args.current_check.tool_revision,'DEV@tool:'+mixedTool+':'+receipt.sha256);
   return {state:'running',case_id:card.id,case_revision:1,investigation_id:randomUUID()};
  }
  assert.equal(op,'investigation_complete');
  finding={...finding,id:args.investigation_id,result:args.result};
  return {state:'completed',case_id:card.id};
 };
 const plan=async()=> (await snapshotQueue(call,new Date(),undefined,installation)).review_sets;
 const run=async probe=>executeFunctionalReviews(call,await plan(),installation,probe);
 delete installation.tools[mixedTool];
 assert.equal((await run(()=>assert.fail())).failed,1);
 installation.tools[mixedTool]=receipt;
 assert.equal((await run(async()=>null)).failed,1);
 assert.equal(writes,0);
 const success=()=>Promise.resolve({fact:'mode and control',verdict:'confirmed',description:'Failure'});
 assert.equal((await run(success)).completed,1);
 installation.components.agent='3'.repeat(40);
 assert.deepEqual(await plan(),[]);
 assert.equal((await run(()=>assert.fail())).executed,0);
 receipt.sha256='a'.repeat(64);
 assert.equal((await run(success)).completed,1);
 delete installation.tools[mixedTool];
 assert.equal((await run(()=>assert.fail())).failed,1);
 assert.equal(writes,2);
});

test('an installation during a shared probe invalidates the result for the affected owner',async t=>{
 const start=Date.UTC(2026,10,1);
 t.mock.timers.enable({apis:['Date'],now:start});
 const rows=[member('a'),member('b')];
 const sets=currentReviewSets(rows,installed);
 const jobs=[];
 const call=async(op,args)=>{
  if(op==='get'){
   const row=rows.find(x=>x.id===args.case_id);
   return {case:{id:row.id,component_id:'hermes',revision:1},hints:{review:row},investigation:{state:'pending'}};
  }
  if(op==='investigation_claim'){
   jobs.push(args.case_id);
   return {state:'running',case_id:args.case_id,case_revision:1,investigation_id:randomUUID()};
  }
  assert.equal(op,'investigation_complete');
  assert.equal(Date.parse(args.result.evidence[0].observed_at),start);
  t.mock.timers.tick(1000);
  rows.find(x=>x.id!==jobs[0]).installed_at=new Date().toISOString();
  t.mock.timers.tick(1000);
  return {state:'completed',case_id:jobs[0]};
 };
 const result=await executeFunctionalReviews(call,sets,installed,async()=>({verdict:'confirmed',fact:'test',description:'test'}));
 assert.deepEqual({...result,stages:undefined},{executed:1,checked:1,completed:1,failed:1,stages:undefined});
 assert.equal(Object.values(result.stages).reduce((a,b)=>a+b,0),1);
 assert.equal(jobs.length,1);
});
test('SDK2 overlay probes require the original check on DEV and a sealed platform', async()=>{
 const o={title:'DEV Hermes SDK2',component_id:'hermes',operation:'prepare_platform',error_code:'GIT_APPLY_CHECK_FAILED',
  observed:'prepare_platform завершился ошибкой git apply --check на native.patch',
  expected:'Платформа собирается без скачивания SDK, изменения действующих профилей и установленного состава'};
 const scenario=functionalScenario(o);
 assert.equal(scenario,'hermes:sdk2:native-overlay');
 for(const extra of [{title:'RELEASE Hermes SDK2'},{observed:o.observed+' и ещё один сбой'},{operation:'update'},
  {steps:'Повтор в PROD'},{component_id:'unknown'},{error_code:'OTHER'},{expected:'Доставка'}])
  assert.equal(functionalScenario({...o,...extra}),undefined);
 assert.equal(await installedProbe(scenario,{environment:'DEV',payloads:{hermes:'/tmp/untrusted'}}),null);
});

test('the current SDK admission binds the actual deployment and preserves observation time',async()=>{
 const o={title:'Выпуск ролей DEV остановлен из-за отсутствия native admission Hermes',commit_sha:installed.components.hermes,component_id:'hermes',operation:'Штатный release принятой версии ролей пользователя',
  observed:'Rollout '+randomUUID()+' failed, phase=start, component=hermes, code=CODEWORKS_EXTERNAL_COMMAND_FAILED. Штатная HERMES_DEV_SWITCH_DIAGNOSTIC: adopt-adapter -> native-source -> IDENTITY_NATIVE_NEW_ADMISSION_REQUIRED. Auth и web уже перезапущены; Hermes не переключён.',
  expected:'Hermes переключается на принятый новый компонент после подготовки SDK',error_code:'IDENTITY_NATIVE_NEW_ADMISSION_REQUIRED'};
 const scenario=functionalScenario(o);
 assert.equal(scenario,'hermes:sdk2:active-admission');
 assert.equal(functionalScenario({...o,observed:o.observed+' PROD'}),undefined);
 const receipt=activeSdk();
 for(const extra of [{commit:'9'.repeat(40)},{observed_at:'invalid'},{receipt:''},{generation:''}])
  assert.equal(await installedProbe(scenario,{...installed,native_admission:{...receipt,...extra}}),null);
 assert.equal(await installedProbe(scenario,installed),null);
 const result=await installedProbe(scenario,{...installed,native_admission:receipt});
 assert.equal(result.verdict,'fixed');
 assert.equal(result.observed_at,receipt.observed_at);
});
test('operator qualification covers old, incomplete and new dependency markers',async()=>{
 const o={title:'Переход DEV на роли отклоняет прежний marker общих зависимостей',component_id:'hermes',operation:'Повторный штатный release после подготовки полного native admission',
  observed:'Rollout '+randomUUID()+' failed start/hermes. HERMES_DEV_SWITCH_DIAGNOSTIC: reconcile -> kernel -> qualify_software -> check_shared_dependencies line 1. Новый dependency_paths добавляет toolStore к прежнему runtime с историческим marker, где закреплены только python/sitePackages.',
  expected:'Прежнее принятое окружение проверяется по собственному точному контракту, затем устанавливается новое',
  error_code:'Shared dependency binding changed'};
 const scenario=functionalScenario(o);
 assert.equal(scenario,'admin:hermes:legacy-dependencies');
 const tool={version:'v1',sha256:'4594ea2e4b3018283c3dc4262e93e5d9e30e5c78fa7bccb32f174a242edd47b7'};
 const authority={...installed,tools:{'hermes-lifecycle':tool}};
 assert.equal((await installedProbe(scenario,authority)).verdict,'fixed');
 tool.sha256='a'.repeat(64);
 assert.equal(await installedProbe(scenario,authority),null);
 assert.equal(functionalScenario({...o,steps:'Контур RELEASE'}),undefined);
 assert.equal(functionalScenario({...o,steps:'guest_browser.py уже есть'}),undefined);
 assert.equal(functionalScenario({...o,observed:o.observed+' guest_browser.py уже есть'}),undefined);
});

function activeSdk(){
 return {commit:installed.components.hermes,receipt:'3'.repeat(64),generation:'d'.repeat(64),observed_at:'2026-11-15T10:00:00Z',
  platform:{engine:'f'.repeat(40),patch:'7'.repeat(64),key:'9'.repeat(64),receipt:'b'.repeat(64)}};
}
test('an old admission, a different target or a changed generation must not silently resolve a switch',async()=>{
 const {snapshotQueue}=await import('../dist/investigation-batch.js');
 const native=activeSdk(), versions={...installed,native_admission:native};
 const row=member('owner',{scenario:'hermes:sdk2:active-admission',registered_at:'2026-11-15T09:00:00Z'});
 const card={id:row.id,revision:1,component_id:'hermes',review_state:'new',registered_at:row.registered_at};
 const hints={review:row,reported_commit:'b'.repeat(40)};
 let finding={state:'pending'},writes=0;
 const call=async(op,args)=>{
  if(op==='list')return {items:[card]};
  if(op==='get')return {case:card,hints,investigation:finding};
  if(op==='investigation_claim'){
   writes++;
   return {state:'running',case_id:card.id,case_revision:1,investigation_id:randomUUID()};
  }
  assert.equal(op,'investigation_complete');
  finding={state:'processed',applicability:'investigated',result:args.result,id:args.investigation_id};
  return {state:'completed',case_id:card.id};
 };
 const plan=async()=> (await snapshotQueue(call,new Date(),undefined,versions)).review_sets;
 const run=async()=>executeFunctionalReviews(call,await plan(),versions);
 await run();
 hints.reported_commit=native.commit;
 row.registered_at='2026-11-15T11:00:00Z';
 await run();
 assert.equal(writes,0);
 row.registered_at=card.registered_at;
 assert.equal((await run()).completed,1);
 assert.deepEqual(await plan(),[]);
 native.generation='f'.repeat(64);
 assert.equal((await plan()).length,1);
 assert.equal((await run()).completed,1);
 assert.deepEqual(await plan(),[]);
 versions.native_admission=undefined;
 assert.equal((await plan()).length,1);
 await run();
 assert.equal(writes,2);
 versions.native_admission=native;
 row.target='mixed';
 assert.equal((await plan()).length,1);
});

import {checkTelegramInputs,delayedSnapshot,duplicateRecovery,savedCommands} from '../dist/telegram-input-probe.js';

test('Telegram input checks require a qualified payload and a matching operation',async()=>{
 assert.equal(await checkTelegramInputs(Buffer.from('unexpected'),Buffer.from('changed')),null);
 assert.equal(await installedProbe(savedCommands,{...installed,payloads:{hermes:'/tmp/foreign'}}),null);
 assert.equal(reviewedScenario('hermes','functional-check:dev:recovery-duplicate'),duplicateRecovery);
 assert.equal(reviewedScenario('hermes','functional-check:dev:saved-commands'),savedCommands);
 assert.equal(reviewedScenario('hermes','functional-check:dev:snapshot-delayed'),delayedSnapshot);
 assert.equal(reviewedScenario('unknown','functional-check:dev:snapshot-delayed'),undefined);
 const duplicate={...input,operation:"pump после перезапуска с native_duplicate",error_code:"native_duplicate",
   observed:"Вход captured, профиль native_duplicate, сверки квитанции нет",
   expected:"Перед повтором проверяется квитанция исполнителя"};
 assert.equal(functionalScenario(duplicate),duplicateRecovery);
 for(const extra of [{steps:'Ручное восстановление'},{error_code:'unknown'},{title:'RELEASE'},{expected:'Другая операция'}]){
  assert.equal(functionalScenario({...duplicate,...extra}),undefined);
 }
});

test('one accepted Telegram package runs once, returns distinct operation evidence and does not leak owners',async()=>{
 const rows=[member('one',{scenario:delayedSnapshot}),member('one',{scenario:savedCommands}),
  member('two',{scenario:duplicateRecovery}),member('two',{scenario:savedCommands})];
 const sets=currentReviewSets(rows,installed);
 const jobs=new Map(),findings=new Map();
 const call=async(op,data)=>{
  if(op==='get'){
   const row=rows.find(r=>r.id===data.case_id);
   return {case:{id:row.id,revision:1,component_id:'hermes',review_state:'new'},hints:{review:row},
     investigation:findings.get(row.id)??{state:'pending'}};
  }
  if(op==='investigation_claim'){
   const id=randomUUID();jobs.set(id,data);
   return {state:'running',case_id:data.case_id,case_revision:1,investigation_id:id};
  }
  assert.equal(op,'investigation_complete');
  const job=jobs.get(data.investigation_id);
  findings.set(job.case_id,{state:'processed',applicability:'investigated',id:data.investigation_id,result:data.result});
  return {state:'completed',case_id:job.case_id};
 };
 const receipt=verdict=>({verdict,description:'Проверка очереди',fact:verdict});
 const facts={[savedCommands]:receipt('expected_behavior'),[duplicateRecovery]:receipt('confirmed'),[delayedSnapshot]:receipt('fixed')};
 let count=0;
 const generation={...installed,payloads:{hermes:'/opt/brai-components/dev/hermes/'+'1'.repeat(64)}};
 const run=()=>executeFunctionalReviews(call,sets,generation,undefined,async()=>{count++;return facts;});
 assert.deepEqual(await run(),{executed:1,checked:4,completed:4,failed:0});
 assert.equal(count,1);
 assert.equal(new Set([...jobs.values()].map(j=>j.batch_id)).size,4);
 for(const row of rows){
  const {result}=findings.get(row.id);
  assert.equal(result.verdict,facts[row.scenario].verdict);
  assert.match(result.scope.deployment_revision,/^DEV@telegram:[a-f0-9]{64}$/);
  assert.equal(result.evidence[0].source,row.scenario);
  assert.equal(result.evidence[0].fact,result.verdict);
 }
 assert.equal((await run()).executed,0);
 assert.equal(count,1);
});

test("accepted switch proves the current rollout for a group without using stale event logs",async()=>{
 const observation={component_id:"hermes",operation:"Штатный выборочный Codeworks release PR8 в DEV",
  error_code:"ANSIBLE_ROLLOUT_FAILED",observed:"ANSIBLE_ROLLOUT_FAILED в beforeStart.hermes",
  expected:"Подготовка Hermes, установка и независимая проверка проходят",title:"DEV"};
 const scenario=functionalScenario(observation);
 assert.equal(scenario,"release:dev:switch:hermes");
 for(const delta of [{component_id:"auth"},{observed:"ошибка beforeStart.hermes"},{expected:"Быстрее"},
  {operation:"Увеличить скорость"},{title:"DEV RELEASE"},{steps:"PROD"},
  {observed:observation.observed+" Упал Web."},{observed:observation.observed+" Ошибка касается prod."},
  {title:"DEV и удалены все данные"},{steps:"проверить ещё скорость"}]){
  assert.equal(functionalScenario({...observation,...delta}),undefined);
 }
 const receipt={release:randomUUID(),observed_at:"2026-11-10T08:00:00.000Z",commit:installed.components.hermes,sha256:"1".repeat(64)};
 const evidence={...installed,operations:{hermes:receipt},
  tools:{"dev-release.hermes":{sha256:receipt.sha256,version:"dev-release.hermes@"+receipt.commit}}};
 assert.equal(await installedProbe(scenario,{...evidence,environment:"RELEASE"}),null);
 assert.equal(await installedProbe(scenario,{...evidence,components:{hermes:"c".repeat(40)}}),null);
 assert.equal(await installedProbe(scenario,{...evidence,tools:{}}),null);
 assert.notEqual(reviewedScenario("web","functional-check:dev:web-build"),"release:dev:switch:web");
 const previous={scenario,registered_at:"2026-11-09T10:00:00Z"};
 const rows=[member("same",previous),member("same",previous),member("same",{...previous,registered_at:receipt.observed_at}),
  member("same",{...previous,installed_at:"2026-11-11T08:00:00Z"})];
 const completed=[];
 const jobs=new Map();
 const call=async(op,args)=>{
  if(op==="get"){
   const row=rows.find(x=>x.id===args.case_id);
   return {case:{id:row.id,revision:1,component_id:"hermes",review_state:"new"},investigation:{state:"pending"},hints:{review:row}};
  }
  if(op==="investigation_claim"){
   const id=randomUUID();
   jobs.set(id,args);
   return {state:"running",case_id:args.case_id,case_revision:1,investigation_id:id};
  }
  assert.equal(op,"investigation_complete");
  assert.equal(args.result.verdict,"fixed");
  assert.equal(args.result.scope.deployment_revision,"DEV@tool:dev-release.hermes:"+receipt.sha256);
  assert.equal(JSON.parse(args.result.evidence[0].fact).release,receipt.release);
  const job=jobs.get(args.investigation_id);
  completed.push(job.case_id);
  return {state:"completed",case_id:job.case_id};
 };
 const actual=await executeFunctionalReviews(call,currentReviewSets(rows,evidence),evidence);
 assert.deepEqual(actual,{checked:1,executed:1,completed:2,failed:0});
 assert.deepEqual(new Set(completed),new Set(rows.slice(0,2).map(r=>r.id)));
});

test("the deployment step must be the claim, not an incidental mention",()=>{
 const report={component_id:"codeworks",title:"DEV",operation:"Установить принятый PR42 с Diary/Web и сроками ASR",
  observed:"CODEWORKS_EXTERNAL_COMMAND_FAILED в phase=start, component=diary, во втором compose.start.",
  expected:"Установка, независимая проверка и завершение выпуска проходят",error_code:"CODEWORKS_EXTERNAL_COMMAND_FAILED"};
 assert.equal(functionalScenario(report),undefined);
 for(const change of [{steps:"also check data"}, {diagnostic_text:"custom scope"}, {title:"RELEASE"},{error_code:"OTHER"}])
  assert.equal(functionalScenario({...report,...change}),undefined);
});

import {webResult,replayWeb} from '../dist/web-replay.js';
import {operatorReplay} from '../dist/operator-replay.js';

test('sealed replay names stay local to their components, reject incomplete and unrelated versions',async()=>{
 const name='functional-check:dev:large-history';
 const installation={environment:'DEV',components:{web:'b'.repeat(40)},replays:{web:{data:'example'}}};
 const result={history:true,commit:installation.components.web,suite:'f'.repeat(64),lock:'d'.repeat(64)};
 assert.equal(reviewedScenario('web',name),name);
 assert.equal(reviewedScenario('bug-hunt',name),undefined);
 assert.equal(reviewedScenario('web','functional-check:dev:web-build'),'web:dev:prepared-bundle');
 assert.equal(reviewedScenario('web','functional-check:dev:trace'),undefined);
 assert.equal(reviewedScenario('bug-hunt','functional-check:dev:trace'),'functional-check:dev:trace');
 assert.equal(await replayWeb(installation),null);
 assert.equal(await replayWeb({...installation,replays:{web:{commit:'d'.repeat(40),data:'wrong'}}}),null);
 assert.equal(webResult(name,installation,result).verdict,'fixed');
 assert.equal(webResult(name,{...installation,environment:'RELEASE'},result),null);
 for(const change of [{history:false},{history:1},{commit:'e'.repeat(40)},{suite:''},{lock:'a'}])
  assert.equal(webResult(name,installation,{...result,...change}),null);
});

test('one Web run covers several conditions and owners without sharing their verdicts',async()=>{
 const installation={environment:'DEV',components:{web:'b'.repeat(40)},replays:{web:{data:'example'}}};
 const rows=['large-history','large-history','chat-status','chat-media','large-history'].map((key,i)=>
  member(i===4?'y':'x',{component:'web',scenario:'functional-check:dev:'+key}));
 const sets=currentReviewSets(rows,installation);
 const written=[],jobs=new Map();
 const call=async(op,data)=>{
  if(op==='get'){
   const row=rows.find(c=>c.id===data.case_id);
   return {case:{id:row.id,component_id:'web',review_state:'new',revision:1},hints:{review:row},investigation:{state:'pending'}};
  }
  if(op==='investigation_claim'){
   const id=randomUUID();
   jobs.set(id,data);
   return {investigation_id:id,case_id:data.case_id,state:'running',case_revision:1};
  }
  assert.equal(op,'investigation_complete');
  const job=jobs.get(data.investigation_id);
  written.push({...job,source:data.result.evidence[0].source});
  return {state:'completed',case_id:job.case_id};
 };
 let launches=0;
 const probe=async()=>{launches++;return {history:true,media:false,status:true,listEmpty:true,commit:installation.components.web,
  suite:'f'.repeat(64),lock:'d'.repeat(64)};};
 const stats=await executeFunctionalReviews(call,sets,installation,undefined,undefined,probe);
 assert.deepEqual(stats,{executed:1,checked:3,completed:4,failed:1,stages:{"functional-check:dev:chat-media/proof":1}});
 assert.equal(launches,1);
 assert.equal(new Set(written.map(x=>x.batch_id)).size,3);
 for(const job of written)assert.equal(rows.find(r=>r.id===job.case_id).scenario,job.source);
 assert.equal(written.some(job=>job.case_id===rows[3].id),false);
 const failed=await executeFunctionalReviews(call,sets,installation,undefined,undefined,async()=>{throw Error('fixture');});
 assert.equal(failed.failed,4);
 assert.equal(failed.stages['functional-check:dev:large-history/run'],2);
 assert.equal(written.length,4);
});

test('owner replay needs matching service state and the exact owner guard result',async()=>{
 const name='functional-check:dev:native-owner', sha='b'.repeat(64);
 const installation={environment:'DEV',components:{},owner_checked_at:new Date().toISOString(),
  tools:{'regression.native-owner':{sha256:sha,version:'native-owner@'+sha}}};
 const failed={code:1,active:false,conflict:true,absent:true,live:false,program:sha};
 const run=(row,scope=sha)=>operatorReplay(name,{...installation,owner_invocation:sha,
  replays:{'native-owner':{process:sha,...row}}},async()=>scope);
 assert.equal(await run(failed,'c'.repeat(64)),null);
 assert.equal((await run(failed)).verdict,'confirmed');
 for(const change of [{active:true},{code:2},{conflict:false},{live:true},{absent:false},{program:''}])
  assert.equal(await run({...failed,...change}),null);
 assert.equal((await run({code:0,active:true,absent:false,live:true,conflict:false,program:sha})).verdict,'fixed');
});

import {createHash} from 'node:crypto';
import {preparedWeb} from '../dist/web-replay.js';
test('Web preparation requires accepted version plus the exact launcher and build artefacts',async()=>{
 const hash=data=>createHash('sha256').update(data).digest('hex');
 const commit='b'.repeat(40),payloadHash='e'.repeat(64);
 const root='/opt/brai-components/dev/web/'+payloadHash;
 const receipt={release:randomUUID(),observed_at:'2026-11-10T08:00:00.000Z',commit,sha256:'a'.repeat(64)};
 const proof={environment:'DEV',components:{web:commit},operations:{web:receipt},payloads:{web:root},
  tools:{'dev-release.web':{sha256:receipt.sha256,version:'dev-release.web@'+commit}}};
 const server='apps/web/server.js',id='apps/web/.next/BUILD_ID';
 const files=[server,id].map(path=>({path,size:path.length,sha256:hash(path)}));
 const raw=Buffer.from(JSON.stringify({files,componentId:'web',payloadHash,format:'brai-component-runtime-v1'}));
 const read=async path=>path.endsWith('artifact-manifest.json')?raw:Buffer.from(path.slice(root.length+1));
 assert.equal(await preparedWeb(proof,read),null);
 proof.web_manifest=hash(raw);
 assert.equal((await preparedWeb(proof,read)).verdict,'fixed');
 for(const file of [server,id])assert.equal(await preparedWeb(proof,async path=>path.endsWith(file)?Buffer.from('changed'):read(path)),null);
 assert.equal(await preparedWeb({...proof,web_manifest:'1'.repeat(64)},read),null);
 assert.equal(await preparedWeb({...proof,operations:{}},read),null);
 assert.equal(await preparedWeb({...proof,components:{web:'f'.repeat(40)}},read),null);
});

test('synthetic operator replay is limited to the exact code-level retry claim',()=>{
 const o={component_id:'admin',error_code:'RELEASE_MEMOS_REBIND_PROBE_SKIPPED',
  title:'Повтор привязки адаптера',
  operation:'Анализ release_memos_runtime.rebind_embeddings после сбоя probe',
  observed:'Если первый вызов пересоздал адаптер и затем probe завершился ошибкой, второй видит актуальный namespace и возвращает False без повторной пробы модели.',
  expected:'Повтор после неизвестного или неудачного исхода подтверждает работу модели до сообщения об успехе.'};
 const note='Воспроизведено на синтетических зависимостях: два теста не проходят на текущем коде и проходят на черновом изменении. Черновик ещё не проверен в реальном NATS/rollback и не установлен.';
 assert.equal(functionalScenario(o),'admin:synthetic:rebind-after-failure');
 assert.equal(functionalScenario({...o,diagnostic_text:note}),'admin:synthetic:rebind-after-failure');
 assert.equal(functionalScenario({...o,diagnostic_text:note+' Другая реализация.'}),undefined);
 for(const patch of [{component_id:'unknown'},{deployment_revision:'RELEASE'},{title:'PROD'},{expected:'Другое'},
  {component_version:'other'},{diagnostic_text:'на другом операторе'},{steps:'с другим параметром'},
  {run_id:'other'},{conversation_ref:'other'},{evidence_artifact_ids:[randomUUID()]},{operation:'Выполнить привязку'},{observed:'Подтверждён ответ'},{error_code:'OTHER'}])
  assert.equal(functionalScenario({...o,...patch}),undefined);
});

test('scoped replay rejects broad, partial and untrusted input before any write',async()=>{
 const {replaySelected}=await import('../dist/functional-review.js');
 const id=randomUUID();
 let calls=0;
 const call=async(op)=>{calls++;assert.equal(op,'list');return {items:[]}};
 for(const input of [{},{case_ids:[]},{case_ids:[id,id]},{case_ids:[null]},{case_ids:[id],snapshot:{}}])
  await assert.rejects(replaySelected(call,input,installed,[]),/EXPLICIT_DEV_CASES_REQUIRED/);
 await assert.rejects(replaySelected(call,{case_ids:[id]},{...installed,environment:'PROD'},[]),/EXPLICIT_DEV_CASES_REQUIRED/);
 assert.equal(calls,0);
 await assert.rejects(replaySelected(call,{case_ids:[id]},installed,[]),/INCOMPLETE_REPLAY_SCOPE/);
 assert.equal(calls,1);
});

test('scoped replay reserves a corrected report even when a probe is available',async()=>{
 const {replaySelected}=await import('../dist/functional-review.js');
 const row=member('owner',{scenario:'admin:synthetic:rebind-after-failure',component:'admin',target:'unspecified'});
 const item={id:row.id,registered_at:'2026-11-11T00:00:00Z',review_state:'new',revision:1,component_id:'admin'};
 const call=async(op)=>{
  if(op==='list')return {items:[item]};
  assert.equal(op,'get');
  return {case:item,hints:{has_correction:true,review:row},investigation:{state:'pending'}};
 };
 const result=await replaySelected(call,{case_ids:[row.id]},installed,[]);
 assert.deepEqual(result,{executed:0,failed:0,checked:0,completed:0,reserved:1,examined:1,remaining:1});
});

test('receipt for a Web build must postdate both registration and the installed fix',async()=>{
 const commit='a'.repeat(40);
 const proof={environment:'DEV',components:{web:commit},operations:{web:{commit,observed_at:'2026-12-10T00:00:00Z'}}};
 const rows=['09','10','11'].map(day=>member('owner',{component:'web',scenario:'web:dev:prepared-bundle',
  registered_at:'2026-12-01T00:00:00Z',installed_at:'2026-12-'+day+'T00:00:00Z'}));
 const ids=[];
 const call=async(op,data)=>{
  const row=rows.find(x=>x.id===data.case_id);
  if(op==='get')return {case:{id:row.id,revision:1,component_id:'web',review_state:'new'},hints:{review:row},investigation:{state:'pending'}};
  if(op==='investigation_claim'){
   ids.push(data.case_id);
   return {state:'running',case_id:row.id,case_revision:1,investigation_id:randomUUID()};
  }
  return {state:'completed',case_id:ids[0]};
 };
 const result=await executeFunctionalReviews(call,currentReviewSets(rows,proof),proof,async()=>({
  observed_at:proof.operations.web.observed_at,verdict:'fixed',description:'Подтверждена сборка Web',fact:'Проверены файлы'}));
 assert.deepEqual(ids,[rows[0].id]);
 assert.equal(result.completed,1);
});

test('a synthetic generation change is not evidence for another host or operation',async()=>{
 const row={component_id:'server-verification',error_code:'NODE_OWNER_GENERATION_RACE',title:'Проверка владельца',
  operation:'Синтетическая независимая проверка Node runtime при смене accepted',
  observed:'На синтетических данных owner подтвердил одно поколение, а следующая проверка прочитала другое и вернула успех.',
  expected:'Проверка отклоняется, если owner подтвердил другое поколение, чем использованное для чтения манифеста.'};
 const scenario=functionalScenario(row);
 assert.equal(scenario,'admin:synthetic:node-generation');
 for(const change of [{title:'PROD'},{component_id:'unknown'},{error_code:'OTHER'},{component_version:'draft'},
  {deployment_revision:'DEV'},{steps:'Проверка подключения'},{diagnostic_text:'Отдельная программа'}])
  assert.equal(functionalScenario({...row,...change}),undefined);
 assert.equal(await installedProbe(scenario,installed),null);
});

test('a correction cannot displace review of an older confirmed problem after installation',async()=>{
 const {replaySelected}=await import('../dist/functional-review.js');
 const row=member('owner',{component:'web',scenario:'functional-check:dev:chat-media'});
 const item={id:row.id,registered_at:'2026-11-11T00:00:00Z',review_state:'new',revision:1,component_id:'web'};
 const finding={state:'processed',id:randomUUID(),applicability:'investigated',
  result:{verdict:'confirmed',scope:{commit_sha:'a'.repeat(40)},evidence:[]}};
 const call=async(op)=>{
  if(op==='list')return {items:[item]};
  assert.equal(op,'get');
  return {case:item,hints:{has_correction:true,review:row},investigation:finding};
 };
 const result=await replaySelected(call,{case_ids:[row.id]},{environment:'DEV',components:{web:'b'.repeat(40)}},[]);
 assert.equal(result.reserved,0);
 assert.equal(result.stages['functional-check:dev:chat-media/inventory'],1);
 assert.equal(result.remaining,1);
});
