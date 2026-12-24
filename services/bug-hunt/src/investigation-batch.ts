// ABOUTME: Собирает снимок очереди и выполняет ручной пакет расследований.
// ABOUTME: Повторы одной сигнатуры разбираются последовательно внутри группы.
import {randomUUID} from "node:crypto";
import {limits,type Observation} from "./contracts.js";
import {journalFactsMatch,resolvedTarget,currentEventSource,requestWitnessSource,type DiagnosticResult} from "./investigation-contract.js";
import {needsTelegramProbe,telegramRevision} from "./telegram-input-probe.js";
import {needsPlatform,platformRevision} from "./hermes-platform-probe.js";
import {scenarioTool} from "./operator-probe.js";
import {checkDigest,legacyConfirmation,matchesInstallation,type CurrentCheck} from "./apply-current-check.js";
import {exactSignature,prepareExternalProjection} from "./projection.js";

import {attributedTool,currentReviewSets,type ReviewCase,type InstalledVersions,type ReviewHints,type ReviewSet} from "./current-review.js";

export type CallTool = (tool:string,args:Record<string,unknown>)=>Promise<Record<string,unknown>>;
type Card = {id:string; owner_id:string; installation_id:string; component_id:string; revision:number; review_state:string; registered_at:string};
type Investigation = {retry_check?:{check_id:string;proof_hash:string;previous_investigation_id?:string|null};check_only?:boolean;prior_provisional_id?:string;id?:string;state:string; applicability:string; result?:DiagnosticResult};
type CardDetail = {case:Card; investigation:Investigation} & (
 {report:{observation:Observation}} |
 {hints:{review?:ReviewHints;has_correction?:boolean;has_projection:boolean;signature:string|null;client_occurred_at:string|null;error_code?:string;correlation_id?:string;contract_ref?:string;reported_commit?:string}}
);
type Job = {state:string; replayed:boolean; investigation_id:string; case_id:string; case_revision:number; component:string|null; projection:unknown};
type Window = {component:string; since:string; until:string; error_code?:string; correlation_id?:string;contract_ref?:string;reported_commit?:string};
type Facts = Window & {current_scope:DiagnosticResult["scope"]; observed_at:string; facts:unknown[]};
export type DiagnosticInput = Facts | (Window & {unavailable:"no_reader"|"read_failed"|"not_collected"});
type DiagnosticBatch = {diagnostics:Record<string,Facts>; failed_components:string[]; components_without_reader:string[]};
type Candidate = Window & {id:string; revision:number; signature:string|null; known:boolean};
type Snapshot = {as_of:string; examined:number; outcome_unknown?:number; review_sets?:ReviewSet[]; correction_candidates?:string[]; candidates:Candidate[]};
export type EventReview={job:Job;diagnostics:Facts};
type ResolveGroup=(events:EventReview[],onDispatch:()=>void)=>Promise<string[]>;
type Resolve = (job:Job,diagnostics:DiagnosticInput,onDispatch:()=>void)=>Promise<string>;
const second = (date:Date)=>date.toISOString().slice(0,19)+"Z";

async function get(call:CallTool,id:string) {
 return await call("get",{case_id:id,limit:1}) as unknown as CardDetail;
}
function provisionalId(card:CardDetail) {
 const investigation=card.investigation;
 if(investigation.applicability==="exact"&&investigation.prior_provisional_id)return investigation.prior_provisional_id;
 return investigation.state==="processed" && investigation.applicability==="investigated" &&
  investigation.result?.verdict==="insufficient_evidence" ? investigation.id : undefined;
}

const waiting = (card:CardDetail)=>!card.investigation.check_only && card.case.review_state!=="archived" &&
 (card.investigation.state==="pending" || card.investigation.state==="failed" ||
  ("hints" in card && Boolean(provisionalId(card))));

function eventSignal(raw:unknown,commit:string,kind:string) {
 const fact=raw as {unit?:string;event_matches?:Record<string,{count:number;commit_sha:string;first_at?:string}>}|null;
 const event=fact?.event_matches?.[kind];
 if (!event || event.commit_sha!==commit || !Number.isSafeInteger(event.count) || event.count<=0) return;
 return JSON.stringify([fact?.unit,commit,event.first_at,event.count]);
}

function eventVersion(input:DiagnosticInput) {
 if (!("facts" in input)) return;
 const reported=input.reported_commit;
 const historical=Boolean(reported && reported!==input.current_scope?.commit_sha);
 const commit=historical?reported:input.current_scope?.commit_sha;
 if (!commit || !/^[a-f0-9]{40}$/.test(commit)) return;
 return {commit,kind:historical?"error_code+correlation_id+previous_commit":"error_code+correlation_id+commit_sha"};
}

/** Версия из привязанной записи журнала, сверенная сборщиком по квитанции установки. */
export function eventCommit(input:DiagnosticInput):string|undefined {
 const version=eventVersion(input);
 if (version && "facts" in input && Array.isArray(input.facts) && input.facts.some(fact=>eventSignal(fact,version.commit,version.kind))) return version.commit;
}

function hasNewEvent(result:DiagnosticResult,input:DiagnosticInput) {
 const version=eventVersion(input);
 if (!version || !("facts" in input)) return false;
 const prior=new Set<string>();
 for (const item of result.evidence) {
  if (item.source!=="ansible:read_brai_bug_hunt_diagnostics") continue;
  try {
   const {fact}=JSON.parse(item.fact);
   for (const kind of ["error_code+correlation_id+commit_sha","error_code+correlation_id+previous_commit"]) {
    const signal=eventSignal(fact,version.commit,kind);
    if (signal) prior.add(signal);
   }
  } catch { /* У прежнего сборщика мог быть текстовый формат. */ }
 }
 return input.facts.some(fact=>{
  const signal=eventSignal(fact,version.commit,version.kind);
  return signal && !prior.has(signal);
 });
}

/** Enumerates a fixed registration window through the existing paginated, owner-scoped MCP API. */
export async function snapshotQueue(call:CallTool, now:Date, selected?:string[],installed?:InstalledVersions,checks:CurrentCheck[]=[]):Promise<Snapshot> {
 const as_of=now.toISOString();
 const cards:Card[]=[];
 let cursor:string|null=null;
 do {
  const result=await call("list",{limit:limits.maxPage,filters:{registered_to:as_of},...(cursor?{cursor}:{})});
  cards.push(...result.items as Card[]);
  cursor=result.next_cursor as string|null;
 } while (cursor);
 const selectedIds=selected && new Set(selected);
 // Не открываем проверенный точный повтор из-за чужой или устаревшей квитанции.
 const approved=new Set<string>();
 const retries=new Map<string,CurrentCheck>();
 for(const check of checks){
  if(!installed || !matchesInstallation(check,installed))continue;
  retries.set(check.check_id,check);
  for(const item of check.covered)if(item.previous_investigation_id)
   approved.add(JSON.stringify([item.reported_component??check.component,item.id,item.revision,item.binding,item.previous_investigation_id]));
 }
 const candidates:Candidate[]=[];
 const reviewCases:ReviewCase[]=[];
 const corrected:string[]=[];
 let examined=0;
 let unknown=0;
 for (const card of cards) {
  if (card.review_state==="archived" || (selectedIds && !selectedIds.has(card.id))) continue;
  const detail=await get(call,card.id);
  examined++;
  if (detail.investigation.state==="outcome_unknown") unknown++;
  const previous=detail.investigation.result;
  const reviewedEnvironment=previous?.evidence?.find(item=>item.source==="bug-hunt:current-functional-check"||
   item.source===currentEventSource);
  let priorEnvironment:string|undefined,checkedComponent:string|undefined;
  if(reviewedEnvironment){
   try {const seal=JSON.parse(reviewedEnvironment.fact);
    priorEnvironment=seal.environment;
    if(reviewedEnvironment.source==="bug-hunt:current-functional-check" && typeof seal.checked_component==="string")
     checkedComponent=seal.checked_component;} catch { /* Legacy evidence. */ }
  }
  const reportedTarget="hints" in detail && detail.hints.review?.target;
  const review="hints" in detail?detail.hints.review:undefined;
  const clarified=review && previous && priorEnvironment &&
   (reportedTarget==="mixed" || (reportedTarget==="unspecified" && review.observed_target_hint)) &&
   (!review.deployment_target || review.deployment_target===priorEnvironment) &&
   reviewedEnvironment?.source==="bug-hunt:current-functional-check" &&
   resolvedTarget(previous,priorEnvironment,card.id,review.previous_binding??review.binding);
  const target=clarified?priorEnvironment:reportedTarget;
  const component=checkedComponent && card.component_id==="unknown"?review?.lookup_component:card.component_id;
  const current=component?installed?.components[component]:undefined;
  const expectedTool=checkedComponent && attributedTool(checkedComponent);
  const afterInstallation="hints" in detail && !!detail.hints.review?.installed_at;
  // Сама запись установки — только повод проверить. Версию берём из принятой квитанции.
  // Точная квитанция сторонней установки относится только к этой версии и ревизии.
  // При новой установке всегда требуем повтор, даже если исходники совпадают.
  const scopedReceipt=reviewedEnvironment?.source==="bug-hunt:current-functional-check" && !!priorEnvironment && (target===priorEnvironment || target==="unspecified") &&
   !!previous?.scope.commit_sha && previous.scope.deployment_revision===priorEnvironment+"@"+previous.scope.commit_sha &&
   previous.evidence.some(item=>item!==reviewedEnvironment);
  const tool=previous?.scope?.deployment_revision?.match(/^DEV@tool:([a-z][a-z0-9.-]{0,63}):([a-f0-9]{64})$/);
  const toolReceipt=tool && reviewedEnvironment?.source==="bug-hunt:current-functional-check" &&
   priorEnvironment==="DEV" && (target==="unspecified" || target==="DEV") && !previous?.scope.commit_sha &&
   !!previous?.scope.component_version && previous.evidence.some(item=>item!==reviewedEnvironment);
  const staleComponent=checkedComponent!==undefined && (component!==checkedComponent ||
   (expectedTool ? !toolReceipt || tool[1]!==expectedTool : !current));
  const currentTool=toolReceipt && installed?.tools?.[tool[1]];
  const previousOnTarget=installed && (target===installed.environment || (target==="unspecified"&&priorEnvironment===installed.environment));
  // В старом формате проверку оператора могли записать под версией приложения.
  const requiredTool=scenarioTool(review?.scenario);
  const missingTool=requiredTool && target==="DEV" && installed?.environment==="DEV" &&
   (!toolReceipt || tool[1]!==requiredTool);
  const newProof=legacyConfirmation(previous) && review && (
   (review.scenario && target===installed?.environment && current) ||
   approved.has(JSON.stringify([card.component_id,card.id,card.revision,review.binding,detail.investigation.id])));
  const wrongTarget=priorEnvironment && (target==="mixed" || (target!=="unspecified" && target && target!==priorEnvironment) ||
   (!clarified && review?.observed_target_hint && review.observed_target_hint!==priorEnvironment));
  const deployment=previous?.scope?.deployment_revision;
  const mismatchedScope=priorEnvironment && deployment && reviewedEnvironment?.source==="bug-hunt:current-functional-check" &&
   deployment.split("@")[0]!==priorEnvironment;
  const staleInputs=installed?.environment==="DEV" && previous && previousOnTarget &&
   (needsTelegramProbe(review?.scenario)||deployment?.startsWith("DEV@telegram:")) &&
   (!needsTelegramProbe(review?.scenario) || !deployment || deployment!==telegramRevision(installed));
  const stalePlatform=installed && previous && previous.scope.deployment_revision?.startsWith("DEV@sdk2:") &&
   (!needsPlatform(review?.scenario) || previous.scope.deployment_revision!==platformRevision(installed));
  const stale=installed &&
   detail.investigation.state==="processed" && detail.investigation.applicability==="investigated" &&
   previous && !["insufficient_evidence","superseded","obsolete"].includes(previous.verdict) &&
   (staleComponent || wrongTarget || mismatchedScope || staleInputs || stalePlatform || afterInstallation || missingTool || newProof || (toolReceipt ? (!currentTool || (currentTool.sha256!==tool[2] || currentTool.version!==previous.scope.component_version)) :
    (previousOnTarget && !!current && previous.scope.commit_sha!==current) ||
    (previous.verdict==="confirmed" && (!previousOnTarget || !current) && !scopedReceipt)));
  if (!waiting(detail) && !detail.investigation.check_only && !stale && !["running","outcome_unknown"].includes(detail.investigation.state)) continue;
  // Уточнение заменяет только исходное сообщение без собственного решения по существу.
  // После смены версии ранее подтверждённая проблема всё равно требует проверки.
  if ("hints" in detail && detail.hints.has_correction &&
      (detail.investigation.state==="pending" || detail.investigation.state==="failed" || provisionalId(detail)))
   corrected.push(card.id);
  if ("hints" in detail && detail.hints.review) {
   // После обрыва берём предшественника из истории даже при смене описи.
   // Старый worker мог передать только идентификатор попытки и отпечаток квитанции.
   const retry=detail.investigation.state==="failed" && detail.investigation.check_only ? detail.investigation.retry_check:undefined;
   const original=retry && retries.get(retry.check_id);
   const predecessor=retry && "previous_investigation_id" in retry ? retry.previous_investigation_id :
    retry && original && checkDigest(original)===retry.proof_hash?
     original.covered.find(m=>m.id===card.id && m.revision===detail.case.revision &&
      m.binding===review?.binding)?.previous_investigation_id:undefined;
   reviewCases.push({...detail.hints.review,previous_investigation_id:stale?detail.investigation.id:predecessor??provisionalId(detail),
    id:card.id,revision:detail.case.revision,component:card.component_id});
  }
  if(stale||afterInstallation||!waiting(detail))continue;
  // Без старого ID операции просмотр исторического журнала не даст привязанного свидетельства.
  if (provisionalId(detail) && detail.investigation.applicability!=="exact" && "hints" in detail && (!detail.hints.correlation_id || !detail.hints.error_code)) continue;
  const observedAt="hints" in detail?detail.hints.client_occurred_at:detail.report.observation.client_occurred_at;
  const signature="hints" in detail?detail.hints.signature:
   exactSignature(card.installation_id,card.owner_id,detail.report.observation)?.hash??null;
  const registered=Date.parse(card.registered_at);
  const occurred=Date.parse(observedAt??"");
  const historical=Number.isFinite(occurred) && occurred<=registered;
  const code="hints" in detail?detail.hints.error_code:detail.report.observation.error_code;
  const correlation="hints" in detail?detail.hints.correlation_id:detail.report.observation.run_id;
  const correlated=Boolean(code && /^[A-Z][A-Z0-9_:.\-]{2,95}$/.test(code) &&
   correlation && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(correlation));
  // Без клиентских часов ищем конкретную операцию среди сохранённых записей до регистрации.
  const beforeReport=!historical && correlated;
  candidates.push({id:card.id,revision:detail.case.revision,component:card.component_id,
   signature,
   ...(code && /^[A-Z][A-Z0-9_:.\-]{2,95}$/.test(code)?{error_code:code}:{}),
   ...(correlation && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(correlation)?{correlation_id:correlation}:{}),
   ...("hints" in detail && detail.hints.reported_commit?{reported_commit:detail.hints.reported_commit}:{}),
   ...("hints" in detail && detail.hints.contract_ref?{contract_ref:detail.hints.contract_ref}:{}),
   since:second(new Date(historical?occurred:beforeReport?0:registered)),until:second(historical || beforeReport?new Date(registered):now),
   known:detail.investigation.applicability==="exact" && !!detail.investigation.result &&
    (!installed || (target===installed.environment && !!current && detail.investigation.result.scope.commit_sha===current))});
 }
 return {as_of,examined,outcome_unknown:unknown,candidates,review_sets:currentReviewSets(reviewCases,installed),
  ...(corrected.length?{correction_candidates:corrected}:{})};
}

/** Подтверждает только конкретный контракт регистрации по факту от установленного владельца. */
export function expectedReportRejection(input:DiagnosticInput,reference:string,reportedCommit?:string):DiagnosticResult|null {
 if (!/^[0-9a-f]{64}$/.test(reference) || input.component!=="bug-hunt" || !("facts" in input) || !Array.isArray(input.facts)) return null;
 const sha=input.current_scope?.commit_sha;
 if (!sha || (reportedCommit && reportedCommit.trim().toLowerCase()!=="unknown" && reportedCommit!==sha) || !/^[0-9a-f]{40}$/.test(sha) || !Number.isFinite(Date.parse(input.observed_at))) return null;
 const unit="brai-dev-bug-hunt";
 const verified=input.facts.some(raw=>{
  const fact=raw as {unit?:string;event_matches?:Record<string,{count?:number;commit_sha?:string;contract_ref?:string}>}|null;
  const signal=fact?.event_matches?.report_changed_payload_rejected;
  return fact?.unit===unit && signal?.commit_sha===sha && signal.contract_ref===reference && typeof signal.count==="number" && Number.isSafeInteger(signal.count) && signal.count>0;
 });
 if (!verified) return null;
 return {verdict:"expected_behavior",scope:{commit_sha:sha},
  description:"Bug Hunt отклонил повторную регистрацию: содержимое запроса с этим ID изменилось.",
  advice:{kind:"correct_path",text:"Для повтора используйте исходный ID и исходное содержимое. Для нового наблюдения создайте новый ID."},
  evidence:[{source:requestWitnessSource,observed_at:input.observed_at,
   fact:"Журнал владельца подтвердил сравнение содержимого для этой операции и отказ IDEMPOTENCY_CONFLICT в проверенной версии."}]};
}

/** Returns windows for pending cards that have no exact prior result. Ansible owns reader selection. */
export function diagnosticWindows(snapshot:Snapshot) {
 return snapshot.candidates.filter(card=>!card.known)
  .map(({id,component,since,until,error_code,correlation_id,contract_ref,reported_commit})=>({id,component,since,until,
   ...(error_code?{error_code}:{}),...(correlation_id?{correlation_id}:{}),...(contract_ref?{contract_ref}:{}),...(reported_commit?{reported_commit}:{}),
  }));
}

/** Uses the requested concurrency across distinct signatures, claiming work immediately before dispatch. */
export async function runBatch(call:CallTool,snapshot:Snapshot,batch:DiagnosticBatch,parallelism:number,
  checkProvider:()=>Promise<string|null>,resolve:Resolve,batchId?:string,installed?:InstalledVersions,resolveGroup?:ResolveGroup) {
 if (!Number.isSafeInteger(parallelism) || parallelism<1) throw new Error("INVALID_INVESTIGATION_PARALLELISM");
 const groups=new Map<string,Candidate[]>();
 const membership=new Map<string,string>();
 if(installed && resolveGroup)for(const set of snapshot.review_sets??[])
  for(const member of set.members)membership.set(member.id,set.representative);
 for (const card of snapshot.candidates) {
  const key=membership.get(card.id)??card.signature??card.id;
  const group=groups.get(key)??[];
  group.push(card);
  groups.set(key,group);
 }
 const queue=[...groups.values()].values();
 const withoutReader=new Set(batch.components_without_reader);
 const failedReaders=new Set(batch.failed_components);
 const counts={reused:0,completed:0,completed_without_diagnostics:0,failed:0,skipped:0,unresolved:snapshot.outcome_unknown??0,blocked:0,model_started:0,model_peak:0};
 let modelActive=0;
 let providerCheck:Promise<string|null>|undefined;
 let blockedCode:string|null=null;
 async function run(card:Candidate,pending:Map<string,EventReview[]>) {
  const detail=await get(call,card.id);
  if (!waiting(detail) || detail.case.revision!==card.revision) return "skipped";
  const version=installed?.components[card.component];
  const target="hints" in detail?detail.hints.review?.target:undefined;
  const hints="hints" in detail?detail.hints:undefined;
  const localTarget=target===installed?.environment;
  if(hints?.review?.installed_at || (installed && hints?.review?.observed_target_hint && hints.review.observed_target_hint!==installed.environment) || (installed && (!version || (!localTarget && target!=="unspecified"))))return "skipped";
  const known=detail.investigation.applicability==="exact" && detail.investigation.result &&
   (!installed || (localTarget && detail.investigation.result.scope.commit_sha===version)) && detail.investigation.result;
  const hasProjection="hints" in detail?detail.hints.has_projection:
   !!prepareExternalProjection(detail.report.observation,[detail.case.owner_id]);
  const {component,since,until}=card;
  let diagnostics:DiagnosticInput=batch.diagnostics[card.id]??{component,since,until,
   unavailable:withoutReader.has(component)?"no_reader":failedReaders.has(component)?"read_failed":"not_collected"};
  const currentRef="hints" in detail ? detail.hints.contract_ref : undefined;
  const reportedCommit="hints" in detail ? detail.hints.reported_commit : undefined;
  if ("facts" in diagnostics) diagnostics={...diagnostics,reported_commit:reportedCommit};
  if(installed && !known && "facts" in diagnostics &&
     !journalFactsMatch(installed.environment,component,diagnostics.facts))return "skipped";
  const expected=(!installed || installed.environment==="DEV") && currentRef && currentRef===card.contract_ref && component===diagnostics.component && since===diagnostics.since && until===diagnostics.until && card.error_code==="IDEMPOTENCY_CONFLICT" && card.correlation_id
   ? expectedReportRejection(diagnostics,currentRef,reportedCommit) : null;
  const previous=provisionalId(detail);
  if (previous && !known) {
   const sameWindow=component===diagnostics.component && since===diagnostics.since && until===diagnostics.until;
   if (!batchId || !sameWindow || (!expected && (!hasProjection || !hasNewEvent(detail.investigation.result!,diagnostics)))) return "skipped";
  }
  if(installed && !known){
   if(!("facts" in diagnostics) || diagnostics.current_scope.commit_sha!==version ||
      component!==detail.case.component_id || component!==diagnostics.component || since!==diagnostics.since ||
      until!==diagnostics.until || hints?.error_code!==card.error_code || hints?.correlation_id!==card.correlation_id)
    return "skipped";
   if(!localTarget && (hints?.review?.observed_target_hint && hints.review.observed_target_hint!==installed.environment ||
       !card.correlation_id || !card.error_code || eventCommit(diagnostics)!==version))return "skipped";
  }
  if(installed && !known && !expected){
   // Текст карточки и состояние службы сейчас не доказывают исход указанной операции.
   // Карточка уже вошла в общий план фактической проверки.
   if(!("facts" in diagnostics) || !eventCommit(diagnostics) || eventCommit(diagnostics)!==diagnostics.current_scope.commit_sha) return "skipped";
  }
  if (!known && !expected && hasProjection) {
   const check=providerCheck??=checkProvider();
   const block=await check;
   if (block) {
    blockedCode=block;
    return "blocked";
   }
   // AIDEV-NOTE: Успех нельзя кешировать на пакет: доступ может пропасть между двумя запросами.
   if(providerCheck===check) providerCheck=undefined;
  }
  const job=await call("investigation_claim",{request_id:randomUUID(),case_id:card.id,...(batchId?{batch_id:batchId,expected_case_revision:card.revision}:{}),...(previous?{previous_investigation_id:previous}:{})}) as unknown as Job;
  if (job.state!=="running" || job.replayed) return "skipped";
  if (job.case_revision!==card.revision) {
   await call("investigation_fail",{request_id:randomUUID(),investigation_id:job.investigation_id});
   return "skipped";
  }
  if (known) {
   await call("investigation_complete",{request_id:randomUUID(),investigation_id:job.investigation_id,result:known});
   return "reused";
  }
  if (expected) {
   await call("investigation_complete",{request_id:randomUUID(),investigation_id:job.investigation_id,result:expected});
   return "completed";
  }
  const missingDiagnostics="unavailable" in diagnostics;
  if (!job.projection) {
   await call("investigation_fail",{request_id:randomUUID(),investigation_id:job.investigation_id});
   return "failed";
  }
  // Перечитываем разделение доступа при захвате. Состав плана не даёт права смешивать данные.
  if(installed && resolveGroup && hints?.review?.owner_scope && "facts" in diagnostics){
   const scope=JSON.stringify([hints.review.owner_scope,target,component,version,hints.review.excluded?card.id:null]);
   const entries=pending.get(scope)??[];
   entries.push({job,diagnostics});
   pending.set(scope,entries);
   return "queued";
  }
  let dispatched=false;
  try {
   const state=await resolve(job,diagnostics,()=>{
    if (dispatched) return;
    dispatched=true;
    modelActive++;
    counts.model_started++;
    counts.model_peak=Math.max(counts.model_peak,modelActive);
   });
   if (state!=="completed") return "failed";
   return missingDiagnostics?"completed_without_diagnostics":"completed";
  } finally {
   if (dispatched) modelActive--;
  }
 }
 async function work() {
  for (const group of queue) {
   const pending=new Map<string,EventReview[]>();
   for (const card of group) {
    try {
     const outcome=await run(card,pending);
     if(outcome==="queued")continue;
     counts[outcome]++;
     if (outcome==="completed_without_diagnostics") counts.completed++;
    } catch {
     // AIDEV-NOTE: При неизвестном исходе claim/turn карточка остаётся привязанной к исходной попытке.
     counts.unresolved++;
    }
   }
   for(const events of pending.values()){
    let dispatched=false;
    try{
     const states=await resolveGroup!(events,()=>{
      if(dispatched)return;
      dispatched=true;
      modelActive++;
      counts.model_started++;
      counts.model_peak=Math.max(counts.model_peak,modelActive);
     });
     for(const [index] of events.entries()){
      if(states[index]==="completed")counts.completed++;
      else if(states[index]==="failed")counts.failed++;
      else counts.unresolved++;
     }
    }catch{counts.unresolved+=events.length;}
    finally{if(dispatched)modelActive--;}
   }
  }
 }
 await Promise.all(Array.from({length:Math.min(parallelism,groups.size)},work));
 return {as_of:snapshot.as_of,examined:snapshot.examined,candidates:snapshot.candidates.length,...counts,blocked_code:blockedCode};
}
