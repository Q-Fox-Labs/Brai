// ABOUTME: Проверяет закрытые DTO v3 и направляет операции в предметное хранилище.
// ABOUTME: Owner и operator scope приходят только из аутентифицированного транспорта.
import {readFileSync} from "node:fs";
import {Fault} from "./contracts.js";
const document=JSON.parse(readFileSync(new URL("../schemas/verification-v3.schema.json",import.meta.url),"utf8"));
export const verificationOperations=["run-request","get","list","evidence-get","cancel","review"] as const;
export type VerificationOperation=typeof verificationOperations[number];
export const verificationSchemas=Object.fromEntries(Object.entries(document.definitions).map(([name,schema])=>[name,{...schema as object,definitions:document.definitions}])) as Record<string,object>;
/** Преобразует сбой в безопасную ошибку, сохраняя неопределённость принятой мутации. */
export function verificationFailure(e:unknown,mutation=false){const known=e instanceof Fault;return {code:known?e.code:"INTERNAL",message:known?e.code:"INTERNAL",outcome:known?e.outcome:mutation?"unknown":"not_accepted",retryable:known&&["BUSY","DATABASE_UNAVAILABLE"].includes(e.code)};}
export const verificationTools=[
 {name:"bug_hunt_verification_run",operation:"run-request",description:"Явно запросить проверку своей case/group или ограниченной pending порции. Регистрация наблюдения сама проверку не запускает.",inputSchema:verificationSchemas["run-request"]},
 {name:"bug_hunt_verification_get",operation:"get",description:"Прочитать фактическое состояние, доказательства, вывод и область применимости проверки.",inputSchema:verificationSchemas.get,annotations:{readOnlyHint:true,idempotentHint:true}},
 {name:"bug_hunt_verification_list",operation:"list",description:"Прочитать ограниченную страницу своих расследований.",inputSchema:verificationSchemas.list,annotations:{readOnlyHint:true,idempotentHint:true}},
 {name:"bug_hunt_verification_evidence",operation:"evidence-get",description:"Прочитать разрешённый фрагмент доказательства своей проверки.",inputSchema:verificationSchemas["evidence-get"],annotations:{readOnlyHint:true,idempotentHint:true}}
] as const;
