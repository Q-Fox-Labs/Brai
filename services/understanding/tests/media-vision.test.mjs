// ABOUTME: Проверяет происхождение файла между Пониманием, Входящими и личным ingress.
// ABOUTME: Данные, транспорт и ответ модели в этом компонентном тесте синтетические.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {describeImage as fromUnderstanding, isVisionImage, visionSubject} from '../dist/media-vision.js';
import {describeImage as viaBridge} from '../../hermes/intake/describe-image.mjs';

function synthetic() {
  const profile = randomUUID(), aid = randomUUID(), packetId = randomUUID();
  const owner = 'synthetic-owner', inputHash = 'f'.repeat(64), digest = 'e'.repeat(64);
  const sourceEventId = randomUUID(), inboxRef = randomUUID();
  const auth = {userId: owner, profileId: profile, generation: 3, role: 'user', actorTelegramId: '123', authorTelegramId:'123'};
  const address = {botId:'synthetic-bot', chatId:'222', threadId:null};
  const provenance = {materialId:'synthetic-material', revision:2, packetId, inputHash};
  const attachment = {artifactId:aid, mimeType:'image/png'};
  const input = {ownerId:owner, profileId:profile, profileGeneration:3, profileRole:'user', sourceEventId, inboxRef, provenance};
  const message = {messageId:inboxRef, eventId:sourceEventId, provenance:{...provenance}, sourceId:'telegram', ownerId:owner,
    sourceRef:address, attachments:[attachment]};
  const event = {eventId:sourceEventId, source:'telegram', ownerId:owner, type:'message.incoming',
    data:{sourceRef:{...address, auth, chatGeneration:0, extra:'fixture-secret'}, materialId:provenance.materialId,
      revision:2, author:{kind:'human', id:'123', name:'fixture-secret'}, text:'fixture-secret'}};
  const packet = {id:packetId, ownerId:owner, inputHash, original:event, inboxRef:{messageId:inboxRef}, prepared:{attachments:[attachment]}};
  const deps = {
    getPacket: async q => { assert.deepEqual(q,{ownerId:owner,eventId:sourceEventId,source:'telegram'}); return packet; },
    getInbox: async q => { assert.deepEqual(q,{ownerId:owner,messageId:inboxRef,revision:2}); return {message}; },
    gateway: async (bot,method,params) => {
      assert.equal(bot,address.botId);
      assert.equal(method,'understanding.describe-image');
      assert.ok(!JSON.stringify(params).includes('fixture-secret'));
      return {state:'succeeded', artifactId:aid, sha256:digest, operationId:params.operationId,
        handler:'hermes.profile-vision.v1', model:'gpt-6.1-terra', text:'Синтетический ответ.', responseId:'synthetic-provider-receipt'};
    },
  };
  async function request(subject,body) {
    assert.equal(subject,visionSubject);
    assert.ok(!JSON.stringify(body).includes('fixture-secret'));
    return viaBridge(body,deps);
  }
  return {input,attachment,digest,deps,message,packet,run:() => fromUnderstanding(input,attachment,digest,request)};
}

test('owner-scoped adapter preserves the original artifact and provider response identity', async () => {
  const f=synthetic();
  assert.deepEqual(await f.run(), {kind:'image_description',artifactId:f.attachment.artifactId,sha256:f.digest,
    handler:'hermes.profile-vision.v1',model:'gpt-6.1-terra',text:'Синтетический ответ.',downstreamId:'synthetic-provider-receipt'});
  assert.equal(isVisionImage('video/mp4'),false);
});

test('scope, source revision, artifact membership and role are mandatory before gateway', async () => {
  for (const change of [f=>f.packet.original.data.sourceRef.auth.generation++, f=>f.message.attachments=[],
    f=>f.packet.prepared.attachments=[], f=>f.message.provenance.revision++, f=>f.packet.original.data.sourceRef.auth.role='guest',
    f=>f.packet.original.data.sourceRef.botId='foreign', f=>f.packet.ownerId='foreign', f=>f.packet.inputHash='0'.repeat(64)]) {
    const f=synthetic();
    f.deps.gateway=()=>assert.fail('wrong profile dispatch');
    change(f);
    await assert.rejects(f.run(),{code:'VISION_SCOPE_UNAVAILABLE'});
  }
});

test('unknown provider outcome and invalid or mismatched results do not yield covered media', async () => {
  const f=synthetic();
  for (const [value,code] of [[{state:'unknown',code:'VISION_OUTCOME_UNKNOWN'},'VISION_OUTCOME_UNKNOWN'],
    [{state:'succeeded', text:'fallback'},'VISION_PROTOCOL_INVALID']]) {
    f.deps.gateway=async()=>value;
    await assert.rejects(f.run(),{code});
  }
});

test('profile summary accepts only representations of its owner-scoped material', async () => {
  const {summarize}=await import('../dist/summary.js');
  const {summarizeMaterial}=await import('../../hermes/intake/describe-image.mjs');
  const f=synthetic();
  const original={kind:'original', artifactId:null,text:'Тестовый документ'};
  f.message.text=original.text;
  let calls=0;
  f.deps.gateway=async (bot,method,params)=>{
    calls++;
    assert.equal(method,'understanding.summarize-material');
    return {state:'succeeded',operationId:params.operationId,materialHash:params.materialHash,
      model:'gpt-6.1-terra',handler:'hermes.profile-summary.v1',responseId:'fixture-response',
      title:'Заголовок',short:'Кратко',detailed:'Подробно'};
  };
  const request=(subject,body)=>{
    assert.equal(subject,'brai.hermes.v1.intake.summarize_material');
    return summarizeMaterial(body,f.deps);
  };
  assert.equal((await summarize(f.input,[original],request)).downstreamId,'fixture-response');
  await assert.rejects(summarize(f.input,[{...original,text:'посторонний текст'}],request),{code:'SUMMARY_SCOPE_UNAVAILABLE'});
  await assert.rejects(summarize(f.input,[{kind:'transcript',artifactId:randomUUID(),text:'скрыто',sha256:f.digest}],request),
    {code:'SUMMARY_SCOPE_UNAVAILABLE'});
  assert.equal(calls,1);
});

test('guest and legacy scopes send neither image metadata nor text to the external model route', async () => {
  const { summarize } = await import('../dist/summary.js');
  const f = synthetic();
  const noRequest = () => assert.fail('profile scene or private text must stay local');
  for (const profileRole of ['guest', 'welcome', undefined]) {
    const input = { ...f.input, profileRole };
    await assert.rejects(fromUnderstanding(input, f.attachment, f.digest, noRequest), { code: 'VISION_SCOPE_UNAVAILABLE' });
    await assert.rejects(summarize(input, [{ kind: 'original', artifactId: null, text: 'Частный текст' }], noRequest),
      { code: 'SUMMARY_SCOPE_REJECTED' });
  }
});
