// ABOUTME: Удаляет выбранную версию только через штатный сервис проверенного владельца.
import { operator } from './storage-usage.mjs';
import {execFile} from 'node:child_process';
const digest = /^[a-f0-9]{64}$/;
const goodItem = item => item && Object.keys(item).sort().join(',') === 'area,id,version' &&
  ['project','artifact','docker','publication'].includes(item.area) && typeof item.id === 'string' && item.id.length > 0 &&
  item.id.length <= 4096 && typeof item.version === 'string' && digest.test(item.version);

export function removeProject(input) {
  return new Promise((resolve,reject) => {
    const proc = execFile('/usr/bin/python3',['-I','-B',operator,input.role === 'guest' ? 'remove-retained' : 'remove'],
      (error,stdout) => {
        try {
          if (error) throw error;
          const result = JSON.parse(stdout);
          if (!['deleted','busy','changed','unreadable','restore_pending'].includes(result.status)) throw Error();
          resolve({status:result.status,...(typeof result.restoredName === 'string' ? {restoredName:result.restoredName} : {})});
        } catch {reject(new Error('SOURCE_UNAVAILABLE'));}
      });
    proc.stdin.on('error',()=>{});
    proc.stdin.end(JSON.stringify(input));
  });
}

export async function storageDelete(params, control, authorize) {
  if (!Number.isSafeInteger(params.uid) || params.uid < 1 || !control.deleteArtifact) throw new Error('FORBIDDEN');
  const profile = await authorize();
  const allowed = item => goodItem(item) && (item.area !== 'docker' || ['admin','creator'].includes(profile.role) ||
    item.id === 'retained-engine' && ['user','guest'].includes(profile.role));
  if (params.op === 'select' && Array.isArray(params.items) && params.items.length >= 1 &&
      params.items.every(allowed) && typeof params.text === 'string' && params.text.length <= 8192) {
    if (!control.storageSelect) return {status:'refresh_catalog'};
    try {return control.storageSelect(profile,params.items,params.text);}
    catch (error) {
      if (['STALE_SELECTION','SNAPSHOT_EXPIRED'].includes(error.message)) return {status:'refresh_catalog'};
      throw error;
    }
  }
  if (params.op === 'notice' && typeof params.message === 'string' && params.message.length <= 4096 &&
      /^[1-9][0-9]*$/.test(params.telegramId) && /^[1-9][0-9]*$/.test(params.replyToMessageId)) {
    const receipt = await control.telegramSend({telegramId:params.telegramId,message:params.message,
      threadId:params.threadId,replyToMessageId:Number(params.replyToMessageId)});
    if (receipt?.ok !== true || !Number.isSafeInteger(receipt.messageId) || receipt.messageId < 1) throw new Error('SOURCE_UNAVAILABLE');
    return {messageId:receipt.messageId};
  }
  const item = params.item;
  if (params.op !== 'apply' || !allowed(item) || !['project','artifact'].includes(item.area) || typeof params.commandId !== 'string' || !digest.test(params.commandId) ||
      params.ownerId !== profile.userId || params.profileId !== profile.profileId || params.role !== profile.role ||
      !Number.isSafeInteger(params.generation) || params.generation !== profile.generation) throw new Error('FORBIDDEN');
  if (item.area === 'project') return (control.removeProject ?? removeProject)({
    userId:profile.userId, actorId:profile.userId, role:profile.role, profileId:profile.profileId,
    generation:profile.appliedGeneration ?? profile.generation, ownerCommandId:params.commandId,id:item.id,version:item.version});
  const args = {artifactId:item.id,requestId:params.commandId,guard:{ownerId:profile.userId,version:item.version}};
  let result;
  try {result = await control.deleteArtifact(args);}
  catch (error) {
    if (error.message === 'STALE_SELECTION') return {status:'changed'};
    if (error.message === 'DELETE_DATA_UNVERIFIED') return {status:'unverified'};
    throw error;
  }
  if (result?.status !== 'deleted' || result.artifactId !== item.id || result.ownerId !== profile.userId) throw new Error('SOURCE_UNAVAILABLE');
  return {status:'deleted'};
}
