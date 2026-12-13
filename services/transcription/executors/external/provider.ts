// ABOUTME: Выполняет один запрос к закрытому порту Providers для авторизованного артефакта.
// ABOUTME: Не читает Groq API key, не получает файлы и не повторяет отправку.
import { connect } from 'nats';
import { groqSelector } from '../../runtime/groq.js';

type Input = {operationId:string; requestId:string; audioArtifactId:string; ownerId:string; deadlineAt:string};

/** Удостоверить ответ конкретной операции до передачи координатору. */
export async function executeSpeech(input: Input) {
  const started = Date.now();
  const config = process.env.TRANSCRIPTION_SPEECH_CONNECTION;
  if (!config) return {errorCode:'EXTERNAL_ROUTE_UNAVAILABLE'};
  const remaining = () => Date.parse(input.deadlineAt) - Date.now();
  if (!(remaining() > 0)) return {errorCode:'GROQ_UNAVAILABLE'};
  const nc = await connect({...JSON.parse(config), timeout:remaining(), reconnect:false, maxReconnectAttempts:0});
  try {
    const {operationId,ownerId,audioArtifactId,deadlineAt}=input;
    if (remaining() <= 0) return {errorCode:'GROQ_UNAVAILABLE'};
    const response = await nc.request('brai.providers.v1.audio.transcribe',
      Buffer.from(JSON.stringify({operationId,ownerId,audioArtifactId,deadlineAt})), {timeout:remaining()});
    if (response.headers?.get('Nats-Service-Error')) return {errorCode:'GROQ_UNAVAILABLE'};
    const result = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(response.data));
    if (result.errorCode) return {errorCode:result.errorCode};
    if (result.operationId !== operationId || typeof result.text !== 'string' || !result.text.trim()) {
      return {errorCode:'GROQ_INVALID_RESULT'};
    }
    return {operationId,requestId:input.requestId,actualModel:groqSelector,text:result.text,
      segments:null,durationMs:Date.now()-started,usage:null,cost:null};
  } finally { await nc.close(); }
}
