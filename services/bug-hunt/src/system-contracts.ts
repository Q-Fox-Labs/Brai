// ABOUTME: Задаёт закрытые v2 DTO и единое транспортно-независимое ядро систематизации.
// ABOUTME: Не меняет v1 Fault и не допускает область владельца в предметном входе.
import {readFileSync} from "node:fs";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import {Fault,codes,validUnicode,type Principal} from "./contracts.js";

export const systemOperations=["search","similar","enrichment","groups-list","groups-get","membership-update","proposal-resolve","classification-override"] as const;
export type SystemOperation=typeof systemOperations[number];
export type SystemFaultCode=typeof codes[number]|"CURSOR_STALE"|"INDEX_NOT_READY"|"PROCESSING_PENDING";
/** Безопасная v2 ошибка; unknown требует повтора прежнего request_id. */
export class SystemFault extends Error {
 constructor(public code:SystemFaultCode,public outcome:"not_accepted"|"unknown"="not_accepted"){super(code);}
}
const document=JSON.parse(readFileSync(new URL("../schemas/v2.schema.json",import.meta.url),"utf8"));
const ajv=new Ajv.default({strict:true,allErrors:false});addFormats.default(ajv);ajv.addSchema(document);
export const systemSchemas=Object.fromEntries(systemOperations.map(op=>[op,document.definitions[op]])) as Record<SystemOperation,object>;
/** Возвращает только закрытые коды без SQL, наблюдения или upstream body. */
export function systemFailure(error:unknown,mutation=false){
 const fault=error instanceof SystemFault?error:error instanceof Fault?new SystemFault(error.code,error.outcome):new SystemFault("INTERNAL",mutation?"unknown":"not_accepted");
 return {code:fault.code,message:fault.code,outcome:fault.outcome,retryable:["BUSY","DATABASE_UNAVAILABLE","DEPENDENCY_UNAVAILABLE","DEADLINE_EXCEEDED","INDEX_NOT_READY","PROCESSING_PENDING"].includes(fault.code)};
}
