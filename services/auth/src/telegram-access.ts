// ABOUTME: Выдаёт гостевой и пользовательский доступ из доверенного Telegram-входа.
// ABOUTME: Сверяет обе привязки и полномочия под той же блокировкой, что и обычный lifecycle.
import type { Pool, PoolClient } from 'pg';
import { adminUserSelect, lifecycleLock, requestLifecycle } from './lifecycle.js';

type Request = {actorId:string; sender:string} & (
 {action:'directory'} |
 {action:'grant'; telegramId:string; expectedUser:string|null; role:'guest'|'user'; requestId:string}
);

async function execute(db:PoolClient, input:Request) {
 const actor=await db.query(`SELECT 1 FROM sys_telegram_account a JOIN brai_identity i USING(user_id)
  WHERE a.telegram_id=$1 AND i.user_id=$2 AND i.status='active' AND i.role IN ('creator','admin')`,[input.sender,input.actorId]);
 if(!actor.rowCount)return {code:'FORBIDDEN'};
 if(input.action==='directory'){
  const {rows}=await db.query(adminUserSelect+' ORDER BY u.name,u.id');
  return {users:rows.map(({id,name,role,status,telegramIds,lifecycle})=>({id,name,role,status,telegramIds,lifecycle}))};
 }
 const {rows:[person]}=await db.query(adminUserSelect+' JOIN sys_telegram_account a ON a.user_id=i.user_id WHERE a.telegram_id=$1',[input.telegramId]);
 const previous=(await db.query('SELECT target_id FROM brai_identity_audit WHERE request_id=$1',[input.requestId])).rows[0];
 if((person?.id??null)!==input.expectedUser || (previous && previous.target_id!==person?.id))
  return {code:'BINDING_CHANGED'};
 if(person && (person.status==='blocked'||['admin','creator'].includes(person.role)))return {code:'PROTECTED_PROFILE'};
 if(previous && person?.role!==input.role)return {code:'DECISION_CONFLICT'};
 if(person?.role===input.role && (person.status==='active'||person.lifecycle))
  return {role:person.role,status:person.status,operation:person.lifecycle};
 if(person && person.role!=='welcome' && person.status!=='active')return {code:'DECISION_CONFLICT'};
 const changeRole=person && person.role!=='welcome';
 const body:Record<string,string>=changeRole?{userId:person.id,role:input.role,requestId:input.requestId}:
  {telegramId:input.telegramId,role:input.role,requestId:input.requestId};
 const result=await requestLifecycle(db,input.actorId,changeRole?'role-set':'users-add',body,1,true);
 if(!('user' in result.body))return {code:'DECISION_CONFLICT'};
 return {role:result.body.user.role,status:result.body.user.status,operation:result.body.operation};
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
