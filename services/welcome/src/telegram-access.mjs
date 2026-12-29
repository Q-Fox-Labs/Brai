// ABOUTME: Связывает открытую анкету Welcome с выдачей доступа в Auth.
// ABOUTME: Сериализует решение с веб-админкой. Повтор использует прежний ключ операции.
import {randomUUID} from 'node:crypto';

const openApplications = ` FROM welcome.applications a JOIN welcome.visitors v ON v.user_id=a.user_id
 WHERE a.status IN ('pending','approving')`;

// Control принимает ответы NATS до 1 МиБ. Старые и новые анкеты передаются целиком.
function directoryPage(directory, applications, view, maxPayload) {
 let count=directory.users.length;
 for (;;) {
  const users=directory.users.slice(0,count);
  const rows=users.map(user=>applications.get(user.id)).filter(Boolean);
  const next=count<directory.users.length?users.at(-1).id:directory.next;
  const page={users:view==='applications'?[]:users,applications:rows,next};
  if(Buffer.byteLength(JSON.stringify(page))<=maxPayload)return page;
  if(count<=1)return {code:'RESULT_TOO_LARGE'};
  count=Math.ceil(count/2);
 }
}

/** Доверенный Control передаёт идентичность автора отдельно от выбранного аккаунта. */
export function telegramAccessHandler(pool,auth,maxPayload=1048576) {
 return async input=>{
  const {action,actorId,sender}=input;
  if(!['directory','grant'].includes(action))return {code:'INVALID_ACTION'};
  const scope={actorId,sender};
  const decision=row=>auth.access({...scope,action:'decision-state',applicationId:row.id,userId:row.user_id,
   ...(row.operation_id?{operationId:row.operation_id}:{})});
  if(action==='directory'){
   const directory=await auth.access({...scope,action,...(input.after?{after:input.after}:{})});
   if(!Array.isArray(directory.users))return {code:directory.code??'ACCESS_UNAVAILABLE'};
   const view=input.view;
   if(!['users','lookup','applications'].includes(view))return {code:'INVALID_ACTION'};
   const applications=new Map();
   if(view==='users')return directoryPage(directory,applications,view,maxPayload);
   const columns=view==='lookup'?'a.user_id,v.telegram_id,v.username':
    'a.id,a.user_id,a.status,a.occupation,a.purpose,a.operation_id,v.telegram_id,v.name,v.username';
   const {rows}=await pool.query('SELECT '+columns+openApplications+' AND a.user_id::text=ANY($1::text[])',
    [directory.users.map(user=>user.id)]);
   const users=new Map(directory.users.map(user=>[user.id,user]));
   for(const row of rows){
    const user=users.get(row.user_id);
    if(!user?.telegramIds.includes(row.telegram_id))continue;
    if(view==='lookup'){
     applications.set(user.id,{telegramId:row.telegram_id,username:row.username});
     continue;
    }
    let preparation=null;
    if(row.status==='approving'){
     if(user.lifecycle && (user.lifecycle.id===row.operation_id||!row.operation_id&&user.lifecycle.requestId==='welcome-guest:'+row.id)){
      preparation=user.lifecycle.state;
     }else{
      const prior=await decision(row);
      if(prior.code)return {code:prior.code};
      preparation=prior.state;
     }
    }
    if(preparation==='succeeded')continue;
    applications.set(user.id,{telegramId:row.telegram_id,name:row.name,username:row.username,occupation:row.occupation,
     purpose:row.purpose,status:row.status,preparation});
   }
   return directoryPage(directory,applications,view,maxPayload);
  }
  const {telegramId,expectedUser,role,requestId}=input;
  if(!['guest','user'].includes(role))return {code:'INVALID_ROLE'};
  const db=await pool.connect();
  try{
   await db.query('BEGIN');
   const {rows:[application]}=await db.query('SELECT a.id,a.user_id,a.status,a.operation_id'+openApplications+' AND a.user_id=$1 FOR UPDATE OF a',[expectedUser]);
   // Закрытая в Auth заявка не участвует в новой смене роли, даже если список никто не открывал.
   const prior=application?.status==='approving'?await decision(application):null;
   const completed=prior?.state==='succeeded';
   const pending=application?.status==='approving'&&!completed;
   const preparing=pending&&!prior?.code?await auth.resolve(telegramId):null;
   let result;
   if(prior?.code){
    result={code:prior.code};
   }else if(pending && role!==(preparing?.role==='welcome'?'guest':preparing?.role)){
    result={code:'DECISION_CONFLICT'};
   }else{
    result=await auth.access({...scope,action,telegramId,expectedUser,role,
     requestId,...(application&&!completed?{applicationId:application.id}:{})});
    if(!result.code && completed){
     await db.query("UPDATE welcome.applications SET status='approved' WHERE id=$1",[application.id]);
    }else if(!result.code && application){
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
