// ABOUTME: Планирует совместную проверку функциональных наблюдений одной установки.
// ABOUTME: Предложения сходства помогают выбрать материал и не переносят вердикт.
import {taskFamily} from "./task-replay.js";
import type {Observation} from "./contracts.js";
import type {ReportTarget} from "./projection.js";
export {reportTarget} from "./projection.js";

export interface InstalledVersions {
 web_manifest?:string;
 owner_invocation?:string;
 owner_checked_at?:string;
 replays?:Partial<Record<"node-generation"|"compose"|"trace"|"vector"|"rebind",{data:string}>> & {
  web?:{commit:string;data:string};
  "native-owner"?:{program:string;process:string;code:number;active:boolean;absent:boolean;live:boolean;conflict:boolean};
 };
 operations?:Record<string,import("./release-probe.js").OperationReceipt>;native_admission?:{commit:string;observed_at:string;receipt:string;generation:string;platform:{key:string;receipt:string;patch:string;engine:string}};environment:string;components:Record<string,string>;payloads?:Record<string,string>;tools?:Record<string,{sha256:string;version:string}>}

export interface ReviewHints {
 registered_at?:string;
 previous_binding?:string;
 deployment_target?:"DEV"|"RELEASE"|"PROD";
 installed_at?:string;
 report_ref?:string;
 family?:string;
 lookup_component?:string;
 scenario?:string;
 owner_scope:string;
 binding:string;
 observed_target_hint?:"DEV"|"RELEASE"|"PROD";
 target:ReportTarget;
 source:string;
 group_id:string|null;
 excluded:boolean;
 suspected_type:string|null;
 suspected_impact:string|null;
 related:string[];
}

export interface ReviewCase extends ReviewHints {
 id:string;
 revision:number;
 previous_investigation_id?:string;
 component:string;
}

export interface ReviewSet {
 representative:string;
 current_commit?:string;
 target:ReportTarget;
 members:{reported_component?:string;installed_at?:string;scenario?:string;id:string;revision:number;previous_investigation_id?:string;binding:string;source:string;observed_target_hint?:ReviewHints["observed_target_hint"];group_id:string|null;suspected_type:string|null}[];
 component:string;
}

/** Ключ совместного поиска. Никогда не используется для переноса заключения. */
export function operationFamily(o:Observation):string|undefined {
 const op=o.operation.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu," ");
 const code=o.error_code?.trim().toUpperCase().replace(/^HTTP[ _-]?(\d{3})$/,"HTTP_$1");
 const text=[o.title,op,o.observed].join(" ");
 if(!op)return;
 // Контекст перед запуском команды бывает разным. Сопоставляем саму команду,
 // её этап и наблюдаемый код. Ни один такой ключ не назначает результат или контур.
 if(code==="INPUT_OWNERSHIP" && /\bverify\.yml\b/u.test(op) &&
    /\bINPUT_OWNERSHIP\b/u.test(o.observed) &&
    /(?:\bNode runtime\b|\bRequire successful accepted runtime owner verification\b)/iu.test(o.observed))
  return "admin:verify:node-ownership";
 if(o.component_id==="hermes" && code==="RELEASE_NATIVE_TELEGRAM_NOT_CONNECTED" &&
    /\brelease\b/u.test(op) && /\btelegram\b/u.test(op) &&
    /\bRELEASE_NATIVE_TELEGRAM_NOT_CONNECTED\b/u.test(o.observed) && /(?:возврат[ае]|откат[ае])/iu.test(o.observed))
  return "hermes:telegram:rollback-connect";
 if(/(?:^|\s)открыть\s/u.test(op) && /\bdesktop\b/u.test(op) && /\bbb\b/iu.test(op+" "+o.observed) &&
    /(?:сесси|вкладк|browser.automation)/iu.test(op) &&
    /(?:\bHTTP 504\b|timed out waiting|не вернул вывода более минут)/iu.test(o.observed))
  return "bb:browser:desktop-open-timeout";
 if(/\bbb thread background-tasks stop\b/u.test(op)&&/\brunning\b/iu.test(text)&&
    /\b(?:404|background_task_not_running)\b/iu.test(text))return taskFamily;
 if(/\bweb_extract\b/iu.test(text)&&/\bsearch[-_ ]only\b/iu.test(text))return "web_extract:search-only";
 if(/\btranscription_request_submit\b/u.test(op)&&/\boutcome_unknown\b/iu.test(text)&&
    /\bnot_ready\b/iu.test(text)&&/\b(?:INVALID_ARGUMENT|actualModel[ =:]+null)\b/iu.test(text))
  return "transcription:submit:outcome-unknown";
 if(/\bdialogues_(?:exchange|context_ack)\b/iu.test(op) || (o.component_id==="dialogues"&&/\bMCP\b/iu.test(text))){
  const status=code?.match(/^HTTP_(\d{3})$/)?.[1]??o.observed.match(/\bHTTP[ _-]?(\d{3})\b/iu)?.[1];
  if(status)return "dialogues:mcp:HTTP_"+status;
  if(/\bdialogues_exchange\b/u.test(op)&&/транспорт MCP.*ошибку отправки HTTP/iu.test(o.observed))return "dialogues:mcp:transport";
 }
 // Нет кода ошибки — сравниваем точную операцию с ожидаемым результатом.
 // Один лишь общий текст «сбой» не должен связывать разные действия.
 if(!code||code==="UNKNOWN"||!/[A-Z0-9]/u.test(code))
  return o.expected?.trim()?JSON.stringify([op,null,o.expected.normalize("NFKC").trim().replace(/\s+/gu," ")]):undefined;
 return JSON.stringify([op,code]);
}

/** Подсказка для совместного поиска. Владельца и версию заявки определяют отдельно. */
export function lookupComponent(o:Observation,family:string|undefined) {
 if(o.component_id!==undefined && o.component_id!=="unknown")return;
 if(family==="admin:verify:node-ownership")return "admin";
 if(family==="bb:browser:desktop-open-timeout")return "bb-browser-automation";
 if(family==="bb:background-tasks:stop:stale")return "bb";
 if(family==="transcription:submit:outcome-unknown")return "transcription";
 if(family?.startsWith("dialogues:mcp:"))return "dialogues";
}
// Только явное соответствие. Внешний инструмент не подменяет установленную службу.
export function attributedTool(component:string) {
 return component==="bb"?"bb":undefined;
}
function searchComponent(c:ReviewCase) {
 return c.component==="unknown" && c.family && !c.scenario && !c.excluded && c.lookup_component || c.component;
}

/** Группа из интерфейса сохраняется. Для общей проверки выделяем совпадающие условия. */
function condition(card:ReviewCase) {
 return card.scenario ? ["scenario",card.scenario] : card.family ? ["operation",card.family] : null;
}

/** Сохраняет принятые группы и берёт только прямых соседей представителя. */
export function currentReviewSets(cases:ReviewCase[],installed?:InstalledVersions):ReviewSet[] {
 const clusters=new Map<string,ReviewCase[]>();
 const byCase=new Map<string,ReviewCase[]>();
 for(const card of cases){
  const key=JSON.stringify([card.owner_scope,searchComponent(card),card.target,card.excluded?"excluded":"group",
   card.excluded?card.id:card.group_id??card.id,condition(card),card.observed_target_hint]);
  const cluster=clusters.get(key)??[];
  cluster.push(card);
  clusters.set(key,cluster);
  byCase.set(card.id,cluster);
 }
 const adjacent=new Map<ReviewCase[],Set<ReviewCase[]>>();
 for(const cluster of clusters.values()) adjacent.set(cluster,new Set());
 // Для каждой семьи используем звезду, чтобы одинаковые заявки не создавали квадратичный граф.
 const families=new Map<string,ReviewCase[]>();
 for(const card of [...cases].sort((a,b)=>a.id.localeCompare(b.id))){
  const own=byCase.get(card.id)!;
  if(!card.excluded && (card.family||card.scenario)){
   const key=JSON.stringify([card.owner_scope,searchComponent(card),card.target,card.observed_target_hint,
    card.scenario,card.scenario?undefined:card.family]);
   const anchor=families.get(key);
   if(!anchor)families.set(key,own);
   else if(anchor!==own){
    adjacent.get(anchor)!.add(own);
    adjacent.get(own)!.add(anchor);
   }
  }
  if(card.excluded)continue;
  for(const id of card.related){
   const other=byCase.get(id);
   if(!other||other===own||other[0].owner_scope!==card.owner_scope||searchComponent(other[0])!==searchComponent(card)||other[0].target!==card.target||
    other[0].excluded)continue;
   if(JSON.stringify(condition(card))!==JSON.stringify(condition(other[0])) ||
      (card.observed_target_hint && other[0].observed_target_hint && card.observed_target_hint!==other[0].observed_target_hint))continue;
   adjacent.get(own)!.add(other);
   adjacent.get(other)!.add(own);
  }
 }
 const impact=(c:ReviewCase)=>({critical:4,high:3,medium:2,low:1}[c.suspected_impact??'']??0);
 const rank=(a:ReviewCase,b:ReviewCase)=>impact(b)-impact(a)||Number(b.suspected_type==='suspected_defect')-Number(a.suspected_type==='suspected_defect')||a.id.localeCompare(b.id);
 for(const cluster of clusters.values())cluster.sort(rank);
 const ordered=[...clusters.values()].sort((a,b)=>adjacent.get(b)!.size-adjacent.get(a)!.size||rank(a[0],b[0]));
 const taken=new Set<ReviewCase[]>();
 const sets:ReviewSet[]=[];
 for(const cluster of ordered){
  if(taken.has(cluster))continue;
  taken.add(cluster);
  const members=[...cluster];
  let hint=cluster[0].observed_target_hint;
  const neighbors=[...adjacent.get(cluster)!].sort((a,b)=>rank(a[0],b[0]));
  for(const other of neighbors){
   if(taken.has(other))continue;
   const candidate=other[0].observed_target_hint;
   if(hint && candidate && hint!==candidate)continue;
   hint??=candidate;
   taken.add(other);
   members.push(...other);
  }
  const first=cluster[0];
  const component=searchComponent(first);
  const version=installed?.environment===first.target && members.every(m=>m.component===component)
   ? installed.components[component] : undefined;
  sets.push({representative:first.id,target:first.target,component,
   ...(version&&/^[0-9a-f]{40}$/.test(version)?{current_commit:version}:{}),
   members:members.sort(rank).map(({component:reported,id,revision,binding,source,group_id,suspected_type,previous_investigation_id,observed_target_hint,scenario,installed_at})=>({id,revision,...(reported!==component?{reported_component:reported}:{}),...(installed_at?{installed_at}:{}),...(scenario?{scenario}:{}),binding,source,group_id,suspected_type,...(observed_target_hint?{observed_target_hint}:{}),...(previous_investigation_id?{previous_investigation_id}:{})}))});
 }
 return sets;
}
