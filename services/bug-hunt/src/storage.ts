// ABOUTME: Хранит наблюдения, квитанции и аудит в собственной PostgreSQL БД.
// ABOUTME: Транзакционные блокировки сохраняют атомарность повторов и конкурентного разбора.
import {createHash,createHmac,randomUUID,timingSafeEqual} from "node:crypto";
import type {Pool,PoolClient} from "pg";
import {createTransaction} from "./transaction.js";
import type {RemediationInput} from "./operator.js";
import {Fault,RequestContentConflict,canonical,type Principal,type Observation,type ReportInput,type GetInput,type ListInput} from "./contracts.js";
import {enqueueProcessing} from "./processing-store.js";
import {assertReviewTransition,type Store} from "./domain.js";
import {needsTelegramProbe} from "./telegram-input-probe.js";
import {functionalScenario,reviewedScenario} from "./functional-review.js";
import {taskFamily,taskRef} from "./task-replay.js";
import {currentCheckSource} from "./apply-current-check.js";
import {attributedTool,lookupComponent,operationFamily,reportTarget} from "./current-review.js";
import {deploymentTarget,exactSignature,reviewLocation,prepareExternalProjection} from "./projection.js";
import {journalEvidenceMatches,matchesJournalEvent,resolvedTarget,currentEventSource,requestWitnessSource,validateInvestigation,type Claim,type Complete,type DiagnosticResult,type Fail} from "./investigation-contract.js";

import {matchingCorrections} from "./source-corrections.js";
import {problemMembers,problemListQuery,problemCasesQuery,problemFindingQuery,problemTaskQuery} from "./problem-register.js";

interface Options {targetGeneration?:()=>string;installationId:string;cursorKey:string;maxReports:number;reportsPerMinute:number;deadlineAt?:number;maxDatabaseBytes?:number}
interface Cursor {at:string;id:string;binding:string}
const digest=(value:unknown)=>createHash("sha256").update(canonical(value)).digest("hex");
const columns="id,owner_id,installation_id,title,component_id,source,review_state,verification_status,revision,registered_at,updated_at";
// AIDEV-NOTE: Отдельные операции в существующем append-only журнале сохраняют
// диагностику без DDL. Изменения сериализует тот же transaction lock, что и квитанции.
const diagnosticRows=`WITH RECURSIVE diagnostics AS (
 SELECT job.request_id::uuid AS id, job.actor_id, job.owner_id,
        (job.result->>'case_id')::uuid AS case_id,
        (job.result->>'case_revision')::int AS investigation_revision,
        COALESCE(viewed.new_revision,(job.result->>'case_revision')::int) AS case_revision,job.result->'current_check' AS current_check,job.result->>'batch_id' AS batch_id,
        (job.result->>'at')::timestamptz AS created_at,
        CASE WHEN done.result->>'state'='completed' AND done.result->'result' = jsonb_build_object(
            'verdict','insufficient_evidence','scope','{}'::jsonb,'evidence','[]'::jsonb,
            'description','Запрос был отправлен, но итог модели не прошёл проверку. Для вывода нужны результаты проверки операции или пригодный ответ модели.')
          THEN 'failed' ELSE COALESCE(done.result->>'state','running') END AS state,
        done.result->'result' AS result, (done.result->>'at')::timestamptz AS finished_at,
        done.result->>'signature_hash' AS signature_hash, done.result->>'signature_canonical' AS signature_canonical
 FROM verification_mutation job LEFT JOIN verification_mutation done
   ON (done.installation_id,done.owner_id,done.actor_id,done.request_id) =
      (job.installation_id,job.owner_id,job.actor_id,job.request_id)
   AND done.operation='diagnostic-result'
 -- Просмотр сохраняет исходное наблюдение. Архив и повторное открытие остаются границами.
 LEFT JOIN review viewed ON (viewed.installation_id,viewed.owner_id,viewed.case_id,viewed.old_revision)=
   (job.installation_id,job.owner_id,(job.result->>'case_id')::uuid,(job.result->>'case_revision')::int)
   AND viewed.old_state='new' AND viewed.new_state='triaged'
 WHERE job.installation_id=$1 AND ($2::text IS NULL OR job.owner_id=$2) AND job.operation='diagnostic-job'
), installations AS (
 SELECT v.owner_id,(m->>'investigation_id')::uuid AS investigation_id,v.result->>'recorded_at' AS installed_at
 FROM verification_mutation v CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN v.operation='problem-installed' THEN v.result->'members' END) AS m
 WHERE v.installation_id=$1 AND v.operation='problem-installed' AND m->>'verdict'='confirmed'
 UNION ALL
 SELECT task.owner_id,d.id,v.result->>'recorded_at' FROM verification_mutation v
 JOIN verification_mutation task ON task.installation_id=v.installation_id AND task.owner_id=v.owner_id
  AND task.request_id=v.request_id AND task.operation='remediation-task' AND task.result->>'task_id'=v.result->>'task_id'
 JOIN diagnostics d ON d.owner_id=v.owner_id AND (d.id::text=task.result->>'investigation_id'
  OR (d.current_check IS NOT NULL AND task.request_id='current-check:'||d.batch_id))
 WHERE v.installation_id=$1 AND v.operation='remediation-installed'
), installation_times AS (
 SELECT previous.owner_id,previous.case_id,previous.case_revision,max(x.installed_at::timestamptz) AS installed_at
 FROM installations x JOIN diagnostics previous ON previous.id=x.investigation_id AND previous.owner_id=x.owner_id
 GROUP BY previous.owner_id,previous.case_id,previous.case_revision
), rechecks AS (
 SELECT DISTINCT waiting.id::uuid AS id FROM verification_mutation page
 JOIN (SELECT request_id,actor_id,owner_id FROM verification_mutation WHERE installation_id=$1 AND operation IN ('diagnostic-cycle','diagnostic-plan')
       ORDER BY (result->>'at')::timestamptz DESC LIMIT 1) last_cycle
  ON page.result->>'cycle_id'=last_cycle.request_id AND page.actor_id=last_cycle.actor_id AND page.owner_id=last_cycle.owner_id
 CROSS JOIN LATERAL jsonb_array_elements_text(page.result->'recheck') waiting(id)
 WHERE page.installation_id=$1 AND page.operation='diagnostic-recheck'
 UNION SELECT investigation_id FROM installations
)`;
function dates(row:Record<string,any>):Record<string,any> {
 return Object.fromEntries(Object.entries(row).map(([k,v])=>[k,v instanceof Date?v.toISOString():v]));
}
function reportedVersions(observation: Observation): DiagnosticResult["scope"] {
 const fields = ["component_version", "commit_sha", "deployment_revision"] as const;
 const specified = fields.filter(key => observation[key]?.trim() && observation[key]?.trim().toLowerCase() !== "unknown");
 return Object.fromEntries(specified.map(key => [key, observation[key]]));
}
function matchesInvestigatedVersion(observation: Observation, result: DiagnosticResult) {
 const specified = Object.entries(reportedVersions(observation));
 return specified.length > 0 && specified.every(([key, version]) => result.scope[key as keyof DiagnosticResult["scope"]] === version);
}
function cursorCodec(key:string) {
 const sign=(raw:string)=>createHmac("sha256",key).update(raw).digest("base64url");
 return {
  encode(value:Cursor){const raw=Buffer.from(JSON.stringify(value)).toString("base64url");return raw+"."+sign(raw);},
  decode(raw:string|undefined,binding:string):Cursor|null {
   if(!raw)return null;
   try {const [body,mac,...extra]=raw.split(".");const a=Buffer.from(mac),b=Buffer.from(sign(body));
    if(extra.length||a.length!==b.length||!timingSafeEqual(a,b))throw 0;
    const value=JSON.parse(Buffer.from(body,"base64url").toString("utf8"));
    if(value.binding!==binding||typeof value.at!=="string"||!Number.isFinite(Date.parse(value.at))||!/^[0-9a-f-]{36}$/.test(value.id))throw 0;
    return value;
   }catch{throw new Fault("INVALID_ARGUMENT");}
  },
 };
}
/** Создаёт PostgreSQL-порт. Runtime не выполняет DDL и не удаляет исходные записи. */
export function createStore(pool:Pool,options:Options) {
 const {installationId,cursorKey}=options;
 const cursors=cursorCodec(cursorKey);
 const reportWitness=(owner:string,actor:string,request:string)=>createHmac("sha256",cursorKey)
  .update(canonical(["report-replay",installationId,owner,actor,request])).digest("hex");
 const transaction=createTransaction(pool,options,Fault);
 async function mutation<T extends Record<string,unknown>>(p:Principal,operation:string,input:{request_id:string},work:(db:PoolClient)=>Promise<T>) {
  const hash=digest(input);
  return transaction(async db=>{
   // AIDEV-NOTE: Стабильный initiator, а не connection/token, определяет ключ повтора.
   const key=[installationId,p.ownerId,p.actorId,operation,input.request_id];
   await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[JSON.stringify(key)]);
   const previous=await db.query("SELECT input_hash,result FROM mutation WHERE installation_id=$1 AND owner_id=$2 AND actor_id=$3 AND operation=$4 AND request_id=$5",key);
   if(previous.rowCount){
    if(previous.rows[0].input_hash!==hash){
     if(operation==="report")throw new RequestContentConflict(reportWitness(p.ownerId,p.actorId,input.request_id));
     throw new Fault("IDEMPOTENCY_CONFLICT");
    }
    return {...previous.rows[0].result as T,replayed:true};
   }
   await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["bug-hunt-capacity:"+installationId]);
   const size=await db.query("SELECT pg_database_size(current_database()) AS bytes");
   if(Number(size.rows[0].bytes)>=(options.maxDatabaseBytes??1073741824))throw new Fault("BUSY");
   const result=await work(db);
   await db.query("INSERT INTO mutation(installation_id,owner_id,actor_id,operation,request_id,input_hash,result) VALUES($1,$2,$3,$4,$5,$6,$7)",[...key,hash,result]);
   return {...result,replayed:false};
  });
 }
 const lookup=async(db:PoolClient,p:Principal,id:string)=>{
  const found=await db.query("SELECT "+columns+" FROM bug_case WHERE installation_id=$1 AND id=$2 AND (owner_id=$3 OR $4::boolean)",[installationId,id,p.ownerId,p.reviewer]);
  if(!found.rowCount)throw new Fault("NOT_FOUND");
  return found.rows[0];
 };
 async function appendDiagnostic(db:PoolClient,p:Principal,operation:"diagnostic-job"|"diagnostic-result"|"diagnostic-dispatch",id:string,record:Record<string,unknown>) {
  await db.query(`INSERT INTO verification_mutation(installation_id,owner_id,actor_id,operation,request_id,input_hash,result)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb || jsonb_build_object('at',clock_timestamp()))`,
   [installationId,p.ownerId,p.actorId,operation,id,digest(record),JSON.stringify(record)]);
 }
 async function appendRemediation(db:PoolClient,p:Principal,card:Record<string,any>,operation:string,record:Record<string,unknown>) {
  await db.query(`INSERT INTO verification_mutation(installation_id,owner_id,actor_id,operation,request_id,input_hash,result)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb || jsonb_build_object('recorded_at',clock_timestamp()))`,
   [installationId,card.owner_id,p.actorId,operation,card.id,digest(record),JSON.stringify(record)]);
 }
 async function invalidateReplacement(db:PoolClient,p:Principal,priorReportId:string) {
  const latest=await db.query(`${diagnosticRows} SELECT d.state,d.result,d.case_id,d.case_revision FROM report r
    JOIN bug_case c ON c.installation_id=r.installation_id AND c.owner_id=r.owner_id AND c.id=r.case_id
    JOIN diagnostics d ON d.owner_id=c.owner_id AND d.case_id=c.id AND d.case_revision=c.revision
    WHERE r.installation_id=$1 AND r.owner_id=$2 AND r.id=$3 ORDER BY d.created_at DESC,d.id DESC LIMIT 1`,[installationId,p.ownerId,priorReportId]);
  const old=latest.rows[0];
  if(old?.state!=="completed" || old.result?.verdict!=="superseded")return;
  const id=randomUUID(),actor={...p,actorId:"service:bug-hunt-source-corrections"};
  await appendDiagnostic(db,actor,"diagnostic-job",id,{case_id:old.case_id,case_revision:old.case_revision});
  await appendDiagnostic(db,actor,"diagnostic-result",id,{state:"failed",reason:"source_correction_changed"});
 }
 async function remediationAnchor(db:PoolClient,card:Record<string,any>):Promise<{id:string;grouped:boolean}> {
  const rows=await db.query(`${diagnosticRows} SELECT i.batch_id,i.current_check,i.result->>'verdict' AS verdict
    FROM diagnostics i WHERE i.case_id=$3 AND i.case_revision=$4 ORDER BY i.created_at DESC,i.id DESC LIMIT 1`,[installationId,card.owner_id,card.id,card.revision]);
  const latest=rows.rows[0];
  if(latest?.current_check && latest.verdict==="confirmed")return {id:"current-check:"+latest.batch_id,grouped:true};
  const previous=await db.query(`${diagnosticRows} SELECT task.request_id FROM diagnostics i
    JOIN verification_mutation task ON task.installation_id=$1 AND task.owner_id=i.owner_id
     AND task.operation='remediation-task' AND task.request_id='current-check:'||i.batch_id
    WHERE i.case_id=$3 AND i.current_check IS NOT NULL ORDER BY i.created_at DESC,i.id DESC LIMIT 1`,[installationId,card.owner_id,card.id]);
  if (previous.rowCount && latest?.verdict!=="confirmed")return {id:previous.rows[0].request_id,grouped:true};
  return {id:card.id,grouped:false};
 }
 async function remediationState(db:PoolClient,card:Record<string,any>,includePriority=false) {
  const records=await db.query(`SELECT operation,result FROM verification_mutation WHERE installation_id=$1 AND owner_id=$2
   AND request_id=$3 AND operation IN ('remediation-task','remediation-installed','remediation-priority')`,[installationId,card.owner_id,card.id]);
  const task=records.rows.find(row=>row.operation==="remediation-task")?.result;
  if (!task) return null;
  const installation=records.rows.find(row=>row.operation==="remediation-installed")?.result;
  const priority=includePriority && records.rows.find(row=>row.operation==="remediation-priority")?.result.priority;
  return {...task,...(priority ? {priority} : {}),state:installation?"installed":"prepared",installation:installation??null};
 }
 async function investigation(db:PoolClient, row:Record<string,any>, observation:Observation,worker=false) {
  const state = await db.query(`${diagnosticRows} SELECT id,case_id,state,result,finished_at,investigation_revision,current_check IS NOT NULL AS check_only,
     CASE WHEN current_check IS NOT NULL AND state='failed' THEN
      json_build_object('check_id',batch_id,'proof_hash',current_check->>'proof_hash',
       'previous_investigation_id',(SELECT prev.id FROM diagnostics prev
         WHERE (prev.owner_id,prev.case_id,prev.case_revision)=(diagnostics.owner_id,diagnostics.case_id,diagnostics.case_revision)
          AND prev.state='completed' AND (prev.created_at,prev.id)<(diagnostics.created_at,diagnostics.id)
         ORDER BY prev.created_at DESC,prev.id DESC LIMIT 1)) END AS retry_check,
     EXISTS (SELECT FROM rechecks x WHERE x.id=diagnostics.id) AS recheck,
     (SELECT x.installed_at FROM installation_times x WHERE
       (x.owner_id,x.case_id,x.case_revision)=(diagnostics.owner_id,diagnostics.case_id,diagnostics.case_revision)
       AND (diagnostics.state<>'completed' OR diagnostics.finished_at<=x.installed_at)) AS installed_at FROM diagnostics
    WHERE case_id=$3 AND case_revision=$4
    ORDER BY created_at DESC,id DESC LIMIT 1`,[installationId,row.owner_id,row.id,row.revision]);
  const current = state.rows[0];
  if(current && (!worker || !current.retry_check))delete current.retry_check;
  // Перенос через просмотр не меняет привязку уже принятого доказательства.
  if(current && (!worker || current.state!=="completed" || (reportTarget(observation)!=="mixed" && !reviewLocation(observation)) || !current.check_only))
   delete current.investigation_revision;
  if(current && (!worker||!current.check_only||current.state!=="failed"))delete current.check_only;
  if(current && (!worker||!current.installed_at))delete current.installed_at;
  if(current && (worker||!current.recheck))delete current.recheck;
  if (current?.state === "completed" && current.result.verdict !== "insufficient_evidence") {
   const result: DiagnosticResult = current.result;
   // Старые результаты также читаются через проверку области применимости.
   if (result.advice && !matchesInvestigatedVersion(observation, result)) {
    const {advice, ...findings} = result;
    return {...dates(current),result:findings,state:"processed",applicability:"investigated"};
   }
   return {...dates(current),state:"processed",applicability:"investigated"};
  }
  const processing = ["running","failed","outcome_unknown"].includes(current?.state) ? current.state : "pending";
  const signature = exactSignature(installationId,row.owner_id,observation);
  const provisional=current?.state==="completed" ? {...dates(current),state:"processed",applicability:"investigated",
   result:{verdict:current.result.verdict,description:current.result.description,scope:current.result.scope,evidence:current.result.evidence}} : null;
  if(worker && (processing==="outcome_unknown" || current?.check_only))return {state:processing,id:current.id,applicability:"none",check_only:true,
   ...(current.retry_check?{retry_check:current.retry_check}:{}),
   ...(current.installed_at?{installed_at:current.installed_at}:{})};
  if(worker && current?.installed_at && processing!=="pending")return {state:processing,id:current.id,applicability:"none",installed_at:current.installed_at};
  if (row.review_state === "archived") return provisional ?? {state:processing, applicability:"none"};
  const known = signature && await db.query(`${diagnosticRows} SELECT i.id,i.case_id,i.result,i.finished_at,original.observation AS source_observation
    FROM diagnostics i JOIN bug_case c ON c.id=i.case_id AND c.revision=i.case_revision
    JOIN report original ON (original.case_id,original.owner_id,original.installation_id)=(c.id,c.owner_id,c.installation_id)
    WHERE i.state='completed'
      AND NOT EXISTS (SELECT FROM rechecks x WHERE x.id=i.id)
      AND NOT (i.result->'evidence' @> '[{"source":"ansible:read_brai_bug_hunt_diagnostics"}]'::jsonb)
      AND i.signature_hash=$3 AND i.signature_canonical=$4 AND (i.result->'scope') @> $5::jsonb AND c.review_state <> 'archived'
    ORDER BY i.finished_at DESC,i.id DESC LIMIT 1`,[installationId,row.owner_id,signature.hash,signature.canonical,JSON.stringify(reportedVersions(observation))]);
  if (known?.rowCount){
   const {source_observation,...finding}=known.rows[0];
   if(reportTarget(source_observation)===reportTarget(observation))return {state:provisional?"processed":processing,applicability:"exact",...dates(finding),...(worker&&provisional?{prior_provisional_id:current.id}:{})};
  }
  if(provisional) return provisional;
  const similar = await db.query(`${diagnosticRows} SELECT i.case_id FROM group_membership own
    JOIN group_membership related ON (related.group_id,related.installation_id,related.owner_id)=(own.group_id,own.installation_id,own.owner_id)
    JOIN bug_case c ON c.id=related.case_id AND c.review_state <> 'archived'
    JOIN diagnostics i ON i.case_id=c.id AND i.case_revision=c.revision AND i.state='completed'
    WHERE own.installation_id=$1 AND own.owner_id=$2 AND own.case_id=$3 AND related.case_id<>own.case_id
    ORDER BY i.finished_at DESC,i.id DESC LIMIT 1`,[installationId,row.owner_id,row.id]);
  if(processing==="failed" && current?.id)return {state:processing,id:current.id,applicability:"none"};
  return similar.rowCount ? {state:processing,applicability:"similar",case_id:similar.rows[0].case_id} : {state:processing,applicability:"none"};
 }
 const store = {
  report(p,input,validateNew){
   return mutation(p,"report",input,async db=>{
    await validateNew();
    const supersedes=input.observation.supersedes_report_id;
    if(supersedes){
     const found=await db.query("SELECT 1 FROM report WHERE id=$1 AND owner_id=$2 AND installation_id=$3",[supersedes,p.ownerId,installationId]);
     if(!found.rowCount)throw new Fault("NOT_FOUND");
    }
    // Ограничение ёмкости и частоты согласовано между экземплярами под короткой блокировкой.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["bug-hunt-capacity:"+installationId]);
    const counts=await db.query("SELECT count(*)::int AS total,count(*) FILTER(WHERE actor_id=$2 AND registered_at>now()-interval '1 minute')::int AS recent FROM report WHERE installation_id=$1",[installationId,p.actorId]);
    if(counts.rows[0].total>=options.maxReports||counts.rows[0].recent>=options.reportsPerMinute)throw new Fault("BUSY");
    const caseId=randomUUID(),reportId=randomUUID(),registered=new Date().toISOString();
    await db.query("INSERT INTO bug_case(id,owner_id,installation_id,title,component_id,source,registered_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)",[caseId,p.ownerId,installationId,input.observation.title,input.observation.component_id??"unknown",p.source,registered]);
    await db.query("INSERT INTO report(id,case_id,owner_id,installation_id,actor_id,observation,registered_at) VALUES($1,$2,$3,$4,$5,$6,$7)",[reportId,caseId,p.ownerId,installationId,p.actorId,input.observation,registered]);
    if(supersedes)await invalidateReplacement(db,p,supersedes);
    await enqueueProcessing(db,{id:reportId,case_id:caseId,owner_id:p.ownerId,installation_id:installationId,observation:input.observation},"new",options.targetGeneration?.());
    return {request_id:input.request_id,report_id:reportId,case_id:caseId,registered_at:registered,review_state:"new",verification_status:"unverified"};
   });
  },
  review(p,input){
   return mutation(p,"review",input,async db=>{
    const row=await lookup(db,p,input.case_id);
    if(Number(row.revision)!==input.expected_revision)throw new Fault("REVISION_CONFLICT");
    assertReviewTransition(row.review_state,input.review_state);
    const changed=await db.query("UPDATE bug_case SET review_state=$1,revision=revision+1,updated_at=date_trunc('milliseconds',clock_timestamp()) WHERE id=$2 AND installation_id=$3 AND revision=$4 RETURNING revision,updated_at",[input.review_state,input.case_id,installationId,input.expected_revision]);
    if(!changed.rowCount)throw new Fault("REVISION_CONFLICT");
    const reviewId=randomUUID(),at=changed.rows[0].updated_at.toISOString();
    if(input.review_state==="archived" || row.review_state==="archived"){
     const corrected=await db.query("SELECT observation->>'supersedes_report_id' AS prior FROM report WHERE installation_id=$1 AND owner_id=$2 AND case_id=$3 AND observation->>'supersedes_report_id' IS NOT NULL",[installationId,row.owner_id,row.id]);
     for(const item of corrected.rows)await invalidateReplacement(db,{...p,ownerId:row.owner_id},item.prior);
    }
    await db.query("INSERT INTO review(id,case_id,installation_id,owner_id,actor_id,explanation,old_state,new_state,old_revision,new_revision,registered_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",[reviewId,input.case_id,installationId,row.owner_id,p.actorId,input.explanation,row.review_state,input.review_state,input.expected_revision,input.expected_revision+1,at]);
    return {request_id:input.request_id,review_id:reviewId,case_id:input.case_id,revision:input.expected_revision+1,review_state:input.review_state,verification_status:"unverified",registered_at:at};
   });
  },
  async get(p,input,includeInvestigation=false){
   return transaction(async db=>{
    const row=await lookup(db,p,input.case_id);
    const report=await db.query("SELECT id,actor_id,observation,registered_at FROM report WHERE case_id=$1 AND owner_id=$2 AND installation_id=$3 ORDER BY registered_at,id LIMIT 1",[row.id,row.owner_id,installationId]);
    const binding=digest({owner:p.ownerId,reviewer:p.reviewer,case_id:input.case_id,kind:"review"});
    const cursor=cursors.decode(input.cursor,binding),limit=input.limit??20;
    const reviews=await db.query("SELECT id,actor_id,explanation,old_state,new_state,old_revision,new_revision,registered_at FROM review WHERE case_id=$1 AND installation_id=$2 AND ($3::timestamptz IS NULL OR (registered_at,id)<($3::timestamptz,$4::uuid)) ORDER BY registered_at DESC,id DESC LIMIT $5",[row.id,installationId,cursor?.at??null,cursor?.id??null,limit+1]);
    const items=reviews.rows.slice(0,limit).map(dates),last=items.at(-1);
    const result = {case:dates(row),report:dates(report.rows[0]),reviews:{items,next_cursor:reviews.rows.length>limit&&last?cursors.encode({at:last.registered_at,id:last.id,binding}):null}};
    return includeInvestigation ? {...result,investigation:await investigation(db,row,report.rows[0].observation)} : result;
   },true);
  },
  async list(p,input,operator){
   return transaction(async db=>{
    const filters=input.filters??{},limit=input.limit??20;
    const binding=digest({owner:p.ownerId,operator,filters,kind:"list",...(input.stage?{stage:input.stage}:{})});
    const cursor=cursors.decode(input.cursor,binding);
    const values:unknown[]=[installationId,p.ownerId,operator,cursor?.at??null,cursor?.id??null];
    let where="installation_id=$1 AND (owner_id=$2 OR $3::boolean)";
    const fields={review_state:"review_state",component_id:"component_id",source:"source",registered_from:"registered_at >=",registered_to:"registered_at <="};
    for(const [name,value] of Object.entries(filters)){
     values.push(value);
     const field=fields[name as keyof typeof fields];
     where+=" AND "+field+(name.startsWith("registered_")?" ":" = ")+"$"+values.length;
    }
    if(input.stage){
     // AIDEV-NOTE: Считаем итоги только текущей ревизии. Фильтр применяется до курсора и LIMIT.
     const scoped=[installationId,operator?null:p.ownerId,...values.slice(2)];
     const stage=input.stage==="active"?"progress IN ('pending','running','failed','outcome_unknown','insufficient_evidence')":
      input.stage==="recheck"?"progress='recheck'":input.stage==="confirmed"?"progress='confirmed'":input.stage==="closed"?
      "progress IN ('archived','fixed','obsolete','expected_behavior','superseded')":"true";
     const query=diagnosticRows+`,
      latest AS (SELECT DISTINCT ON (owner_id,case_id,case_revision) id,owner_id,case_id,case_revision,state,result
       FROM diagnostics ORDER BY owner_id,case_id,case_revision,created_at DESC,id DESC),
      queue AS (SELECT c.*,CASE WHEN c.review_state='archived' THEN 'archived'
       WHEN d.state='completed' AND d.result->>'verdict' IN ('confirmed','fixed','expected_behavior')
        AND EXISTS (SELECT FROM rechecks x WHERE x.id=d.id) THEN 'recheck'
       WHEN d.state='completed' THEN coalesce(d.result->>'verdict','failed')
       ELSE coalesce(d.state,'pending') END AS progress
       FROM (SELECT ${columns} FROM bug_case WHERE ${where}) c
       LEFT JOIN latest d ON (c.owner_id,c.id,c.revision)=(d.owner_id,d.case_id,d.case_revision)),
      visible AS (SELECT * FROM queue WHERE ${stage})
      SELECT (SELECT count(*)::int FROM visible) AS total,
        (SELECT json_agg(page ORDER BY registered_at DESC,id DESC) FROM
          (SELECT * FROM visible WHERE $4::timestamptz IS NULL OR (registered_at,id)<($4::timestamptz,$5::uuid)
           ORDER BY registered_at DESC,id DESC LIMIT $${values.length+1}) page) AS items`;
     const {rows:[{total,items:found}]}=await db.query(query,[...scoped,limit+1]);
     const items:Record<string,any>[]=(found??[]).slice(0,limit).map((row:Record<string,any>)=>dates({...row,registered_at:new Date(row.registered_at),updated_at:new Date(row.updated_at)}));
     const last=items.at(-1);
     return {items,total,next_cursor:found?.length>limit&&last?cursors.encode({at:last.registered_at,id:last.id,binding}):null};
    }
    where+=" AND ($4::timestamptz IS NULL OR (registered_at,id)<($4::timestamptz,$5::uuid))";
    values.push(limit+1);
    const rows=await db.query("SELECT "+columns+" FROM bug_case WHERE "+where+" ORDER BY registered_at DESC,id DESC LIMIT $"+values.length,values);
    const items=rows.rows.slice(0,limit).map(dates),last=items.at(-1);
    return {items,next_cursor:rows.rows.length>limit&&last?cursors.encode({at:last.registered_at,id:last.id,binding}):null};
   },true);
  },
  async status(){
   try{
    const result=await pool.query("SELECT version,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,current_user=(SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname=current_database()) AS is_owner  ,EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid) AS memberships FROM sys_schema JOIN pg_roles r ON r.rolname=current_user WHERE version=1");
    if(result.rowCount!==1||Object.entries(result.rows[0]).some(([k,v])=>k!=="version"&&v===true))throw 0;
    await pool.query("SELECT bug_case.id,report.observation,review.explanation,mutation.result FROM bug_case,report,review,mutation LIMIT 0");
    return {ready:true,schema_version:1};
   }catch{throw new Fault("DATABASE_UNAVAILABLE");}
  },
 } satisfies Store;
 async function finish(p:Principal,operation:"complete"|"fail",request:unknown) {
  validateInvestigation(operation,request);
  const input = request as Complete|Fail;
  return mutation(p,"diagnostic-"+operation,input,async db=>{
   const found = await db.query(`${diagnosticRows} SELECT i.*,c.revision,c.review_state,c.component_id,r.observation FROM diagnostics i
     JOIN bug_case c ON c.id=i.case_id AND c.owner_id=i.owner_id AND c.installation_id=$1
     JOIN LATERAL (
       SELECT observation FROM report r WHERE r.case_id=c.id AND r.owner_id=c.owner_id AND r.installation_id=c.installation_id
       ORDER BY r.registered_at,r.id LIMIT 1
     ) r ON true
     WHERE i.id=$3 AND i.actor_id=$4 FOR UPDATE OF c`,
    [installationId,p.installationInvestigator?null:p.ownerId,input.investigation_id,p.actorId]);
   if (!found.rowCount) throw new Fault("NOT_FOUND");
   const row = found.rows[0];
   if (row.state !== "running") throw new Fault("REVISION_CONFLICT");
   const result = "result" in input ? input.result : null;
   if (result && (row.case_revision !== row.revision || row.review_state === "archived")) throw new Fault("REVISION_CONFLICT");
   if(result && result.verdict!=="insufficient_evidence"){
    const stale=await db.query(`${diagnosticRows} SELECT 1 FROM installation_times x
     WHERE x.owner_id=$2 AND x.case_id=$3 AND x.case_revision=$4 AND
      (NOT $5::boolean OR EXISTS(SELECT FROM jsonb_array_elements($6::jsonb) proof
       WHERE (proof->>'observed_at')::timestamptz<=x.installed_at))`,
     [installationId,row.owner_id,row.case_id,row.case_revision,!!row.current_check,JSON.stringify(result.evidence)]);
    if(stale.rowCount)throw new Fault("REVISION_CONFLICT");
   }
   if(result?.verdict==="obsolete"){
    const dispatched=await db.query("SELECT 1 FROM verification_mutation WHERE installation_id=$1 AND owner_id=$2 AND actor_id=$3 AND operation='diagnostic-dispatch' AND request_id=$4",[installationId,row.owner_id,p.actorId,row.id]);
    const inventory=result.evidence.filter(entry=>entry.source==="operator:installed-component-inventory");
    const removed=result.evidence.filter(entry=>/^git:retirement:[a-f0-9]{40}$/.test(entry.source));
    const version=result.scope.commit_sha;
    const deployment=/^(DEV|RELEASE|PROD)@([a-f0-9]{40})$/.exec(result.scope.deployment_revision??"");
    const target=reportTarget(row.observation);
    if(!p.installationInvestigator || !row.batch_id || row.current_check || dispatched.rowCount || result.advice ||
       !version || !deployment || deployment[2]!==version || (target!=="unspecified" && target!==deployment[1]) ||
       (reviewLocation(row.observation) && reviewLocation(row.observation)!==deployment[1]) || inventory.length!==1 || removed.length!==1)throw new Fault("INVALID_ARGUMENT");
    let receipt;
    try {receipt=JSON.parse(inventory[0].fact);}catch{throw new Fault("INVALID_ARGUMENT");}
    // The installation investigator has read the accepted inventory and checked the removal against this exact report.
    if(receipt?.case_id!==row.case_id || receipt.revision!==row.case_revision || receipt.installation_id!==installationId ||
       receipt.component!==row.component_id || receipt.environment!==deployment[1] || receipt.source_sha!==version ||
       receipt.operation_hash!==digest(row.observation.operation) || receipt.removal_sha!==removed[0].source.slice("git:retirement:".length) ||
       receipt.component_installed!==false)throw new Fault("INVALID_ARGUMENT");
    const sealSource="operator:retirement-attestation:v1";
    const seals=result.evidence.filter(item=>item.source===sealSource);
    const unsigned={...result,evidence:result.evidence.filter(item=>item.source!==sealSource)};
    const expected=createHmac("sha256",cursorKey).update(canonical([sealSource,installationId,row.case_id,row.case_revision,unsigned])).digest();
    if(seals.length!==1 || seals[0].observed_at!==inventory[0].observed_at || !/^[a-f0-9]{64}$/.test(seals[0].fact) ||
       !timingSafeEqual(expected,Buffer.from(seals[0].fact,"hex")))throw new Fault("INVALID_ARGUMENT");
   }
   if(installationId==="brai-release" && result?.evidence.some(item=>item.source===requestWitnessSource))
    throw new Fault("INVALID_ARGUMENT");
   const events=result?.evidence.filter(item=>item.source===currentEventSource)??[];
   if(result && events.length){
    const sha=result.scope.commit_sha;
    const target=reportTarget(row.observation);
    if(events.length!==1 || !p.installationInvestigator || !row.batch_id || row.current_check ||
       !sha || !matchesJournalEvent(installationId,target,reviewLocation(row.observation),sha,events[0].fact) ||
       !journalEvidenceMatches(installationId,row.component_id,result.evidence))
     throw new Fault("INVALID_ARGUMENT");
   }
   const seals=result?.evidence.filter(item=>item.source===currentCheckSource)??[];
   if(result && (row.current_check || seals.length)){
    if(!p.installationInvestigator || !row.current_check || seals.length!==1 || result.scope.commit_sha!==row.current_check.commit_sha)throw new Fault("INVALID_ARGUMENT");
    const binding=createHmac("sha256",cursorKey).update(canonical(["review-report",installationId,row.owner_id,row.case_id,row.revision,row.observation])).digest("hex");
    const hint=reviewLocation(row.observation);
    const sdk=row.current_check.sdk_revision;
    if((sdk || result.scope.deployment_revision?.startsWith("DEV@sdk2:")) &&
       (sdk!==result.scope.deployment_revision || row.component_id!=="hermes"))throw new Fault("INVALID_ARGUMENT");
    const probe=row.current_check.probe_revision;
    if((probe || result.scope.deployment_revision?.startsWith("DEV@telegram:")) &&
       (probe!==result.scope.deployment_revision || row.component_id!=="hermes" ||
        !needsTelegramProbe(result.evidence[0]?.source)))throw new Fault("INVALID_ARGUMENT");
    const tool=row.current_check.tool_revision;
    if(tool && (result.scope.deployment_revision!==tool || result.scope.component_version!==row.current_check.component_version))
     throw new Fault("INVALID_ARGUMENT");
    let seal;
    try {seal=JSON.parse(seals[0].fact);}catch {throw new Fault("INVALID_ARGUMENT");}
    const target=reportTarget(row.observation),deployment=deploymentTarget(row.observation);
    const needsWitness=target==="mixed" || (target==="unspecified" && hint && hint!==seal?.environment);
    // Сохраняем исходный компонент заявки. Для общей проверки заново сверяем маршрут по исходному отчёту.
    const checked=seal?.checked_component;
    const expectedTool=attributedTool(checked);
    if(checked!==undefined && (seal.environment!=="DEV"||typeof checked!=="string"||checked==="unknown"||
       (expectedTool ? !tool?.startsWith("DEV@tool:"+expectedTool+":") || !!result.scope.commit_sha :
        !!tool || !result.scope.commit_sha || result.scope.deployment_revision!=="DEV@"+result.scope.commit_sha) ||
       checked!==(row.component_id==="unknown"?lookupComponent(row.observation,operationFamily(row.observation)):row.component_id)))
     throw new Fault("INVALID_ARGUMENT");
    const targetBinding=row.current_check.target_binding;
    if(seal?.check_id!==row.batch_id || seal?.proof_hash!==row.current_check.proof_hash ||
       !["DEV","RELEASE","PROD"].includes(seal.environment) || ((tool || sdk || probe) && seal.environment!=="DEV") ||
       (!tool && !sdk && !probe && result.scope.deployment_revision!==undefined &&
        result.scope.deployment_revision!==seal.environment+"@"+result.scope.commit_sha) ||
       (deployment && deployment!==seal.environment) ||
       (target!=="mixed" && target!=="unspecified" && target!==seal.environment) ||
       (targetBinding && (targetBinding!==digest([binding,digest(row.observation.operation)]) || !needsWitness)) ||
       (needsWitness && !resolvedTarget(result,seal.environment,row.case_id,binding,digest(row.observation.operation))))throw new Fault("INVALID_ARGUMENT");
   }
   // Недоказанный вывод завершает только попытку. Исторические записи доступны для уточнения.
   const state = result && result.verdict!=="insufficient_evidence" ? "completed" : "failed";
   // Свидетельство одной регистрации не устанавливает причину другого запроса с теми же параметрами.
   const eventBound = result?.evidence.some(fact=>fact.source==="ansible:read_brai_bug_hunt_diagnostics"||fact.source===requestWitnessSource||fact.source===currentCheckSource||fact.source===currentEventSource);
   const signature = state==="completed" && result && !eventBound && result.verdict !== "obsolete" && matchesInvestigatedVersion(row.observation, result)
    ? exactSignature(installationId,row.owner_id,row.observation) : null;
   await appendDiagnostic(db,{...p,ownerId:row.owner_id},"diagnostic-result",row.id,{state,result:state==="completed"?result:null,...(result?.verdict==="insufficient_evidence"?{reason:"unverified",attempt:result}:{}),...("total_tokens" in input ? {total_tokens:input.total_tokens} : {}),signature_hash:signature?.hash??null,signature_canonical:signature?.canonical??null});
   return {investigation_id:row.id,case_id:row.case_id,state};
  });
 }
 return {...store,

  async settleSourceCorrections(p:Principal,request:unknown) {
   if(!p.installationInvestigator)throw new Fault("FORBIDDEN");
   validateInvestigation("corrections",request);
   const input=request as {request_id:string;case_ids:string[]};
   return mutation(p,"diagnostic-corrections",input,async db=>{
    const eligible=await db.query(diagnosticRows+matchingCorrections,[installationId,null,input.case_ids]);
    for(const row of eligible.rows){
     const investigator={...p,ownerId:row.owner_id};
     const id=randomUUID();
     await appendDiagnostic(db,investigator,"diagnostic-job",id,{case_id:row.id,case_revision:row.revision,batch_id:input.request_id});
     const result:DiagnosticResult={verdict:"superseded",scope:{},description:"Источник заменил первоначальную заявку уточнением.",
      evidence:[{source:"bug-hunt:successor:"+row.successor,observed_at:row.registered_at.toISOString(),
       fact:"Регистрация "+row.report_id+" прямо ссылается на исходную заявку. Продолжение разбора ведётся по заявке "+row.successor+"."}]};
     await appendDiagnostic(db,investigator,"diagnostic-result",id,{state:"completed",result,successor:row.successor,signature_hash:null,signature_canonical:null});
    }
    return {completed:eligible.rows.length};
   });
  },
  /** Аттестация явно перечисленных заключений одного операторского функционального прогона. */
  async linkInvestigations(p:Principal,request:unknown) {
   if (!p.installationInvestigator) throw new Fault("FORBIDDEN");
   validateInvestigation("link",request);
   const input=request as {request_id:string;representative:string;investigation_ids:string[];explanation:string};
   return mutation(p,"diagnostic-link",input,async db=>{
    const found=await db.query(`${diagnosticRows} SELECT d.id,d.owner_id,d.case_id,d.batch_id,d.result,
      EXISTS(SELECT FROM verification_mutation v WHERE v.installation_id=$1 AND v.owner_id=d.owner_id AND v.actor_id=d.actor_id
       AND v.operation='diagnostic-dispatch' AND v.request_id=d.id::text) AS dispatched
     FROM diagnostics d JOIN bug_case c ON c.installation_id=$1 AND c.owner_id=d.owner_id AND c.id=d.case_id AND c.revision=d.case_revision
     WHERE d.id=ANY($3::uuid[]) AND c.review_state<>'archived' AND d.actor_id=$4 AND d.state='completed'
       AND d.result->>'verdict'='confirmed' AND NOT EXISTS (SELECT FROM diagnostics newer WHERE newer.owner_id=d.owner_id
        AND newer.case_id=d.case_id AND newer.case_revision=d.case_revision AND (newer.created_at,newer.id)>(d.created_at,d.id))
     ORDER BY c.id FOR UPDATE OF c`,[installationId,null,input.investigation_ids,p.actorId]);
    const first=found.rows[0];
    if (!first || found.rows.length!==input.investigation_ids.length || !first.batch_id ||
        !found.rows.some(row=>row.case_id===input.representative)) throw new Fault("REVISION_CONFLICT");
    if (found.rows.some(row=>row.dispatched || !row.batch_id || row.owner_id!==first.owner_id ||
        canonical(row.result.scope)!==canonical(first.result.scope))) throw new Fault("REVISION_CONFLICT");
    const oneBatch=found.rows.every(row=>row.batch_id===first.batch_id);
    // Внутри общего запуска сценарий закреплён batch_id. Между запусками
    // связываем только идентичные наборы первичных функциональных доказательств.
    const checks=(result:DiagnosticResult)=>result.evidence.filter(item=>item.source.startsWith("functional-check:"));
    const firstChecks=checks(first.result);
    if (!firstChecks.length) throw new Fault("REVISION_CONFLICT");
    if (oneBatch) {
     const shared=firstChecks.some(check=>found.rows.every(row=>checks(row.result).some(item=>item.source===check.source)));
     if (!shared) throw new Fault("REVISION_CONFLICT");
    } else {
     if (firstChecks.some(item=>!item.source.slice("functional-check:".length).trim())) throw new Fault("REVISION_CONFLICT");
     const evidenceSet=(result:DiagnosticResult)=>canonical(checks(result).map(item=>canonical(item)).sort());
     const expected=evidenceSet(first.result);
     if (found.rows.some(row=>evidenceSet(row.result)!==expected)) throw new Fault("REVISION_CONFLICT");
    }
    const problemId=found.rows.find(row=>row.case_id===input.representative).id;
    for (const row of found.rows) {
     const record={problem_id:problemId,representative:input.representative,batch_id:row.batch_id,case_id:row.case_id,explanation:input.explanation};
     const previous=await db.query("SELECT result FROM verification_mutation WHERE installation_id=$1 AND owner_id=$2 AND actor_id=$3 AND operation='diagnostic-problem-link' AND request_id=$4",
      [installationId,row.owner_id,p.actorId,row.id]);
     if (previous.rowCount) {
      if(previous.rows[0].result.problem_id!==problemId)throw new Fault("REVISION_CONFLICT");
     } else await appendRemediation(db,p,{owner_id:row.owner_id,id:row.id},"diagnostic-problem-link",record);
    }
    return {problem_id:problemId,representative:input.representative,members:found.rows.length};
   });
  },
  async problemTask(p:Principal,input:{problem_id:string}) {
   if (!p.reviewer || p.source!=="web") throw new Fault("FORBIDDEN");
   return transaction(async db=>{
    const {rows}=await db.query(diagnosticRows+problemMembers+problemTaskQuery(),[installationId,null,input.problem_id]);
    if(rows.length!==1) throw new Fault("NOT_FOUND");
    const {task_id,problem_id,installation}=rows[0];
    return {task_id,problem_id,installation:installation && {change_ref:installation.change_ref,
     installed_version:installation.installed_version,verification:installation.verification}};
   },true);
  },
  async recordProblemInstallation(p:Principal,input:{request_id:string;problem_id:string;task_id:string;change_ref:string;installed_version:string;verification:string}) {
   if (!p.reviewer || p.source!=="web") throw new Fault("FORBIDDEN");
   return mutation(p,"record-problem-installation",input,async db=>{
    const {rows}=await db.query(diagnosticRows+problemMembers+problemTaskQuery(true),[installationId,null,input.problem_id]);
    const problem=rows[0];
    if(rows.length!==1 || problem.task_id!==input.task_id || problem.installation) throw new Fault("REVISION_CONFLICT");
    await appendRemediation(db,p,{owner_id:problem.owner_id,id:problem.task_id},"problem-installed",{
     members:problem.members,
     problem_id:problem.problem_id,task_id:problem.task_id,change_ref:input.change_ref,
     installed_version:input.installed_version,verification:input.verification
    });
    return {problem_id:problem.problem_id,task_id:problem.task_id};
   });
  },
  async readProblemFinding(p:Principal,input:{problem_id:string;investigation_id:string}) {
   if(!p.reviewer || p.source!=="web")throw new Fault("FORBIDDEN");
   return transaction(async db=>{
    const row=await db.query(diagnosticRows+problemMembers+problemFindingQuery,[installationId,null,input.problem_id,input.investigation_id]);
    if(!row.rowCount)throw new Fault("NOT_FOUND");
    // v1 only defines these finding shapes. The original case API exposes the full source disposition.
    if(["superseded","obsolete"].includes(row.rows[0].result.verdict))throw new Fault("NOT_FOUND");
    return row.rows[0];
   },true);
  },
  async operatorProblems(p:Principal,input:{action:"problems"|"problem-cases";problem_id?:string;cursor?:string;limit?:number}) {
   if (!p.reviewer || p.source!=="web") throw new Fault("FORBIDDEN");
   const binding=digest([installationId,p.ownerId,input.action,input.problem_id??null]);
   const cursor=cursors.decode(input.cursor,binding);
   const limit=input.limit??20;
   return transaction(async db=>{
    const params:unknown[]=[installationId,null,cursor?.at??null,cursor?.id??null,limit+1];
    const details=input.action==="problem-cases";
    if(details)params.push(input.problem_id);
    const {rows}=await db.query(diagnosticRows+problemMembers+(details?problemCasesQuery:problemListQuery),params);
    if(details&&!rows.length&&!cursor)throw new Fault("NOT_FOUND");
    const items=rows.slice(0,limit).map(dates);
    const last=items.at(-1);
    return {items,next_cursor:rows.length>limit&&last?cursors.encode({at:last.updated_at,id:last.id,binding}):null};
   },true);
  },
  /** Сохраняет только счётчики полного прохода, без содержимого заявок. */
  async recordInvestigationCycle(p:Principal,request:unknown){
   if(!p.installationInvestigator)throw new Fault("FORBIDDEN");
   validateInvestigation("cycle",request);
   const input=request as {request_id:string}&Record<string,unknown>;
   return mutation(p,"diagnostic-cycle",input,async db=>{
    const {request_id,...counts}=input;
    if(input.cycle_id){
     await db.query(`INSERT INTO verification_mutation(installation_id,owner_id,actor_id,operation,request_id,input_hash,result)
      VALUES($1,$2,$3,'diagnostic-recheck',$4,$5,$6::jsonb)`,
      [installationId,p.ownerId,p.actorId,request_id,digest(input),JSON.stringify(counts)]);
     return {recorded:true};
    }
    await db.query(`INSERT INTO verification_mutation(installation_id,owner_id,actor_id,operation,request_id,input_hash,result)
     VALUES($1,$2,$3,$7,$4,$5,$6::jsonb||jsonb_build_object('at',clock_timestamp()))`,
     [installationId,p.ownerId,p.actorId,request_id,digest(input),JSON.stringify(counts),input.plan_only?"diagnostic-plan":"diagnostic-cycle"]);
    return {recorded:true};
   });
  },
  async operatorSummary(p:Principal) {
   if (!p.reviewer || p.source!=="web") throw new Fault("FORBIDDEN");
   return transaction(async db=>{
    const query=await db.query(`${diagnosticRows}, groups AS (
     SELECT count(*) AS members FROM group_membership WHERE installation_id=$1 GROUP BY owner_id,group_id
    ), models AS (
     SELECT DISTINCT ON (owner_id,case_id) owner_id,case_id,payload->'labels'->>'suspected_type' AS label,registered_at
     FROM classification WHERE installation_id=$1 ORDER BY owner_id,case_id,registered_at DESC,id DESC
    ), compared AS (
     SELECT models.label,manual.labels->>'suspected_type' AS human FROM models LEFT JOIN LATERAL (
      SELECT labels FROM classification_override WHERE installation_id=$1 AND owner_id=models.owner_id AND case_id=models.case_id
      AND registered_at>=models.registered_at AND labels ? 'suspected_type' ORDER BY revision DESC LIMIT 1
     ) manual ON true
    ), dispatches AS (
     SELECT max(done.result->>'total_tokens') AS tokens FROM verification_mutation sent
     LEFT JOIN verification_mutation done ON (done.installation_id,done.owner_id,done.actor_id,done.request_id) =
      (sent.installation_id,sent.owner_id,sent.actor_id,sent.request_id) AND done.operation='diagnostic-result'
     WHERE sent.installation_id=$1 AND sent.operation='diagnostic-dispatch'
     GROUP BY sent.owner_id,sent.actor_id,coalesce(sent.result->>'dispatch_id',sent.request_id)
    ) SELECT
     (SELECT result FROM verification_mutation WHERE installation_id=$1 AND operation='diagnostic-cycle'
      ORDER BY (result->>'at')::timestamptz DESC LIMIT 1) AS cycle,
     (SELECT count(*)::int FROM bug_case WHERE installation_id=$1) AS observations,
     (SELECT coalesce(sum(members-1),0)::int FROM groups) AS repeats,
     (SELECT count(*)::int FROM groups WHERE members>1) AS repeat_groups,
     count(*) FILTER (WHERE state='completed')::int AS completed_attempts,
     avg(extract(epoch FROM finished_at-created_at)) FILTER (WHERE state='completed')::float8 AS mean_seconds,
     (SELECT count(*)::int FROM compared WHERE label IS NOT NULL) AS classified,
     (SELECT count(*)::int FROM compared WHERE human IS NOT NULL AND label IS NOT NULL) AS compared,
     (SELECT count(*)::int FROM compared WHERE label=human) AS agreed,
     (SELECT count(*)::int FROM dispatches) AS dispatched,
     (SELECT count(tokens)::int FROM dispatches) AS metered,
     (SELECT sum(tokens::bigint)::text FROM dispatches) AS total_tokens
     FROM diagnostics`,[installationId,null]);
    const {cycle,...summary}=query.rows[0];
    return cycle?{...summary,cycle}:summary;
   },true);
  },
  /** Действия оператора привязаны к исходной карточке и неизменяемому заключению. */
  async remediation(p:Principal,input:RemediationInput) {
   if (!p.reviewer || p.source !== "web") throw new Fault("FORBIDDEN");
   return mutation(p,"remediation-"+input.action,input,async db=>{
    const card=await lookup(db,p,input.case_id);
    await db.query("SELECT id FROM bug_case WHERE id=$1 FOR UPDATE",[card.id]);
    const anchor=await remediationAnchor(db,card);
    const destination={...card,id:anchor.id};
    const existing=await remediationState(db,destination,true);
    const report=await db.query("SELECT observation FROM report WHERE installation_id=$1 AND owner_id=$2 AND case_id=$3 ORDER BY registered_at,id LIMIT 1",[installationId,card.owner_id,card.id]);
    const finding:Record<string,any>=await investigation(db,card,report.rows[0].observation);
    if (card.review_state==="archived" || finding.recheck || !finding.result || finding.result.verdict!=="confirmed" ||
      (!finding.result.evidence.some((item:{source:string})=>item.source===currentCheckSource) && Object.keys(reportedVersions(report.rows[0].observation)).length>0 && !matchesInvestigatedVersion(report.rows[0].observation,finding.result)) ||
      !finding.result.evidence.length ||
      (input.action==="prepare" && finding.id!==input.investigation_id) ||
      (existing && !anchor.grouped && existing.investigation_id!==finding.id)) throw new Fault("REVISION_CONFLICT");
    if(input.action==="prepare"){
     if(existing){
      if(input.priority && input.priority!==existing.priority)throw new Fault("REVISION_CONFLICT");
      return {task_id:existing.task_id,case_id:card.id,state:existing.state};
     }
     const task_id=randomUUID();
     await appendRemediation(db,p,destination,"remediation-task",{
      task_id,case_id:card.id,investigation_id:finding.id,source_case_id:finding.case_id,
      title:card.title,component_id:card.component_id,description:finding.result.description,
      scope:finding.result.scope,evidence:finding.result.evidence,
      operation:report.rows[0].observation.operation,expected:report.rows[0].observation.expected,
      observed:report.rows[0].observation.observed});
     // Старый читатель получает обычное поручение даже после отката сервиса.
     if (input.priority) await appendRemediation(db,p,destination,"remediation-priority",{task_id,priority:input.priority});
     return {task_id,case_id:card.id,state:"prepared"};
    }
    if (!existing || existing.task_id!==input.task_id || existing.state!=="prepared") throw new Fault("REVISION_CONFLICT");
    await appendRemediation(db,p,destination,"remediation-installed",{
     task_id:existing.task_id,case_id:card.id,change_ref:input.change_ref,
     installed_version:input.installed_version,verification:input.verification});
    return {task_id:existing.task_id,case_id:card.id,state:"installed"};
   });
  },
  readRemediation(p:Principal,caseId:string,includePriority=false) {
   return transaction(async db=>{
    const card=await lookup(db,p,caseId);
    const anchor=await remediationAnchor(db,card);
    const task=await remediationState(db,{...card,id:anchor.id},includePriority);
    if(task?.state==="prepared"){
     const result=await db.query("SELECT observation FROM report WHERE installation_id=$1 AND owner_id=$2 AND case_id=$3 ORDER BY registered_at,id LIMIT 1",[installationId,card.owner_id,card.id]);
     const finding:Record<string,any>=await investigation(db,card,result.rows[0].observation);
     if(card.review_state==="archived" || ("recheck" in finding && finding.recheck) ||
       !("result" in finding) || finding.result?.verdict!=="confirmed" ||
       (!anchor.grouped && task.investigation_id!==finding.id))return null;
    }
    return task;
   },true);
  },
  async investigationForReport(p:Principal,caseId:string,input:ReportInput) {
   return transaction(async db=>investigation(db,await lookup(db,p,caseId),input.observation),true);
  },
  getWithInvestigation(p:Principal,input:GetInput) {return store.get(p,input,true);},
  /** Возвращает служебную страницу без заголовков, владельцев и исходных наблюдений. */
  async listInvestigationQueue(p:Principal,request:unknown) {
   if(!p.installationInvestigator)throw new Fault("FORBIDDEN");
   validateInvestigation("list",request);
   const {items,next_cursor}=await store.list(p,request as ListInput,true);
   return {items:items.map(({id,component_id,revision,review_state,registered_at})=>({
    id,component_id,revision,review_state,registered_at,
   })),next_cursor};
  },
  /** Читает только признаки для планирования. Проекция выдаётся после захвата карточки. */
  async readInvestigationCard(p:Principal,request:unknown) {
   if(!p.installationInvestigator)throw new Fault("FORBIDDEN");
   validateInvestigation("card",request);
   const {case_id}=request as Pick<GetInput,"case_id">;
   return transaction(async db=>{
    const row=await lookup(db,{...p,reviewer:true},case_id);
    const reports=await db.query("SELECT id,observation,actor_id FROM report WHERE case_id=$1 AND owner_id=$2 AND installation_id=$3 ORDER BY registered_at,id LIMIT 1",
      [row.id,row.owner_id,installationId]);
    if(!reports.rowCount)throw new Fault("NOT_FOUND");
    const observation:Observation=reports.rows[0].observation;
    const {id,component_id,review_state,revision}=row;
    const reportCommand=["report","bug_hunt_report","mcp__brai__bug_hunt_report"].includes(observation.operation);
    const reference=component_id==="bug-hunt" && reportCommand && observation.error_code==="IDEMPOTENCY_CONFLICT"
      && observation.run_id ? reportWitness(row.owner_id,reports.rows[0].actor_id,observation.run_id) : null;
    const grouping=await db.query(`SELECT
      (SELECT group_id FROM group_membership WHERE installation_id=$1 AND owner_id=$2 AND case_id=$3) AS group_id,
      coalesce((SELECT excluded_from_auto FROM grouping_decision WHERE installation_id=$1 AND owner_id=$2 AND case_id=$3 ORDER BY revision DESC LIMIT 1),false) AS excluded,
      coalesce((SELECT labels FROM classification_override WHERE installation_id=$1 AND owner_id=$2 AND case_id=$3 ORDER BY revision DESC LIMIT 1),'{}'::jsonb) AS override,
      (SELECT payload->'labels' FROM classification WHERE installation_id=$1 AND owner_id=$2 AND case_id=$3 ORDER BY registered_at DESC,id DESC LIMIT 1) AS labels,
      (SELECT count(*)=1 AND bool_and(n.actor_id=$5 AND c.source=$6 AND c.review_state<>'archived')
       FROM report n JOIN bug_case c ON c.installation_id=n.installation_id AND c.owner_id=n.owner_id AND c.id=n.case_id
       WHERE n.installation_id=$1 AND n.owner_id=$2 AND lower(n.observation->>'supersedes_report_id')=$7) AS has_correction,
      ARRAY(SELECT candidate_case_id FROM similarity_proposal
       WHERE installation_id=$1 AND owner_id=$2 AND case_id=$3 AND state='pending'
       UNION SELECT case_id FROM report WHERE installation_id=$1 AND owner_id=$2 AND id=$4::uuid
       ORDER BY 1) AS related`,
     [installationId,row.owner_id,id,observation.supersedes_report_id??null,reports.rows[0].actor_id,row.source,reports.rows[0].id]);
    const group=grouping.rows[0],labels={...group.labels,...group.override};
    const family=operationFamily(observation);
    // Для трассы команды нужен ключ исходного report, а не совпадение заголовков.
    let report_ref:string|undefined;
    if(family===taskFamily && row.source==="codex"){
     const requests=await db.query(`SELECT request_id FROM mutation
      WHERE installation_id=$1 AND owner_id=$2 AND actor_id=$3 AND operation='report'
       AND result->>'case_id'=$4 AND result->>'report_id'=$5`,
      [installationId,row.owner_id,reports.rows[0].actor_id,id,reports.rows[0].id]);
     if(requests.rowCount===1)report_ref=taskRef(requests.rows[0].request_id);
    }
    const finding=await investigation(db,row,observation,true);
    // Предыдущая проверка только выбирает сценарий. После установки повторяем его на новом пакете.
    let target=reportTarget(observation),scenario=functionalScenario(observation);
    const observed_target_hint=reviewLocation(observation);
    if((scenario || component_id==="web" || component_id==="bug-hunt" || component_id==="dialogues" || component_id==="hermes" || component_id==="agent") &&
       (target==="DEV" || target==="unspecified") && (!observed_target_hint || observed_target_hint==="DEV")){
     const history=await db.query(`${diagnosticRows} SELECT result,current_check FROM diagnostics
       WHERE owner_id=$2 AND case_id=$3 AND case_revision=$4 AND state='completed'
       ORDER BY created_at DESC,id DESC LIMIT 1`,[installationId,row.owner_id,id,revision]);
     const previous=history.rows[0];
     if(previous?.current_check){
      const evidence=previous.result.evidence;
      const seal=evidence.find((item:{source:string})=>item.source===currentCheckSource);
      if(seal && JSON.parse(seal.fact).environment==="DEV"){
       target="DEV";
       const source=evidence[0]?.source;
       scenario=reviewedScenario(component_id,source)??scenario;
      }
     }
    }
    const reportBinding=(rev:number)=>createHmac("sha256",cursorKey).update(canonical(["review-report",installationId,row.owner_id,id,rev,observation])).digest("hex");
    const previousBinding="investigation_revision" in finding && typeof finding.investigation_revision==="number"
     ? reportBinding(finding.investigation_revision) : undefined;
    const review={...(report_ref?{report_ref}:{}),...(previousBinding?{previous_binding:previousBinding}:{}),...("installed_at" in finding&&finding.installed_at?{installed_at:finding.installed_at}:{}),...(family?{family:createHmac("sha256",cursorKey).update(canonical(["review-family",installationId,row.owner_id,family])).digest("hex")}:{}),
     registered_at:new Date(row.registered_at).toISOString(),lookup_component:lookupComponent(observation,family),scenario,owner_scope:createHmac("sha256",cursorKey).update(canonical(["current-review",installationId,row.owner_id])).digest("hex"),
     binding:reportBinding(revision),deployment_target:deploymentTarget(observation),
     target,observed_target_hint,source:row.source,group_id:group.group_id,excluded:group.excluded,related:group.related,
     suspected_type:labels.suspected_type??null,suspected_impact:labels.suspected_impact??null};
    return {case:{id,component_id,review_state,revision},hints:{review,...(group.has_correction?{has_correction:true}:{}),
     ...(reference?{contract_ref:reference}:{}),
     ...(observation.commit_sha && observation.commit_sha.trim().toLowerCase()!=="unknown" ?
      {reported_commit:/^[a-f0-9]{40}$/.test(observation.commit_sha)?observation.commit_sha:"unmatched"} : {}),
     has_projection:!!prepareExternalProjection(observation,[row.owner_id]),
     signature:exactSignature(installationId,row.owner_id,observation)?.hash??null,
     client_occurred_at:observation.client_occurred_at??null,
     ...(/^[A-Z][A-Z0-9_:.\-]{2,95}$/.test(observation.error_code??"")?{error_code:observation.error_code}:{}),
     ...(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(observation.run_id??"")?{correlation_id:observation.run_id}:{}),
    },investigation:finding};
   },true);
  },
  /** Отмечает границу внешнего эффекта до запуска модели. */
  async markInvestigationDispatch(p:Principal,request:unknown) {
   if(!p.installationInvestigator)throw new Fault("FORBIDDEN");
   validateInvestigation("dispatch",request);
   const input=request as Fail & {dispatch_id?:string};
   return mutation(p,"diagnostic-dispatch",input,async db=>{
    const job=await db.query(`${diagnosticRows} SELECT i.owner_id,i.state,c.revision,i.case_revision,i.current_check
      FROM diagnostics i JOIN bug_case c ON c.id=i.case_id AND c.owner_id=i.owner_id AND c.installation_id=$1
      WHERE i.id=$3 AND i.actor_id=$4 AND c.review_state<>'archived' FOR UPDATE OF c`,[installationId,null,input.investigation_id,p.actorId]);
    const row=job.rows[0];
    if(!row)throw new Fault("NOT_FOUND");
    if(row.current_check || row.state!=="running" || row.revision!==row.case_revision)throw new Fault("REVISION_CONFLICT");
    await appendDiagnostic(db,{...p,ownerId:row.owner_id},"diagnostic-dispatch",input.investigation_id,{state:"dispatching",dispatch_id:input.dispatch_id??input.investigation_id});
    return {state:"dispatching"};
   });
  },
  /** Под блокировкой единственного обработчика закрывает его прерванные пакетные попытки. */
  async recoverInvestigationBatch(p:Principal,request:unknown) {
   if(!p.installationInvestigator)throw new Fault("FORBIDDEN");
   validateInvestigation("recover",request);
   const input=request as {request_id:string};
   return mutation(p,"diagnostic-recover",input,async db=>{
    // AIDEV-NOTE: Старые задания без batch_id требуют адресной проверки их владельцем.
    const recovered=await db.query(`INSERT INTO verification_mutation
      (installation_id,owner_id,actor_id,operation,request_id,input_hash,result)
      SELECT job.installation_id,job.owner_id,job.actor_id,'diagnostic-result',job.request_id,$3,
             jsonb_build_object('state',CASE WHEN dispatched.request_id IS NULL THEN 'failed' ELSE 'outcome_unknown' END,
               'result',NULL,'code',CASE WHEN dispatched.request_id IS NULL THEN 'BATCH_INTERRUPTED' ELSE 'BATCH_OUTCOME_UNKNOWN' END,
               'at',clock_timestamp())
      FROM verification_mutation job
      LEFT JOIN verification_mutation dispatched ON
        (dispatched.installation_id,dispatched.owner_id,dispatched.actor_id,dispatched.request_id)=
        (job.installation_id,job.owner_id,job.actor_id,job.request_id)
        AND dispatched.operation='diagnostic-dispatch'
      WHERE job.installation_id=$1 AND job.actor_id=$2 AND job.operation='diagnostic-job' AND job.result ? 'batch_id'
        AND NOT EXISTS (
          SELECT 1 FROM verification_mutation done WHERE
          (done.installation_id,done.owner_id,done.actor_id,done.request_id)=(job.installation_id,job.owner_id,job.actor_id,job.request_id)
          AND done.operation='diagnostic-result'
        )
      ON CONFLICT DO NOTHING RETURNING result->>'state' AS state`,[installationId,p.actorId,digest(input)]);
    return {recovered:recovered.rows.filter(row=>row.state==="failed").length,
     outcome_unknown:recovered.rows.filter(row=>row.state==="outcome_unknown").length};
   });
  },
  async claimInvestigation(p:Principal,request:unknown) {
   validateInvestigation("claim",request);
   const input = request as Claim;
   if ((input.previous_investigation_id || input.expected_case_revision!==undefined || input.current_check) && (!p.installationInvestigator || !input.case_id || !input.batch_id)) throw new Fault("INVALID_ARGUMENT");
   return mutation(p,"diagnostic-claim",input,async db=>{
    if (input.case_id) {
     const card=await lookup(db,{...p,reviewer:p.installationInvestigator===true},input.case_id);
     await db.query("SELECT id FROM bug_case WHERE installation_id=$1 AND id=$2 FOR UPDATE",[installationId,card.id]);
    }
    const selected = await db.query(`${diagnosticRows} SELECT c.id,c.owner_id,c.revision,r.observation,r.registered_at FROM bug_case c
      JOIN LATERAL (
       SELECT observation,registered_at FROM report r WHERE r.case_id=c.id AND r.owner_id=c.owner_id AND r.installation_id=c.installation_id
       ORDER BY r.registered_at,r.id LIMIT 1
      ) r ON true
      WHERE c.installation_id=$1 AND ($2::text IS NULL OR c.owner_id=$2) AND c.review_state <> 'archived'
        AND ($3::uuid IS NULL OR c.id=$3) AND ($4::text IS NULL OR c.component_id=$4) AND ($6::int IS NULL OR c.revision=$6)
        AND COALESCE((SELECT (i.state='failed' AND $5::uuid IS NULL AND (i.current_check IS NULL OR $7::text IS NOT NULL)) OR
          (i.state='outcome_unknown' AND $5::uuid IS NULL AND $7::text IS NOT NULL) OR
          ($5::uuid IS NOT NULL AND i.id=$5 AND i.state='completed' AND (i.result->>'verdict'='insufficient_evidence' OR ($7::text IS NOT NULL AND ((CASE WHEN $7 LIKE 'DEV@tool:%' THEN i.result->'scope'->>'deployment_revision'
             ELSE i.result->'scope'->>'commit_sha' END) IS DISTINCT FROM $7 OR
           ($9::text IS NOT NULL AND (i.result->'scope'->>'deployment_revision') IS DISTINCT FROM $9) OR
           ($8::text IS NOT NULL AND (i.result->'scope'->>'component_version') IS DISTINCT FROM $8) OR
           -- Однократное уточнение источника прежнего результата при той же версии.
           ($10::boolean AND i.current_check IS NOT NULL AND NOT EXISTS (
             SELECT FROM jsonb_array_elements(i.result->'evidence') e WHERE e->>'source'='operator:verified-target')) OR
           -- Только новая проверка с доказательством
           -- может уточнить прежнее подтверждение на том же коммите без отметки установки.
           ($6::int IS NOT NULL AND i.result->>'verdict'='confirmed' AND i.current_check IS NULL AND NOT EXISTS (
             SELECT FROM jsonb_array_elements(i.result->'evidence') e
              WHERE e->>'source' IN ('${currentCheckSource}','${currentEventSource}'))) OR
           EXISTS (SELECT FROM installations x WHERE x.owner_id=i.owner_id AND x.investigation_id=i.id)))))
          FROM diagnostics i WHERE i.case_id=c.id AND i.case_revision=c.revision
          ORDER BY i.created_at DESC,i.id DESC LIMIT 1),$5::uuid IS NULL)
      ORDER BY (SELECT max(i.finished_at) FROM diagnostics i WHERE i.case_id=c.id
        AND i.case_revision=c.revision AND i.state='failed') NULLS FIRST,
        c.registered_at,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED`,[installationId,p.installationInvestigator?null:p.ownerId,input.case_id??null,input.component??null,input.previous_investigation_id??null,input.expected_case_revision??null,input.current_check?.commit_sha??input.current_check?.tool_revision??null,input.current_check?.component_version??null,input.current_check?.sdk_revision??input.current_check?.probe_revision??null,!!input.current_check?.target_binding]);
    if (!selected.rowCount) return {state:"no_work"};
    const {id:caseId,owner_id:ownerId,revision,observation,registered_at} = selected.rows[0];
    if(input.current_check){
     if(input.current_check.probe_revision && input.current_check.sdk_revision)throw new Fault("INVALID_ARGUMENT");
     if(input.current_check.target_binding){
      const expected=createHmac("sha256",cursorKey).update(canonical(["review-report",installationId,ownerId,caseId,revision,observation])).digest("hex");
      if(input.expected_case_revision!==revision || input.current_check.representative!==caseId ||
         input.current_check.target_binding!==digest([expected,digest(observation.operation)]) ||
         (reportTarget(observation)!=="mixed" && !reviewLocation(observation)))throw new Fault("INVALID_ARGUMENT");
     }
     const claimKey=[installationId,p.ownerId,p.actorId,"current-proof",input.batch_id];
     const binding=digest([ownerId,input.current_check]);
     const published=await db.query(`INSERT INTO verification_mutation(installation_id,owner_id,actor_id,operation,request_id,input_hash,result)
       VALUES($1,$2,$3,$4,$5,$6,'{}'::jsonb) ON CONFLICT DO NOTHING RETURNING request_id`,[...claimKey,binding]);
     if(!published.rowCount){
      const prior=await db.query("SELECT input_hash FROM verification_mutation WHERE installation_id=$1 AND owner_id=$2 AND actor_id=$3 AND operation=$4 AND request_id=$5",claimKey);
      if(prior.rows[0]?.input_hash!==binding)throw new Fault("IDEMPOTENCY_CONFLICT");
     }
    }
    const id=randomUUID();
    await appendDiagnostic(db,{...p,ownerId},"diagnostic-job",id,{
     case_id:caseId,case_revision:revision,...(input.batch_id?{batch_id:input.batch_id}:{}),...(input.current_check?{current_check:input.current_check}:{}),
    });
    const projection = prepareExternalProjection(observation,[ownerId]);
    return {state:"running",investigation_id:id,case_id:caseId,case_revision:revision,component:observation.component_id??null,projection,registered_at};
   });
  },
  finishInvestigation:finish,
 };
}
