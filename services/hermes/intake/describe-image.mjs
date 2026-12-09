// ABOUTME: Сверяет проверенный материал с Входящими и пакетом до обращения к личному ingress.
// ABOUTME: Запрос модели идёт через профиль исходного маршрута с повторной проверкой Auth.
import {createHash} from 'node:crypto';
import {MAX_FRAME} from './gateway-rpc.mjs';

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const deny = prefix => ({state:'unavailable', code:prefix + '_SCOPE_UNAVAILABLE'});
const common = ['inboxRef','operationId','ownerId','packetId','profileGeneration','profileId','revision','sourceEventId'];
const exact = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value,key));
const hash = value => createHash('sha256').update(value).digest('hex');
function id(parts) {
  const h = hash(JSON.stringify(parts));
  return h.slice(0,8) + '-' + h.slice(8,12) + '-4' + h.slice(13,16) + '-a' + h.slice(17,20) + '-' + h.slice(20,32);
}
async function source(body, {getPacket,getInbox}, extra) {
  if (!exact(body,[...common,...extra]) || ![body.inboxRef,body.operationId,body.packetId,body.profileId].every(uuid) ||
      typeof body.sourceEventId !== 'string' || !body.sourceEventId || body.sourceEventId.length > 255 ||
      typeof body.ownerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}$/.test(body.ownerId) ||
      !Number.isSafeInteger(body.revision) || body.revision < 1 || !Number.isSafeInteger(body.profileGeneration) ||
      body.profileGeneration < 0) return null;
  const {message} = await getInbox({ownerId:body.ownerId,messageId:body.inboxRef,revision:body.revision});
  if (!message || message.ownerId !== body.ownerId || message.eventId !== body.sourceEventId ||
      message.messageId !== body.inboxRef || message.provenance?.packetId !== body.packetId ||
      message.provenance.revision !== body.revision || !Array.isArray(message.attachments) ||
      typeof message.sourceId !== 'string') return null;
  const packet = await getPacket({ownerId:body.ownerId, eventId:message.eventId, source:message.sourceId});
  const event = packet?.original, ref = event?.data?.sourceRef, auth = ref?.auth;
  if (!event || !ref || !auth || !message.sourceRef || !event.data.author || event.ownerId !== body.ownerId ||
      packet.ownerId !== body.ownerId || packet.id !== body.packetId || event.source !== message.sourceId ||
      event.eventId !== message.eventId || packet.inputHash !== message.provenance.inputHash ||
      event.data.materialId !== message.provenance.materialId || event.data.revision !== message.provenance.revision ||
      packet.inboxRef?.messageId !== message.messageId || !Array.isArray(packet.prepared?.attachments) ||
      auth.userId !== body.ownerId || auth.profileId !== body.profileId || auth.generation !== body.profileGeneration ||
      !['creator','admin','user'].includes(auth.role) || typeof ref.botId !== 'string' || !ref.botId ||
      !['botId','chatId','threadId'].every(key => (ref[key] ?? null) === (message.sourceRef[key] ?? null))) return null;
  function attachmentExists(artifactId) {
    return [message.attachments,packet.prepared.attachments].every(rows => rows.some(item => item?.artifactId === artifactId));
  }
  const {ownerId,profileId,profileGeneration,operationId} = body;
  const params = {ownerId, profileId, profileGeneration, operationId,
    event:{eventId:event.eventId, source:event.source, type:event.type, ownerId:event.ownerId,
      data:{sourceRef:{botId:ref.botId, chatId:ref.chatId, threadId:ref.threadId, chatGeneration:ref.chatGeneration,
        auth:{userId:auth.userId, profileId:auth.profileId, role:auth.role, generation:auth.generation,
          actorTelegramId:auth.actorTelegramId, authorTelegramId:auth.authorTelegramId}},
        author:{kind:event.data.author.kind, id:event.data.author.id}}}};
  return {params, bot:ref.botId, message, attachmentExists, scope:[ownerId,profileId,profileGeneration,packet.id,packet.inputHash]};
}

export async function describeImage(body, deps) {
  if (!uuid(body?.artifactId) || !digest(body?.sha256)) return deny('VISION');
  const context = await source(body,deps,['artifactId','sha256']);
  if (!context || !context.attachmentExists(body.artifactId) ||
      id(['profile-vision.v1', ...context.scope, body.artifactId, body.sha256]) !== body.operationId) return deny('VISION');
  return deps.gateway(context.bot,'understanding.describe-image',{...context.params,artifactId:body.artifactId,sha256:body.sha256});
}

export async function summarizeMaterial(body, deps) {
  if (!Array.isArray(body?.material) || !body.material.length) return deny('SUMMARY');
  const context = await source(body,deps,['material']);
  if (!context) return deny('SUMMARY');
  for (const item of body.material) {
    const fields = ['artifactId','kind','text'];
    if (Object.hasOwn(item ?? {},'sha256')) fields.push('sha256');
    if (!exact(item, fields) || typeof item.text !== 'string' || !item.text.trim() || item.text.includes('\0') ||
        ('sha256' in item && !digest(item.sha256))) return deny('SUMMARY');
    if (item.kind === 'original') {
      if (item.artifactId !== null || item.text !== context.message.text) return deny('SUMMARY');
      continue;
    }
    if (!uuid(item.artifactId) || !context.attachmentExists(item.artifactId)) return deny('SUMMARY');
    if (item.kind === 'caption') {
      if (!context.message.attachments.some(file => file.artifactId === item.artifactId && file.caption === item.text)) return deny('SUMMARY');
    } else if (!['transcript','extracted_text','ocr','image_description'].includes(item.kind) || !digest(item.sha256)) {
      return deny('SUMMARY');
    }
  }
  const materialHash = hash(JSON.stringify(body.material.map(item =>
    Object.fromEntries(Object.keys(item).sort().map(key => [key,item[key]])))));
  if (id(['profile-summary.v1', ...context.scope, materialHash]) !== body.operationId) return deny('SUMMARY');
  const params = {...context.params,material:body.material,materialHash};
  const method = 'understanding.summarize-material';
  if (Buffer.byteLength(JSON.stringify({jsonrpc:'2.0',id:'0'.repeat(36),method,params})) + 1 > MAX_FRAME) {
    return {state:'unavailable', code:'SUMMARY_INPUT_TOO_LARGE'};
  }
  return deps.gateway(context.bot,method,params);
}
