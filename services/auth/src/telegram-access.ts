// ABOUTME: Выдаёт гостевой и пользовательский доступ из доверенного Telegram-входа.
// ABOUTME: Сверяет обе привязки и полномочия под той же блокировкой, что и обычный lifecycle.
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { adminUserSelect, lifecycleLock, requestLifecycle } from './lifecycle.js';

type Request = {actorId:string; sender:string} & (
 {action:'directory'; after?:string} |
 {action:'decision-state'; userId:string; applicationId:string; operationId?:string} |
 {action:'grant'; telegramId:string; expectedUser:string|null; role:'guest'|'user'; requestId:string; applicationId?:string}
);

async function execute(db:PoolClient, input:Request) {
 const actor=await db.query(`SELECT 1 FROM sys_telegram_account a JOIN brai_identity i USING(user_id)
  WHERE a.telegram_id=$1 AND i.user_id=$2 AND i.status='active' AND i.role IN ('creator','admin')`,[input.sender,input.actorId]);
 if(!actor.rowCount)return {code:'FORBIDDEN'};
 if(input.action==='directory'){
  // 50 профилей на страницу, как в административном Control. Курсор дочитывает весь список.
  const {rows}=await db.query(adminUserSelect+' WHERE u.id>$1 ORDER BY u.id LIMIT 51',[input.after??'']);
  const page=rows.slice(0,50);
  return {next:rows.length>page.length?page.at(-1).id:null,users:page.map(({id,name,role,status,telegramIds,lifecycle})=>({id,name,role,status,telegramIds,lifecycle}))};
 }
 if(input.action==='decision-state'){
  const {rows:[operation]}=await db.query('SELECT state FROM brai_user_operation WHERE user_id=$1 AND '+
   (input.operationId?'id=$2':'request_id=$2'),[input.userId,input.operationId??'welcome-guest:'+input.applicationId]);
  return {state:operation?.state??null};
 }
 const {rows:[person]}=await db.query(adminUserSelect+' JOIN sys_telegram_account a ON a.user_id=i.user_id WHERE a.telegram_id=$1',[input.telegramId]);
 const fingerprint=createHash('sha256').update(JSON.stringify(['telegram-access',input.actorId,input.telegramId,input.role])).digest('hex');
 const {rows:[receipt]}=await db.query('SELECT fingerprint,user_id FROM brai_identity_request WHERE request_id=$1',[input.requestId]);
 if(receipt){
  if(receipt.fingerprint!==fingerprint || receipt.user_id!==person?.id)return {code:'DECISION_CONFLICT'};
  if(person.role!==input.role || person.status==='blocked')return {code:'DECISION_SUPERSEDED'};
  return {role:person.role,status:person.status,operation:person.lifecycle};
 }
 if((person?.id??null)!==input.expectedUser)return {code:'BINDING_CHANGED'};
 if(person && (person.status==='blocked'||['admin','creator'].includes(person.role)))return {code:'PROTECTED_PROFILE'};
 let granted=person;
 let operation=person?.lifecycle;
 const retry=person?.role===input.role && person.status==='provisioning' && ['failed','cancelled'].includes(operation?.state);
 if(retry||!(person?.role===input.role && (person.status==='active'||operation))){
  if(!retry && person && person.role!=='welcome' && person.status!=='active')return {code:'DECISION_CONFLICT'};
  const changeRole=person && person.role!=='welcome' && person.role!==input.role;
  const requestId=input.applicationId&&!retry?'welcome-guest:'+input.applicationId:input.requestId;
  const body:Record<string,string>=changeRole?{userId:person.id,role:input.role,requestId}:
   {telegramId:input.telegramId,role:input.role,requestId};
  const result=await requestLifecycle(db,input.actorId,changeRole?'role-set':'users-add',body,1,true);
  if(!('user' in result.body))return {code:'DECISION_CONFLICT'};
  granted=result.body.user;
  operation=result.body.operation;
 }
 // Сохраняем исходный выбор и при no-op, в том числе после закрытия анкеты.
 await db.query('INSERT INTO brai_identity_request(request_id,fingerprint,user_id) VALUES($1,$2,$3)',
  [input.requestId,fingerprint,granted.id]);
 return {role:granted.role,status:granted.status,operation};
}

/** Возвращает список или результат выдачи после проверки активного управляющего. */
export async function telegramAccess(pool:Pool,input:Request) {
 const db=await pool.connect();
 try{
  await db.query('BEGIN');
  await lifecycleLock(db);
  const result=await execute(db,input);
  await db.query('COMMIT');
  return result;
 }catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}
}
