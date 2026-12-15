// ABOUTME: Исполняет административные операции над реестром Auth.
// ABOUTME: Авторизация, изменение и аудит выполняются в одной транзакции.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";

import { adminUserSelect, operationSelect, lifecycleLock, requestLifecycle } from "./lifecycle.js";

const userSelect=adminUserSelect;
const inviteSelect='SELECT id,role,created_at AS "createdAt",expires_at AS "expiresAt",revoked_at AS "revokedAt",consumed_at AS "consumedAt" FROM brai_invite';
type Operation="users-add"|"users-revoke"|"users-operation-get"|"users-list"|"users-get"|"role-set"|"status-set"|"sessions-revoke"|"invite-create"|"invite-list"|"invite-revoke"|"admin-audit";
const storageUsersSelect='SELECT u.id,u.name,i.role,i.status FROM brai_identity i JOIN "user" u ON u.id=i.user_id WHERE i.role IN (\'creator\',\'admin\',\'user\',\'guest\') ORDER BY u.id';
export function storageAdminOperation(operation:string,body:Record<string,string>):boolean {
 return operation==='users-list'||operation==='admin-audit'&&body.action==='storage.read'&&body.userId!=='__quarantine__';
}
/** Исполняет проверенное действие администратора; actor берётся только из сессии. */
export async function adminAction(pool:Pool,secret:string,actor:string,operation:Operation,body:Record<string,string>,sessionId?:string) {
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  await lifecycleLock(client);
  if(sessionId){
   const session=await client.query('SELECT 1 FROM "session" s JOIN brai_identity i ON i.user_id=s."userId" WHERE s.id=$1 AND s."userId"=$2 AND s."expiresAt">now() AND s.brai_generation=i.lifecycle_generation FOR UPDATE OF s',[sessionId,actor]);
   if(!session.rowCount){await client.query("COMMIT");return {status:401,body:{code:"UNAUTHORIZED"}};}
  }
  const admin=await client.query("SELECT role FROM brai_identity WHERE user_id=$1 AND role IN ('creator','admin') AND status='active' FOR UPDATE",[actor]);
  if(!admin.rowCount){await client.query("COMMIT");return {status:403,body:{code:"FORBIDDEN"}};}
  const webStorageAdmin=!!sessionId&&admin.rows[0].role==='admin';
  if(webStorageAdmin&&!storageAdminOperation(operation,body)){await client.query("COMMIT");return {status:403,body:{code:"FORBIDDEN"}};}
  if(operation==='invite-create'&&body.role!==undefined&&!['user','guest'].includes(body.role)){await client.query('COMMIT');return {status:400,body:{code:'INVALID_ROLE'}};}
  if(body.role==='creator'&&admin.rows[0].role!=='creator'){await client.query('COMMIT');return {status:403,body:{code:'FORBIDDEN'}};}
  if(body.userId&&['role-set','status-set','users-revoke','sessions-revoke'].includes(operation)){
   const target=await client.query('SELECT role FROM brai_identity WHERE user_id=$1 FOR UPDATE',[body.userId]);
   if(target.rows[0]?.role==='creator'&&admin.rows[0].role!=='creator'){await client.query('COMMIT');return {status:403,body:{code:'FORBIDDEN'}};}
  }
  if(operation==="users-add"||operation==="users-revoke"||operation==="status-set"||operation==="role-set"){
   if(body.userId==='__quarantine__'){await client.query("COMMIT");return {status:404,body:{code:"NOT_FOUND"}};}
   const result=await requestLifecycle(client,actor,operation,body);await client.query("COMMIT");return result;
  }
  if(operation==="users-operation-get"){
   const result=await client.query(operationSelect+(body.operationId?' WHERE id=$1':' WHERE request_id=$1'),[body.operationId??body.requestId]);
   const operationResult=result.rows[0];
   const user=operationResult?(await client.query(userSelect+" WHERE i.user_id=$1",[operationResult.userId])).rows[0]:undefined;
   await client.query("COMMIT");return {status:200,body:{operation:operationResult??null,...(user?{user}:{})}};
  }
  const target=body.userId;
  if(target==='__quarantine__'&&operation!=='admin-audit'){await client.query("COMMIT");return {status:404,body:{code:"NOT_FOUND"}};}
  if(target && !(operation==='admin-audit' && target==='__quarantine__')){
   const exists=await client.query("SELECT 1 FROM brai_identity WHERE user_id=$1 FOR UPDATE",[target]);
   if(!exists.rowCount){await client.query("COMMIT");return {status:404,body:{code:"NOT_FOUND"}};}
  }
  let result:Record<string,unknown>={success:true};
  if(operation==="users-list")result={users:(await client.query(webStorageAdmin?storageUsersSelect:userSelect+" ORDER BY u.id")).rows};
  if(operation==="users-get")result={user:(await client.query(userSelect+" WHERE u.id=$1",[target])).rows[0]};
  if(operation==="sessions-revoke")await client.query('DELETE FROM "session" WHERE "userId"=$1',[target]);
  if(operation==="invite-create"){
   const id=randomUUID(),code=randomBytes(32).toString("base64url");
   const digest=createHmac("sha256",secret).update("invite:"+code).digest("hex");
   await client.query("INSERT INTO brai_invite(id,digest,created_by,expires_at,role) VALUES($1,$2,$3,now()+interval '24 hours',$4)",[id,digest,actor,body.role??"user"]);
   result={invite:{...(await client.query(inviteSelect+" WHERE id=$1",[id])).rows[0],code}};
  }
  if(operation==="invite-list")result={invites:(await client.query(inviteSelect+" ORDER BY created_at DESC,id")).rows};
  if(operation==="invite-revoke"){
   const changed=await client.query("UPDATE brai_invite SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL AND consumed_at IS NULL RETURNING id",[body.inviteId]);
   if(!changed.rowCount){await client.query("COMMIT");return {status:404,body:{code:"NOT_FOUND"}};}
  }
  const writes=["role-set","status-set","sessions-revoke","invite-create","invite-revoke","admin-audit"];
  if(writes.includes(operation)){
   const auditId=randomUUID(), auditTarget=target??body.inviteId??String((result.invite as {id?:string}|undefined)?.id);
   await client.query("INSERT INTO brai_identity_audit(id,actor_id,target_id,action) VALUES($1,$2,$3,$4)",[auditId,actor,auditTarget,operation==="admin-audit"?body.action:operation]);
   if(operation==="admin-audit")result={auditId};
  }
  await client.query("COMMIT");return {status:200,body:result};
 }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
}
