// ABOUTME: Владеет PostgreSQL-записями Дневника и очередью обработки.
// ABOUTME: Публичные операции всегда ограничены owner; worker использует отдельную роль.
import {randomUUID} from 'node:crypto';
import {digest,DiaryFault,parseCreate} from './domain.mjs';
import {retryTranscription} from './recovery.mjs';
/** Создаёт порты хранения; транзакционная RLS действует также при забытом SQL-фильтре. */
export function createStore(app,worker,{timelineEnabled=true}={}){
 async function scoped(owner,fn){const c=await app.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('diary.owner_id',$1,true)",[owner]);const result=await fn(c);await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}}
 const publicEntry=document=>{const {audioProcessing,editor,timelineLinks,...entry}=document;return entry;};
 const get=async(owner,key,profileId)=>scoped(owner,async c=>{const r=await c.query('SELECT document FROM diary.entries WHERE id=$1 AND owner_id=$2',[key,owner]);if(!r.rows[0]||profileId!==undefined&&r.rows[0].document.profileId!==profileId)throw new DiaryFault('NOT_FOUND',404);return publicEntry(r.rows[0].document);});
 async function create(owner,profileId,value,audio=false){
  const input=parseCreate(value,audio),hash=digest(input);
  return scoped(owner,async c=>{
   const prior=await c.query('SELECT input_hash,document FROM diary.entries WHERE owner_id=$1 AND request_id=$2',[owner,input.requestId]);
   if(prior.rows[0]){if(prior.rows[0].document.profileId!==profileId)throw new DiaryFault('NOT_FOUND',404);if(prior.rows[0].input_hash!==hash)throw new DiaryFault('IDEMPOTENCY_CONFLICT',409);return publicEntry(prior.rows[0].document);}
   const entry={id:randomUUID(),ownerId:owner,profileId,requestId:input.requestId,source:audio?'audio':'text',createdAt:new Date().toISOString(),state:audio?'awaiting_upload':'ready',title:audio?input.filename:input.title,eventDate:audio?null:input.eventDate,dateStatus:audio||!input.eventDate?'needs_clarification':'provided',dateEvidence:'',rawText:audio?null:input.text,correctedText:audio?null:input.text,correction:null,transcription:null,audioArtifactId:null,errorCode:null,...(audio?{audioInput:input,processingVersion:timelineEnabled?3:2}:timelineEnabled?{processingVersion:3,editor:{version:1,state:'queued'},timelineStatus:{state:'analyzing'},...(input.timelineLinks?{timelineLinks:input.timelineLinks}:{})}:{})};
   const inserted=await c.query('INSERT INTO diary.entries(id,owner_id,request_id,input_hash,state,document) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(owner_id,request_id) DO NOTHING RETURNING document',[entry.id,owner,input.requestId,hash,entry.state,entry]);
   if(inserted.rows[0])return publicEntry(inserted.rows[0].document);
   const raced=await c.query('SELECT input_hash,document FROM diary.entries WHERE owner_id=$1 AND request_id=$2',[owner,input.requestId]);
   if(raced.rows[0]?.document.profileId!==profileId)throw new DiaryFault('NOT_FOUND',404);if(raced.rows[0]?.input_hash!==hash)throw new DiaryFault('IDEMPOTENCY_CONFLICT',409);return publicEntry(raced.rows[0].document);
  });
 }
 return {create,get,async list(owner,offset=0,profileId=null){return scoped(owner,async c=>{const rows=await c.query("SELECT document-'editor'-'timelineLinks'-'rawText'-'correctedText'-'correction'-'audioInput'-'audioProcessing' AS document FROM diary.entries WHERE owner_id=$1 AND ($3::text IS NULL OR document->>'profileId'=$3) ORDER BY COALESCE(document->>'eventDate',document->>'createdAt') DESC,id DESC LIMIT 50 OFFSET $2",[owner,offset,profileId]);return {entries:rows.rows.map(r=>r.document)};});},
 /** Планирует явный повтор своей записи через app-роль с transaction-local RLS. */
 async retry(owner,profileId,key,retryId,ports){const c=await app.connect();try{return await retryTranscription(c,ports,{entryId:key,retryId,mode:'apply',ownerId:owner,profileId});}finally{c.release();}},
 /** Сохраняет подтверждённый оригинал до первого шага worker, не откатывая начатую обработку. */
 async uploaded(owner,key,artifactId){
  return scoped(owner,async c=>{
   await c.query(`UPDATE diary.entries SET state='awaiting_upload',
     document=document || jsonb_build_object('state','awaiting_upload','errorCode',NULL,'audioArtifactId',$3::text),
     available_at=now(),updated_at=now()
     WHERE owner_id=$1 AND id=$2 AND (state='awaiting_upload'
       OR (state='needs_attention' AND document->>'errorCode'='UPLOAD_INTERRUPTED'))`,[owner,key,artifactId]);
  });
 },
 async next(fn){
  const c=await worker.connect();let key;
  try{
   const rows=await c.query("SELECT id FROM diary.entries WHERE (state IN ('awaiting_upload','transcribing','correcting') OR document->'editor'->>'state' IN ('queued','running','delivery')) AND available_at<=now() ORDER BY (document->'audioProcessing'->>'pendingRequestId' IS NOT NULL) DESC,updated_at LIMIT 20");
   for(const row of rows.rows){if(!(await c.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',[row.id])).rows[0].locked)continue;key=row.id;break;}
   if(!key)return false;
   const e=(await c.query('SELECT document FROM diary.entries WHERE id=$1',[key])).rows[0].document;
   const save=async document=>{await c.query("UPDATE diary.entries SET document=$2,state=$3,updated_at=now(),available_at=now()+interval '2 seconds' WHERE id=$1",[key,document,document.state]);};
   try{await fn(e,save);await c.query("UPDATE diary.entries SET available_at=now()+interval '2 seconds',updated_at=now() WHERE id=$1",[key]);}catch(error){
    const code=error instanceof DiaryFault?error.code:'DEPENDENCY_UNAVAILABLE';
    if(e.editor||e.processingVersion===3){
     // Состояние последнего checkpoint может быть новее исходного e.
     const latest=(await c.query('SELECT document FROM diary.entries WHERE id=$1',[key])).rows[0].document;
     if(latest.editor){
      const job=latest.editor;
      if(job.state==='done')return true;
      if(job.state==='running'&&['TERRA_NOT_AVAILABLE','TERRA_NOT_CONFIGURED'].includes(code))job.state='queued';
      if(job.state==='running'||code==='USER_REVOKED'){
       job.failedState=job.state;job.state='attention';
       if(latest.source==='audio'&&latest.state!=='ready')latest.state='needs_attention';
      }
      latest.errorCode=code;latest.timelineStatus={...latest.timelineStatus,attemptId:job.attemptId,state:job.state==='attention'?'needs_attention':job.state==='delivery'?'pending':'analyzing',errorCode:code};
      await c.query("UPDATE diary.entries SET document=$2,state=$3,updated_at=now(),available_at=now()+interval '30 seconds' WHERE id=$1",[key,latest,latest.state]);return true;
     }
    }
    const terminal=code.startsWith('LUNA_')||['AUDIO_TOO_LONG','AUDIO_INVALID','AUDIO_INCOMPLETE','AUDIO_PREPARATION_FAILED','AUDIO_CONFIG_INVALID','AUDIO_STORAGE_FULL','ORIGINAL_CHANGED','TRANSCRIPT_TOO_LARGE','UPLOAD_INTERRUPTED','AUDIO_UNAVAILABLE','TRANSCRIPT_LOST','TRANSCRIPTION_FAILED','LUNA_INVALID_JSON','LUNA_INVALID_DATE','INVALID_DATE','INVALID_ARGUMENT','USER_REVOKED','ARTIFACT_OWNER_MISMATCH'].includes(code);
    // Подтверждение файла могло прийти после проверки незавершённой загрузки.
    await c.query(`UPDATE diary.entries SET state=CASE WHEN $2 THEN 'needs_attention' ELSE state END,
      document=jsonb_set(jsonb_set(document,'{errorCode}',to_jsonb($3::text)),'{state}',
        to_jsonb(CASE WHEN $2 THEN 'needs_attention' ELSE state END)),
      available_at=now()+interval '30 seconds',updated_at=now()
      WHERE id=$1 AND ($3<>'UPLOAD_INTERRUPTED' OR document->>'audioArtifactId' IS NULL)`,
      [key,terminal,code]);
   }
   return true;
  }finally{let discard;if(key)try{await c.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[key]);}catch(error){discard=error;}c.release(discard);}
 }};
}
