// ABOUTME: Определяет команды расследователя и формат результата.
// ABOUTME: Полномочия и состояние карточки проверяет сервер, а не модель.
import {limits, schemas} from "./contracts.js";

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
