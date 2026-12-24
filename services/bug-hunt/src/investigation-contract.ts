// ABOUTME: Определяет команды расследователя и формат результата.
// ABOUTME: Полномочия и состояние карточки проверяет сервер, а не модель.
import Ajv from "ajv";
import addFormats from "ajv-formats";
import {Fault, limits, schemas, validUnicode} from "./contracts.js";

const uuid = {type: "string", format: "uuid"};
const text = {type: "string", minLength: 1, pattern: "\\S"};
const object = (properties: Record<string, object>, required = Object.keys(properties)) => ({
 type: "object", properties, required, additionalProperties: false,
});

export const resultSchema = object({
 verdict: {enum: ["confirmed", "expected_behavior", "fixed", "obsolete", "insufficient_evidence"]},
 description: text,
 evidence: {type: "array", items: object({source: text, observed_at: {type: "string", format: "date-time"}, fact: text})},
 scope: object({component_version: text, commit_sha: text, deployment_revision: text}, []),
 advice: object({kind: {enum: ["correct_path", "workaround", "stop"]}, text}),
}, ["verdict", "description", "evidence", "scope"]);

const proof={representative:uuid,proof_hash:{type:"string",pattern:"^[a-f0-9]{64}$"}};
const targetBinding={type:"string",pattern:"^[a-f0-9]{64}$"};
const currentCheck={oneOf:[
 object({...proof,target_binding:targetBinding,commit_sha:{type:"string",pattern:"^[a-f0-9]{40}$"},
  probe_revision:{type:"string",pattern:"^DEV@telegram:[a-f0-9]{64}$"},
  sdk_revision:{type:"string",pattern:"^DEV@sdk2:[a-f0-9]{64}$"}},[...Object.keys(proof),"commit_sha"]),
 object({...proof,target_binding:targetBinding,tool_revision:{type:"string",pattern:"^DEV@tool:[a-z][a-z0-9.-]{0,63}:[a-f0-9]{64}$"},component_version:text},[...Object.keys(proof),"tool_revision","component_version"]),
]};
const count={type:"integer",minimum:0,maximum:Number.MAX_SAFE_INTEGER};
const totals={request_id:uuid,planned:count,groups:count,completed:count,remaining:count,failed:count,
 location:count,component:count,scenario:count,probes:count,ambiguous:count};
export const investigationSchemas = {
 cycle:{type:"object",oneOf:[object(totals),object({request_id:uuid,plan_only:{const:true}}),object({request_id:uuid,cycle_id:uuid,
  recheck:{type:"array",items:uuid,uniqueItems:true,minItems:1,maxItems:limits.maxPage}})]},
 list: schemas.list,
 card: object({case_id: uuid}),
 corrections: object({request_id:uuid,case_ids:{type:"array",minItems:1,maxItems:limits.maxPage,uniqueItems:true,items:uuid}}),
 link: object({request_id:uuid,representative:uuid,investigation_ids:{type:"array",minItems:2,uniqueItems:true,items:uuid},explanation:text}),
 recover: object({request_id: uuid}),
 dispatch: object({request_id:uuid,investigation_id:uuid,dispatch_id:uuid},["request_id","investigation_id"]),
 claim: object({request_id: uuid, batch_id: uuid, current_check:currentCheck, expected_case_revision:{type:"integer",minimum:1,maximum:2147483647}, previous_investigation_id: uuid, case_id: uuid, component: {enum:["agent","hermes"]}}, ["request_id"]),
 complete: object({request_id: uuid, investigation_id: uuid, result: resultSchema,total_tokens:{type:"integer",minimum:0,maximum:Number.MAX_SAFE_INTEGER}},["request_id","investigation_id","result"]),
 fail: object({request_id: uuid, investigation_id: uuid, total_tokens:{type:"integer",minimum:0,maximum:Number.MAX_SAFE_INTEGER}}, ["request_id","investigation_id"]),
};

/** Только удостоверенная версия журнала данной установки может подтвердить событие. */
export function journalFactsMatch(environment:string,component:string,facts:unknown[]){
 if(!["DEV","RELEASE"].includes(environment) || !Array.isArray(facts) || !facts.length)return false;
 const prefix=environment.toLowerCase();
 const allowed=component==="hermes" ? ["","-identity-broker","-identity-egress","-identity-memory"]
  .map(suffix=>`brai-hermes-${prefix}${suffix}.service`) :
  component==="agent" && environment==="DEV"?["brai-dev-agent.service","brai-dev-codex.service"]:
  [`brai-${prefix}-${component}`];
 return facts.every(item=>!!item && typeof item==="object" && "unit" in item &&
   typeof item.unit==="string" && allowed.includes(item.unit));
}

export function journalEvidenceMatches(installationId:string,component:string,evidence:{source:string;fact:string}[]){
 const environment=installationId==="brai-release"?"RELEASE":"DEV";
 try{
  const rows=evidence.filter(item=>item.source==="ansible:read_brai_bug_hunt_diagnostics");
  return journalFactsMatch(environment,component,rows.map(row=>JSON.parse(row.fact)?.fact));
 }catch{return false;}
}

export function matchesJournalEvent(installationId:string, target:string, hint:string|undefined, sha:string, fact:string){
 // Обновление отдельного экземпляра RELEASE не меняет старые квитанции расследователя DEV.
 const environment=installationId==="brai-release"?"RELEASE":"DEV";
 return (target===environment || target==="unspecified") && (!hint || hint===environment) &&
  /^[a-f0-9]{40}$/.test(sha) && fact===JSON.stringify({environment,commit_sha:sha});
}

export const currentEventSource="bug-hunt:current-journal-event";
export const requestWitnessSource="ansible:brai-dev-bug-hunt:report_changed_payload_rejected";

export type DiagnosticResult = {
 verdict: "confirmed" | "expected_behavior" | "fixed" | "obsolete" | "superseded" | "insufficient_evidence";
 description: string;
 evidence: {source: string; observed_at: string; fact: string}[];
 scope: Partial<Record<"component_version" | "commit_sha" | "deployment_revision", string>>;
 advice?: {kind: "correct_path" | "workaround" | "stop"; text: string};
};
/** Противоречивые упоминания контуров разрешает только отдельная привязка по свидетельству операции. */
export function resolvedTarget(result:DiagnosticResult,environment:string,caseId:string,binding:string,operationHash?:string) {
 const records=result.evidence.filter(item=>item.source==="operator:verified-target");
 if(records.length!==1 || !binding)return false;
 try {
  const entry=JSON.parse(records[0].fact);
  if(entry.environment!==environment || entry.case_id!==caseId || entry.binding!==binding ||
    !/^[0-9a-f]{64}$/.test(entry.operation_hash) || (operationHash && entry.operation_hash!==operationHash))return false;
  const proofs=result.evidence.filter(e=>e!==records[0] && e.source===entry.source && e.source!=="bug-hunt:current-functional-check");
  if(proofs.length!==1)return false;
  const [proof]=proofs;
  const record=JSON.parse(proof.fact);
  return record.case_id===caseId && record.environment===environment && record.operation_hash===entry.operation_hash &&
   typeof record.fact==="string" && !!record.fact.trim();
 } catch{return false;}
}
export type Claim = {request_id: string; batch_id?:string; current_check?:{representative:string;proof_hash:string;target_binding?:string;commit_sha?:string;sdk_revision?:string;probe_revision?:string;tool_revision?:string;component_version?:string}; expected_case_revision?:number; previous_investigation_id?:string; case_id?: string; component?: "agent"|"hermes"};
export type Complete = {request_id: string; investigation_id: string; result: DiagnosticResult; total_tokens?:number};
export type Fail = {request_id: string; investigation_id: string; total_tokens?:number};

const ajv = new Ajv.default();
addFormats.default(ajv);
const validators = {
 cycle: ajv.compile(investigationSchemas.cycle),
 list: ajv.compile(investigationSchemas.list),
 card: ajv.compile(investigationSchemas.card),
 corrections: ajv.compile(investigationSchemas.corrections),
 link: ajv.compile(investigationSchemas.link),
 recover: ajv.compile(investigationSchemas.recover),
 dispatch: ajv.compile(investigationSchemas.dispatch),
 claim: ajv.compile(investigationSchemas.claim),
 complete: ajv.compile(investigationSchemas.complete),
 fail: ajv.compile(investigationSchemas.fail),
};

/** Validates one command before any database access. */
export function validateInvestigation(operation: keyof typeof validators, input: unknown): void {
 const raw = JSON.stringify(input);
 if (!raw || Buffer.byteLength(raw) > limits.requestBytes) throw new Fault("REQUEST_TOO_LARGE");
 if (!validUnicode(input) || !validators[operation](input)) throw new Fault("INVALID_ARGUMENT");
 if (operation === "complete") {
  const {result} = input as Complete;
  if (result.verdict !== "insufficient_evidence" && (!result.evidence.length ||
    !Object.values(result.scope).some(value => value.trim().toLowerCase() !== "unknown"))) {
   throw new Fault("INVALID_ARGUMENT");
  }
 }
}
