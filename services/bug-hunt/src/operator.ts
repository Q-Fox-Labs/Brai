// ABOUTME: Проверяет команды ручного поручения и запросы статистики Bug Hunt.
import {readFileSync} from "node:fs";
import Ajv from "ajv";
import formats from "ajv-formats";
import {Fault,limits,validUnicode} from "./contracts.js";

type TaskKey = {request_id:string;case_id:string};
export type RemediationInput = (TaskKey & {action:"prepare"; investigation_id:string;priority?:"low"|"normal"|"high"|"urgent"}) |
 (TaskKey & {action:"installed";task_id:string;change_ref:string;installed_version:string;verification:string});

const schema=JSON.parse(readFileSync(new URL("../schemas/operator.schema.json",import.meta.url),"utf8"));
const ajv=new Ajv.default();
formats.default(ajv);
ajv.addSchema(schema);
const actions=["prepare","installed","task-read","summary","problems","problem-cases","problem-finding","problem-task","problem-installed"] as const;
const validators=Object.fromEntries(actions.map(action=>[action,ajv.getSchema(schema.$id+"#/definitions/"+action)!]));

export function validateOperator(input:unknown,allowed:readonly string[]):void {
 if (Buffer.byteLength(JSON.stringify(input)??"")>limits.requestBytes) throw new Fault("REQUEST_TOO_LARGE");
 const action=(input as {action?:unknown})?.action;
 if (typeof action!=="string" || !allowed.includes(action) || !validUnicode(input) || !validators[action]?.(input)) throw new Fault("INVALID_ARGUMENT");
}
