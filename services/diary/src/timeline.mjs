// ABOUTME: Обрабатывает версионированную редакцию и подтверждает каждую сохранённую команду отдельно.
// ABOUTME: Обновление одного документа PostgreSQL атомарно публикует текст и фиксирует весь набор команд.
import {randomUUID,createHmac,timingSafeEqual} from 'node:crypto';
import {DiaryFault} from './domain.mjs';
import {model,effort,promptVersion} from './editor.mjs';
// Служебный ключ привязывает новый профиль к каналу до следующего перезапуска Дневника.
export function profileToken(key,owner,profile){
  const body=Buffer.from(JSON.stringify([owner,profile])).toString('base64url');
  return 'tl1.'+body+'.'+createHmac('sha256',key).update(body).digest('hex');
}
export function personalBinding(key,token){
  if(!key||typeof token!=='string')return null;
  const m=/^tl1\.([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.exec(token);
  if(!m||!timingSafeEqual(Buffer.from(m[2],'hex'),createHmac('sha256',key).update(m[1]).digest()))return null;
  const pair=JSON.parse(Buffer.from(m[1],'base64url'));
  if(!Array.isArray(pair)||pair.length!==2||!pair.every(x=>typeof x==='string'&&x.length))return null;
  return {userId:pair[0],profileId:pair[1]};
}
/** Доставляет подтверждённый набор без повторного вызова редактора, по одному событию за шаг. */
export async function advanceEditor(entry,ports,save){
  const e=structuredClone(entry);const job=e.editor;
  if(!job||!['queued','running','delivery'].includes(job.state))return e;
  if(job.state==='running')throw new DiaryFault('TERRA_OUTCOME_UNKNOWN',409);
  if(job.state==='queued'){
    await ports.editorReady(e);
    job.state='running';job.attemptId=randomUUID();job.startedAt=new Date().toISOString();await save(e);
    const value=await ports.edit(e);
    await ports.active(e.ownerId,e.profileId);
    const {commands,correctedText}=value;
    if(!Array.isArray(commands)||value.model!==model||value.effort!==effort||value.promptVersion!==promptVersion)throw new DiaryFault('TERRA_INVALID_RESULT',409);
    if(e.source==='audio'){
      Object.assign(e,{correctedText,eventDate:value.eventDate,dateStatus:value.dateStatus,dateEvidence:value.dateEvidence});
      if(e.audioProgress)e.audioProgress={...e.audioProgress,completedParts:e.audioProgress.totalParts,correctedFrames:e.audioProgress.totalFrames};
    }else if(e.eventDate===null){
      Object.assign(e,{eventDate:value.eventDate,dateStatus:value.dateStatus,dateEvidence:value.dateEvidence});
    }
    e.correction={model,effort,promptVersion,completedAt:new Date().toISOString(),mode:e.source==='audio'?'edit':'extract'};
    job.commands=commands;job.state=commands.length?'delivery':'done';
    Object.assign(e,{state:'ready',errorCode:null,timelineStatus:{state:commands.length?'pending':'delivered',total:commands.length,delivered:0}});
    await save(e);return e;
  }
  const command=job.commands.find(c=>!c.receipt);
  if(!command)throw new DiaryFault('INVALID_OUTBOX',409);
  await ports.active(e.ownerId,e.profileId);
  if(command.linkedEvent){
    const card=await ports.timeline(e,'timeline_get',{event_id:command.linkedEvent});
    if(card.event_id!==command.linkedEvent)throw new DiaryFault('TIMELINE_LINK_UNAVAILABLE',409);
    command.receipt={event_id:card.event_id,revision:card.revision,status:'linked'};
  }else{
    const result=await ports.timeline(e,'timeline_record',command.args);
    if(!result?.event_id||!Number.isInteger(result.revision)||!['created','existing','withdrawn'].includes(result.status))throw new DiaryFault('TIMELINE_BAD_RECEIPT',503);
    command.receipt=result;
  }
  const delivered=job.commands.filter(c=>c.receipt).length;
  if(delivered===job.commands.length)job.state='done';
  e.timelineStatus={state:job.state==='done'?'delivered':'pending',total:job.commands.length,delivered};
  e.errorCode=null;await save(e);return e;
}
/** Привязывает служебный вызов к записи со стороны Дневника. Аргументы модели не содержат полномочий. */
export function timelineClient(cfg){
  return async(e,name,args)=>{
    const binding=cfg?.bindings?.find(b=>b.owner===e.ownerId&&b.profile===e.profileId);
    const token=binding?.token??(cfg?.writerKey&&profileToken(cfg.writerKey,e.ownerId,e.profileId));
    if(!token)throw new DiaryFault('TIMELINE_NOT_CONFIGURED',503);
    const url=new URL(cfg.url);if(!['http:','https:'].includes(url.protocol)||url.pathname!=='/mcp'||url.username||url.password)throw new DiaryFault('TIMELINE_NOT_CONFIGURED',503);
    const context={private:true,thread:'diary/'+e.id,instance:e.editor.attemptId??e.id,turn:e.editor.attemptId??e.requestId,diary_ref:e.id};
    const response=await fetch(url,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args,_meta:{brai_timeline:context}}})});
    if(!response.ok){await response.body?.cancel();throw new DiaryFault(response.status===403?'USER_REVOKED':'TIMELINE_UNAVAILABLE',response.status);}
    const msg=await response.json();
    if(msg.result?.isError){let code;try{code=JSON.parse(msg.result.content[0].text).code;}catch{}throw new DiaryFault(code==='ACCESS_DENIED'?'USER_REVOKED':'TIMELINE_'+(code??'UNAVAILABLE'),code==='ACCESS_DENIED'?403:503);}
    if(!msg.result?.structuredContent)throw new DiaryFault('TIMELINE_UNAVAILABLE',503);
    return msg.result.structuredContent;
  };
}
