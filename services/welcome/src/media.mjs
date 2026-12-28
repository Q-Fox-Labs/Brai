// ABOUTME: Проводит синтез, расшифровку и картинки через штатные порты Brai.
// ABOUTME: Идентичность операции задаёт сервер, никогда вывод модели.
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {prepareVoice,voiceParts} from './audio-input.mjs';
import {AUDIO_TOO_LONG} from './domain.mjs';

const stableUuid=value=>{
 const hex=createHash('sha256').update(value).digest('hex');
 return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20,32)}`;
};
const deadline=()=>new Date(Date.now()+180_000).toISOString();

/** Создаёт отдельную загрузку для каждой части. Удалённый источник не пригоден для повтора. */
async function preparePart(bus,ownerId,key){
 let requestId=key;
 const visited=new Set();
 while(!visited.has(requestId)){
  visited.add(requestId);
  const value=await bus.request('brai.artifacts.v1.prepare',{
   requestId,ownerId,kind:'original',
   metadata:{title:'Вход Welcome',filename:'audio.wav',extension:'wav',mimeType:'audio/wav',source:'welcome'}
  });
  const {artifact}=value;
  if(artifact.ownerId!==ownerId||!artifact.artifactId)throw Error('WELCOME_MEDIA_BINDING');
  if(!['deleted','deleting'].includes(artifact.status))return value;
  requestId=key+':'+artifact.artifactId;
 }
 throw Error('WELCOME_AUDIO_REPLAY');
}

/** Очищает временную часть и при ошибке распознавания. */
async function recognizePart(bus,config,ownerId,key,bytes){
 const {artifact,uploadUrl}=await preparePart(bus,ownerId,key);
 const {artifactId}=artifact;
 let failed=false;
 try{
  if(artifact.status==='ready'){
   if(artifact.sha256!==createHash('sha256').update(bytes).digest('hex'))throw Error('WELCOME_AUDIO_MISMATCH');
  }else{
   const upload=new URL(uploadUrl);
   if(upload.origin!==config.artifactsUploadOrigin||upload.username||upload.password||!upload.pathname.startsWith('/upload/'))throw Error('WELCOME_UPLOAD_ORIGIN');
   const stored=await fetch(upload,{method:'PUT',redirect:'error',body:bytes});
   if(stored.status!==201)throw Error('WELCOME_UPLOAD_FAILED');
  }
  const result=await bus.request('brai.local_ai.v1.invoke.transcribe',{
   requestId:randomUUID(),operationId:stableUuid('welcome-asr:'+artifactId),
   ownerId,deadlineAt:deadline(),model:config.asr,audioArtifactId:artifactId
  },180_000);
  if(typeof result.text!=='string')throw Error('WELCOME_ASR_INVALID');
  return result.text.trim();
 }catch(error){
  failed=true;
  throw error;
 }finally{
  try{await bus.request('brai.artifacts.v1.delete',{requestId:'welcome-audio-delete:'+artifactId,artifactId});}
  catch(error){if(!failed)throw error;}
 }
}

/** Использует установленные селекторы TTS и ASR. */
export function mediaPorts(bus,config) {
 return {
  async transcribe(event,identity){
   const pcm=await prepareVoice(event.audioBytes,config);
   if(pcm===null||pcm===AUDIO_TOO_LONG)return pcm;
   const texts=[];
   for(const part of voiceParts(pcm)){
    const key=`welcome-audio:${event.botId}:${event.updateId}:${texts.length}`;
    texts.push(await recognizePart(bus,config,identity.id,key,part));
   }
   return texts.filter(Boolean).join(' ');
  },
  async synthesize(owner,text,origin){
   const result=await bus.request('brai.local_ai.v1.invoke.synthesize',{
    requestId:randomUUID(),operationId:stableUuid(JSON.stringify([origin,text])),ownerId:owner,deadlineAt:deadline(),
    model:config.tts,text,voice:'eugene'
   },180_000);
   return result.audioArtifactId;
  },
  async artifact(owner,artifactId){
   const value=await bus.request('brai.artifacts.v1.get',{artifactId});
   const url=new URL(value.internalUrl??'about:blank');
   if(value.ownerId!==owner||value.status!=='ready'||url.origin!==config.artifactsOrigin||
      url.username||url.password||url.pathname!=='/files/'+artifactId) throw Error('WELCOME_MEDIA_BINDING');
   const file=await fetch(url,{redirect:'error'});
   if(!file.ok)throw Error('WELCOME_MEDIA_UNAVAILABLE');
   return file;
  },
  async image({owner,operationId,prompt,deadlineAt}){
   const identity={operationId:stableUuid(operationId),ownerId:owner};
   let result=await bus.request('brai.providers.v1.invoke.image',{
    ...identity,deadlineAt,provider:'openrouter',
    model:'google/gemini-2.5-flash-image',prompt,size:'1024x1024',quality:'standard',n:1,responseFormat:'b64_json'
   });
   while(['accepted','dispatching','output_pending'].includes(result.phase)){
    const remaining=Date.parse(deadlineAt)-Date.now();
    if(remaining<=0)break;
    await pause(Math.min(1000,remaining));
    result=await bus.request('brai.providers.v1.operations.get',identity,Math.min(10000,remaining));
   }
   const ready=result.result?.outputs?.find(output=>output.status==='ready');
   if(ready?.status!=='ready'||typeof ready.artifactId!=='string')throw Error('WELCOME_IMAGE_UNAVAILABLE');
   return ready.artifactId;
  }
 };
}
