// ABOUTME: Отправляет проверенное аудио только в Groq Whisper Turbo.
// ABOUTME: Общая пауза после 429 действует на весь экземпляр поставщика.
import { boundedBytes, type ArtifactPort } from './artifacts.js';
import { V1_LIMITS } from './operations.js';

type Input = {ownerId:string; operationId:string; audioArtifactId:string; deadlineAt:string};
export type GroqSpeech = (input:Input)=>Promise<{operationId:string; text:string}|{errorCode:string}>;

/** Создать порт после операторской проверки бесплатного тарифа и политики хранения. */
export function groqSpeech(key:string, audio:NonNullable<ArtifactPort['audio']>, send=fetch):GroqSpeech {
  let resumeAt=0;
  return async input=>{
    const remaining=Date.parse(input.deadlineAt)-Date.now();
    if(!key || !(remaining>0))return {errorCode:'GROQ_UNAVAILABLE'};
    if(Date.now()<resumeAt)return {errorCode:'GROQ_QUOTA'};
    try {
      const signal=AbortSignal.timeout(remaining);
      const {bytes,extension}=await audio(input.ownerId,input.audioArtifactId,signal);
      if(Date.now()<resumeAt)return {errorCode:'GROQ_QUOTA'};
      const form=new FormData();
      form.set('file',new Blob([new Uint8Array(bytes)]),'audio.'+extension);
      form.set('model','whisper-large-v3-turbo');
      const response=await send('https://api.groq.com/openai/v1/audio/transcriptions',{
        method:'POST',redirect:'error',headers:{authorization:'Bearer '+key},body:form,signal,
      });
      if(!response.ok){
        if(response.status===429){
          const retry=response.headers.get('retry-after');
          const until=retry && /^\d+$/.test(retry)?Date.now()+Number(retry)*1000:Date.parse(retry??'');
          if(Number.isFinite(until))resumeAt=Math.max(resumeAt,until);
        }
        await response.body?.cancel();
        return {errorCode:response.status===429?'GROQ_QUOTA':'GROQ_REJECTED'};
      }
      const raw=await boundedBytes(response.body,V1_LIMITS.resultBytes);
      const {text}=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
      if(typeof text!=='string'||!text.trim()||text.includes('\0'))return {errorCode:'GROQ_INVALID_RESULT'};
      return {operationId:input.operationId,text};
    }catch{return {errorCode:'GROQ_UNAVAILABLE'};}
  };
}
