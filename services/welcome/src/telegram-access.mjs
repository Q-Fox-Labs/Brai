// ABOUTME: Связывает открытую анкету Welcome с выдачей доступа в Auth.
// ABOUTME: Сериализует решение с веб-админкой. Повтор использует прежний ключ операции.
import {randomUUID} from 'node:crypto';

const openApplications = `SELECT a.id,a.user_id,a.status,a.occupation,a.purpose,a.operation_id,
 v.telegram_id,v.name,v.username FROM welcome.applications a JOIN welcome.visitors v ON v.user_id=a.user_id
 WHERE a.status IN ('pending','approving')`;

/** Доверенный Control передаёт идентичность автора отдельно от выбранного аккаунта. */
export function telegramAccessHandler(pool,auth) {
 return async input=>{
  const {action,actorId,sender}=input;
  if(!['directory','grant'].includes(action))return {code:'INVALID_ACTION'};
  const scope={actorId,sender};
  const directory=await auth.access({...scope,action:'directory'});
  if(!Array.isArray(directory.users))return {code:directory.code??'ACCESS_UNAVAILABLE'};
  if(action==='directory'){
   const {rows}=await pool.query(openApplications+' ORDER BY a.created_at,a.id');
   const users=new Map(directory.users.map(user=>[user.id,user]));
   const applications=[];
   for(const row of rows){
    const user=users.get(row.user_id);
    if(!user?.telegramIds.includes(row.telegram_id))continue;
    if(row.status==='approving'&&user.status==='active'&&user.lifecycle?.state==='succeeded'&&
       (user.lifecycle.id===row.operation_id||user.lifecycle.requestId==='welcome-guest:'+row.id)){
     await pool.query("UPDATE welcome.applications SET status='approved' WHERE id=$1 AND status='approving'",[row.id]);
     continue;
    }
    applications.push({telegramId:row.telegram_id,name:row.name,username:row.username,occupation:row.occupation,
     purpose:row.purpose,status:row.status,preparation:row.status==='approving'?user.lifecycle?.state:null});
   }
   return {users:directory.users,applications};
  }
  const {telegramId,expectedUser,role,requestId}=input;
  if(!['guest','user'].includes(role))return {code:'INVALID_ROLE'};
  const db=await pool.connect();
  try{
   await db.query('BEGIN');
   const {rows:[application]}=await db.query(openApplications+' AND a.user_id=$1 FOR UPDATE OF a',[expectedUser]);
   let result;
   if(application && application.status==='approving' && role!==(directory.users.find(u=>u.id===expectedUser&&u.role!=='welcome')?.role??'guest')){
    result={code:'DECISION_CONFLICT'};
   }else{
    result=await auth.access({...scope,action,telegramId,expectedUser,role,
     requestId:application?'welcome-guest:'+application.id:requestId});
    if(!result.code && application){
     const status=result.status==='active'?'approved':'approving';
     await db.query(`UPDATE welcome.applications SET status=$2,operation_id=$3,decided_by=coalesce(decided_by,$4),
      decided_at=coalesce(decided_at,clock_timestamp()) WHERE id=$1`,[application.id,status,result.operation?.id??null,actorId]);
     if(application.status==='pending')await db.query('INSERT INTO welcome.audit(id,actor_id,action,target_id) VALUES($1,$2,$3,$4)',
      [randomUUID(),actorId,'application.approve',expectedUser]);
    }
   }
   await db.query('COMMIT');
   return result;
  }catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}
 };
}
