// ABOUTME: Поднимает отдельный NATS с JetStream и ограниченными правами клиента обновлений.
// ABOUTME: Проверяет проволочный контракт с доверенным входом, Auth, History и подтверждением Alerts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {subject,auth,audit,ingest,deadline,broker} from './broker.mjs';
import {JSONCodec,RetentionPolicy,StorageType,headers} from 'nats';
import Ajv from 'ajv';
import {dependencies,connectUpdates,serveProfiles} from '../ports.mjs';
import {flush} from '../news.mjs';
import {serviceDataScope} from '../../auth/contracts/service-data-scope.mjs';
import {machine} from './machine.mjs';
import common from '../../history/schemas/common.schema.json' with {type:'json'};
import history from '../../history/schemas/messages.schema.json' with {type:'json'};
import alerts from '../../alerts/schemas/messages.schema.json' with {type:'json'};

const json = JSONCodec();
const ajv = new Ajv({strict:false,formats:{uuid:/^[0-9a-f-]{36}$/,'date-time':s=>Number.isFinite(Date.parse(s))}});
for (const definition of [common,history,alerts]) ajv.addSchema(definition);

test('NATS Services проверяет доступ, распознаёт ошибку до JSON и получает отдельный PubAck Alerts', async t=>{
  const m = await machine(t);
  const {sender,config} = await broker(t,m.temp);
  const service = await connectUpdates(config);
  const streams = (await sender.jetstreamManager()).streams;
  const name = 'BRAI_ALERTS_INGEST_V1';
  await streams.add({name,subjects:[ingest],storage:StorageType.File,retention:RetentionPolicy.Workqueue});
  let refuse = false;
  const saved = [];
  sender.subscribe(auth,{callback:(err,msg)=>{
    assert.ifError(err);
    const {userId} = json.decode(msg.data);
    const account = m.credentials[userId];
    const error = headers();
    if (refuse) error.set('Nats-Service-Error-Code','403');
    msg.respond(json.encode({user:{...account,status:'active'},telegramIds:account.telegramIds}),{headers:error});
  }});
  sender.subscribe(audit,{callback:(err,msg)=>{
    assert.ifError(err);
    const event = json.decode(msg.data);
    saved.push(event);
    msg.respond(json.encode({event:{...event,source:'service_updates'}}));
  }});
  await sender.flush();
  const ctx = {...m,...dependencies(service,deadline.timeout),wake:()=>{}};
  const stop = await serveProfiles(ctx,service);
  try {
    const send = async (input,key='admin')=>{
      const {id,profileId,generation,telegramId} = m.credentials[key];
      const body = {context:{userId:id,profileId,generation,telegramId,capabilities:[]},input};
      const msg = await sender.request(subject,json.encode(body),deadline);
      return {body:json.decode(msg.data),error:msg.headers?.get('Nats-Service-Error-Code')};
    };
    assert.equal(json.decode((await sender.request('$SRV.PING.brai_updates',undefined,deadline)).data).name,'brai_updates');
    const enable = {op:'propose',requestId:'1',choice:{action:'enable'}};
    assert.equal((await send(enable,'user')).error,'403');
    refuse=true;
    assert.equal((await send(enable)).error,'503');
    refuse=false;
    const {body:{text}} = await send(enable);
    assert.match(text,/Решение Brai/);
    const ticket = text.slice(-32);
    const promptId = '9:0:8';
    assert.equal((await send({op:'bind',requestId:'1',ticket,promptId})).body.ok,true);
    assert.match((await send({op:'confirm',requestId:'2',ticket,promptId})).body.text,/Сохранено/);
    const {body:{id}} = await send({op:'pull'});
    assert.match((await send({op:'claim',id})).body.text,/Доступно/);
    assert.equal((await send({op:'ack',id,outcome:'sent',messageId:'19'})).body.ok,true);
    assert.deepEqual(await flush({...ctx,remote:{report:async()=>{}}}),[]);
    assert.equal(saved.length,1);
    assert.ok(ajv.validate(history.$id+'#/definitions/appendRequest',saved[0]),ajv.errorsText());
    assert.equal((await streams.info(name)).state.messages,1);
    const notice = json.decode((await streams.getMessage(name,{seq:1})).data);
    assert.equal(notice.id,id);
    assert.equal(notice.scope_id,serviceDataScope(m.credentials.admin.profileId));
    assert.ok(ajv.validate(alerts.$id+'#/definitions/ingest',notice),ajv.errorsText());
  } finally {
    await stop();
    await service.close();
  }
});
