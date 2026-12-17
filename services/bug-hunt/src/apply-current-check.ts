// ABOUTME: Применяет одну проверенную оператором квитанцию к явному списку наблюдений.
// ABOUTME: Совпадение группы, оценки сходства или класса не разрешает закрыть карточку.
import {createHash} from "node:crypto";
import {telegramRevision,needsTelegramProbe} from "./telegram-input-probe.js";
import {platformRevision} from "./hermes-platform-probe.js";
import {canonical} from "./contracts.js";
import {currentEventSource,resolvedTarget,validateInvestigation,type DiagnosticResult} from "./investigation-contract.js";
import type {CallTool} from "./investigation-batch.js";
import {taskSource} from "./task-replay.js";
import {attributedTool} from "./current-review.js";
import type {ReviewHints,ReviewSet,InstalledVersions} from "./current-review.js";

interface Covered {last_event_at?:string;report_ref?:string;reported_component?:"unknown";id:string; revision:number; binding:string; previous_investigation_id?:string}
export interface CurrentCheck {
 check_id:string; component:string; environment:"DEV"|"RELEASE"|"PROD"; commit_sha?:string; tool?:string;
 result:DiagnosticResult; covered:Covered[];
}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const currentCheckSource="bug-hunt:current-functional-check";

/** SHA из старого заключения не указывает, где проверяли исходную операцию. */
export function legacyConfirmation(result:DiagnosticResult|undefined) {
 return result?.verdict==="confirmed" &&
  !result.evidence.some(e=>e.source===currentCheckSource || e.source===currentEventSource);
}

function operationId(value:unknown) {
 const bytes=createHash("sha256").update(canonical(value)).digest().subarray(0,16);
 bytes[6]=(bytes[6]&15)|80;
 bytes[8]=(bytes[8]&63)|128;
 const hex=bytes.toString("hex");
 return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}

/** У внешнего инструмента проверяем отпечаток исполняемого файла или опубликованной схемы. */
export function matchesInstallation(check:CurrentCheck,installation:InstalledVersions) {
 const scope=check.result?.scope;
 if(!scope || installation.environment!==check.environment)return false;
 if(scope.deployment_revision?.startsWith("DEV@sdk2:") &&
    (check.component!=="hermes" || scope.deployment_revision!==platformRevision(installation)))return false;
 if(scope.deployment_revision?.startsWith("DEV@telegram:") &&
    (check.component!=="hermes" || scope.deployment_revision!==telegramRevision(installation) ||
     !needsTelegramProbe(check.result.evidence?.[0]?.source)))return false;
 if(check.tool===undefined){
  if(scope.deployment_revision!==undefined && scope.deployment_revision!==check.environment+"@"+check.commit_sha &&
     !scope.deployment_revision.startsWith("DEV@sdk2:") && !scope.deployment_revision.startsWith("DEV@telegram:"))return false;
  return !!check.commit_sha && /^[a-f0-9]{40}$/.test(check.commit_sha) &&
   installation.components[check.component]===check.commit_sha && scope.commit_sha===check.commit_sha;
 }
 const tool=installation.tools?.[check.tool];
 return installation.environment==="DEV" && /^[a-z][a-z0-9.-]{0,63}$/.test(check.tool) &&
  !!tool && /^[a-f0-9]{64}$/.test(tool.sha256) && !!tool.version?.trim() && scope.component_version===tool.version &&
  check.commit_sha===undefined && scope.commit_sha===undefined &&
  scope.deployment_revision==="DEV@tool:"+check.tool+":"+tool.sha256;
}

export function checkDigest(check:CurrentCheck) {
 const members=[...check.covered].sort((a,b)=>a.id.localeCompare(b.id));
 return createHash("sha256").update(canonical([check.check_id,check.component,check.environment,
  check.commit_sha??check.result.scope.deployment_revision,check.result,members])).digest("hex");
}

/** Доверенный оператор передаёт проверенную версию отдельно от квитанции и отчётов. */
export async function applyCurrentCheck(call:CallTool,check:CurrentCheck,installation:InstalledVersions,selected?:Set<string>) {
 if(!check||!uuid.test(check.check_id)||!Array.isArray(check.covered)||!check.covered.length||
  !["DEV","RELEASE","PROD"].includes(check.environment)||installation.environment!==check.environment||
  !matchesInstallation(check,installation)||!["confirmed","fixed","expected_behavior"].includes(check.result.verdict)||
  !Array.isArray(check.result.evidence)||!check.result.evidence.length||
  check.result.evidence.some(entry=>entry.source===currentCheckSource))throw Error("CURRENT_CHECK_INVALID");
 const ids=new Set<string>();
 for(const item of check.covered){
  if(!item||!uuid.test(item.id)||ids.has(item.id)||!Number.isSafeInteger(item.revision)||item.revision<1||
   !/^[a-f0-9]{64}$/.test(item.binding)||(item.previous_investigation_id!==undefined&&!uuid.test(item.previous_investigation_id)))throw Error("CURRENT_CHECK_INVALID");
  ids.add(item.id);
 }
 const attributed=check.covered.some(item=>item.reported_component!==undefined);
 const tool=attributedTool(check.component);
 if(attributed && (check.environment!=="DEV"||check.component==="unknown"||
    (tool ? check.tool!==tool : check.tool!==undefined||!check.commit_sha||
     check.result.scope.deployment_revision!=="DEV@"+check.commit_sha)||
    check.covered.some(item=>item.reported_component!==undefined&&item.reported_component!=="unknown")))
  throw Error("CURRENT_CHECK_INVALID");
 const members=[...check.covered].sort((a,b)=>a.id.localeCompare(b.id));
 const representative=members[0].id;
 const identity=check.tool ? {tool_revision:check.result.scope.deployment_revision,component_version:check.result.scope.component_version}
  : {commit_sha:check.commit_sha,...(check.result.scope.deployment_revision?.startsWith("DEV@sdk2:")?
    {sdk_revision:check.result.scope.deployment_revision}:check.result.scope.deployment_revision?.startsWith("DEV@telegram:")?
    {probe_revision:check.result.scope.deployment_revision}:{})};
 const proofHash=checkDigest(check);
 const result={...check.result,evidence:[...check.result.evidence,{source:currentCheckSource,
  observed_at:check.result.evidence[0].observed_at,fact:JSON.stringify({check_id:check.check_id,environment:check.environment,proof_hash:proofHash,...(attributed?{checked_component:check.component}:{})})}]};
 validateInvestigation("complete",{request_id:check.check_id,investigation_id:check.check_id,result});
 const actions=[];
 const targetProof=members.length===1 && resolvedTarget(result,check.environment,representative,members[0].binding);
 // Сервер сверяет исходную операцию до создания задания. Текст остаётся в карточке.
 const targetBinding=targetProof ? createHash("sha256").update(canonical([members[0].binding,
  JSON.parse(result.evidence.find(e=>e.source==="operator:verified-target")!.fact).operation_hash])).digest("hex") : undefined;
 let owner:string|undefined;
 for(const item of members){
  const row=await call("get",{case_id:item.id,limit:1});
  const details=row.case as {id:string;revision:number;review_state:string;component_id:string};
  const hints=(row.hints as {review?:ReviewHints})?.review;
  if(!hints||!hints.owner_scope||details.id!==item.id||details.component_id!==(item.reported_component??check.component)||
   (item.reported_component && (hints.lookup_component!==check.component||hints.excluded||hints.scenario))||
   (check.result.evidence[0].source===taskSource && (!item.report_ref || item.report_ref!==hints.report_ref ||
    !(Date.parse(item.last_event_at??"")<=Date.parse(hints.registered_at??""))))||
   (members.length>1 && hints.excluded) || details.revision!==item.revision||
   hints.binding!==item.binding||details.review_state==="archived"||
   (hints.deployment_target && hints.deployment_target!==check.environment)||
   (hints.observed_target_hint && hints.observed_target_hint!==check.environment && !(hints.target==="unspecified" && targetProof))||
   (hints.target!=="unspecified"&&hints.target!==check.environment&&
    !(hints.target==="mixed"&&resolvedTarget(result,check.environment,item.id,item.binding)))||(owner&&owner!==hints.owner_scope))throw Error("CURRENT_CHECK_SCOPE_CHANGED");
  owner=hints.owner_scope;
  const finding=row.investigation as {id?:string;state?:string;result?:DiagnosticResult};
  // Никогда не засчитываем квитанцию, полученную до установки, в качестве повторной проверки.
  if(hints.installed_at && (!Number.isFinite(Date.parse(hints.installed_at)) ||
      check.result.evidence.some(e=>!(Date.parse(e.observed_at)>Date.parse(hints.installed_at!)))))throw Error("CURRENT_CHECK_PRECEDES_INSTALLATION");
  const alreadyRecorded=finding.result?.evidence.some(entry=>entry.source===currentCheckSource&&entry.fact===result.evidence.at(-1)!.fact);
  if(selected && !selected.has(item.id) && !alreadyRecorded)continue;
  const clarify=targetProof && (hints.target==="mixed" ||
   (hints.target==="unspecified" && hints.observed_target_hint && hints.observed_target_hint!==check.environment));
  actions.push({item,alreadyRecorded,clarify,failedAttempt:["failed","outcome_unknown"].includes(finding.state??"")?finding.id:undefined});
 }
 let completed=0,reused=0,unavailable=0;
 for(const {item,alreadyRecorded,clarify,failedAttempt} of actions){
  if(alreadyRecorded){reused++;continue;}
  const key=[check.check_id,item.id,item.revision,...(failedAttempt?[failedAttempt]:[])];
  const job=await call("investigation_claim",{request_id:operationId([...key,"claim"]),batch_id:check.check_id,
   case_id:item.id,expected_case_revision:item.revision,current_check:{representative,proof_hash:proofHash,...identity,...(clarify?{target_binding:targetBinding}:{})},...(!failedAttempt&&item.previous_investigation_id?{previous_investigation_id:item.previous_investigation_id}:{})});
  if(job.state==="no_work"){unavailable++;continue;}
  if(job.state!=="running"||job.case_id!==item.id||job.case_revision!==item.revision)throw Error("CURRENT_CHECK_CLAIM_CHANGED");
  const done=await call("investigation_complete",{request_id:operationId([...key,"complete"]),investigation_id:job.investigation_id,result});
  if(done.state!=="completed"||done.case_id!==item.id)throw Error("CURRENT_CHECK_NOT_RECORDED");
  completed++;
 }
 return {completed,reused,unavailable};
}

/** Ищем проверку по конкретному входу до чтения исторического журнала.
 * Наличие одной подходящей заявки не даёт права завершить остальные заявки группы.
 */
export function reviewEvidence(sets:ReviewSet[],installed:InstalledVersions,checks:CurrentCheck[]) {
 const plan=new Map(sets.flatMap(set=>set.members.map(m=>[m.id,m] as const)));
 const index=new Map<string,CurrentCheck[]>();
 for(const check of checks){
  if(!matchesInstallation(check,installed))continue;
  for(const input of check.covered){
   const member=plan.get(input.id);
   if(!member || member.revision!==input.revision || member.binding!==input.binding ||
      member.previous_investigation_id!==input.previous_investigation_id)continue;
   if(member.installed_at && !check.result.evidence.every(e=>Date.parse(e.observed_at)>Date.parse(member.installed_at!)))continue;
   const found=index.get(input.id)??[];
   found.push(check);
   index.set(input.id,found);
  }
 }
 const selected=new Map<CurrentCheck,Set<string>>();
 const disputed=new Set<string>();
 for(const [id,proofs] of index){
  // Не выбирать между различными выводами по порядку файлов или по дате.
  const [first]=proofs;
  if(proofs.some(p=>p!==first && (p.check_id!==first.check_id || canonical(p)!==canonical(first)))){
   disputed.add(id);
   continue;
  }
  const ids=selected.get(first)??new Set<string>();
  ids.add(id);
  selected.set(first,ids);
 }
 return {selected,disputed};
}

/** Противоречие в проверенных фактах должен видеть контроль прохода.
 * Пропускаем такой вход только на этапе исполнения, сохраняя его в обоих полных планах.
 */
export function remainingEvidence<T extends {id:string}>(sets:ReviewSet[],candidates:T[],disputed:Set<string>) {
 if(!disputed.size)return {sets,candidates};
 const groups=sets.map(set=>{
  const members=set.members.filter(m=>!disputed.has(m.id));
  return {...set,members,representative:disputed.has(set.representative)?members[0]?.id:set.representative};
 }).filter(set=>set.members.length);
 return {sets:groups,candidates:candidates.filter(c=>!disputed.has(c.id))};
}

/** Ручной выбор квитанции по ID не снимает противоречия в защищённой описи. */
export function approvedCurrentCheck(id:unknown,installed:InstalledVersions,checks:CurrentCheck[],sets:ReviewSet[]) {
 const approved=checks.find(check=>check.check_id===id);
 if(!approved||!matchesInstallation(approved,installed))throw Error("CURRENT_CHECK_NOT_APPROVED");
 const {disputed,selected}=reviewEvidence(sets,installed,checks);
 if(disputed.size)throw Error("CURRENT_CHECK_CONFLICT");
 return {approved,ids:selected.get(approved)??new Set<string>()};
}
